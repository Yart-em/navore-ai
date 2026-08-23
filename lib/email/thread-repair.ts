/**
 * X52.4 (the X47.D.24 repair, designed 2026-08-11, never run) — stamp
 * `messages.thread_ref` on the null cohort: 16,520 of 29,673 rows (56%),
 * every one predating the 2026-08-10 sync fix (the old backfill normalizer
 * never extracted thread refs; the fixed ingest stamps thread_ref by
 * construction). Thread-scoped features — reply-resolve decay, mailbox_xref
 * thread refs, /comms grouping — are half-blind until the cohort is repaired.
 *
 * The derivation ladder, per the design ("provider thread ids from the R2
 * raws; fallback Message-ID/References; last resort the subject+participants
 * signature, flagged reconstructed"):
 *
 *   1. provider — re-normalize the verbatim raw with the ingest's OWN
 *      normalizeUnipileEvent and stamp its threadRef verbatim. Consistency
 *      with new mail is not a copied rule but the same function: the ingest
 *      path (sync, webhook, backfill) stamps exactly this value.
 *   2. headers — email raws carrying RFC822 thread headers but no provider
 *      thread id: the References chain's ROOT id (else In-Reply-To, else the
 *      message's own Message-ID) stamped `mid:<id>` — one key per thread,
 *      greppable as header-derived, never confusable with a provider id.
 *   3. reconstructed — the last resort: normalized subject + sorted
 *      participants + channel + account, hashed, stamped `recon:<hash>`.
 *      The prefix IS the flag: a reconstructed thread is never presented as
 *      a real provider thread.
 *
 * What cannot be derived stays NULL and is counted by cause (no_raw_ref /
 * missing_raw / threadless) — genuinely thread-less mail is a normal
 * outcome, not a defect, and a fabricated ref is never stamped to move the
 * metric.
 *
 * Idempotent: the cohort scan selects thread_ref-null rows and every write is
 * guarded `.is("thread_ref", null)` — a re-run after a successful apply finds
 * only the named residue and writes zero rows. Paging is cursor-based
 * ((received_at, id), monotone) so residue rows can never head-of-line block
 * the repairable cohort behind them (the X30.4.1 starvation class).
 */
import { createHash } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getRawObject } from "@/lib/r2";
import { normalizeUnipileEvent, unipileMessageContainer } from "@/lib/unipile";
import { pool } from "@/lib/concurrency";

export type ThreadRefSource = "provider" | "headers" | "reconstructed";
export interface ThreadDerivation { threadRef: string; source: ThreadRefSource }

/** One page's resume point — the PK shape (messages is (id, received_at)). */
export interface RepairCursor { received_at: string; id: string }

/* ────────────────────────── RFC822 thread headers ────────────────────────── */

export interface RfcThreadHeaders {
  messageId: string | null;
  references: string[];
  inReplyTo: string | null;
}

/** The msg-id tokens of one header value: `<a@b> <c@d>` → [a@b, c@d]; a bare
 *  token list (broken mailers drop the brackets) falls back to whitespace
 *  splitting. Verbatim ids — case is meaningful by RFC 5322. */
function msgIdsOf(value: string): string[] {
  const bracketed = [...value.matchAll(/<([^<>]+)>/g)].map((m) => m[1].trim()).filter(Boolean);
  if (bracketed.length) return bracketed;
  return value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
}

/** Every value of one header, however the provider serialized the headers:
 *  an object map, a [{name, value}] array, a raw RFC822 block (folded lines
 *  unfolded first). References/In-Reply-To may ALSO ride the container as
 *  first-class snake_case fields — provider shapes that expose them expose
 *  the RFC values. Message-ID gets no top-level fallback: a mail object's
 *  `message_id` is frequently the RFC id on this corpus (lib/r2.ts) but is
 *  provider-ambiguous in general, and a `mid:` key that no sibling's
 *  References can ever join is worse than the reconstructed fallback. */
function headerValues(container: Record<string, unknown>, name: string, topLevel: boolean): string[] {
  const out: string[] = [];
  const h = container.headers;
  if (typeof h === "string") {
    for (const line of h.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0 && line.slice(0, i).trim().toLowerCase() === name) out.push(line.slice(i + 1).trim());
    }
  } else if (Array.isArray(h)) {
    for (const e of h) {
      if (!e || typeof e !== "object") continue;
      const rec = e as Record<string, unknown>;
      if (String(rec.name ?? rec.key ?? "").toLowerCase() === name && typeof rec.value === "string") out.push(rec.value);
    }
  } else if (h && typeof h === "object") {
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
      if (k.toLowerCase() !== name) continue;
      if (typeof v === "string") out.push(v);
      else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
    }
  }
  if (topLevel) {
    const top = container[name.replace(/-/g, "_")];
    if (typeof top === "string") out.push(top);
    else if (Array.isArray(top)) for (const x of top) if (typeof x === "string") out.push(x);
  }
  return out;
}

/** The thread headers of one mail container — all three shapes absent is a
 *  normal outcome (a raw that simply never carried them), not an error. */
export function parseRfcThreadHeaders(container: Record<string, unknown>): RfcThreadHeaders {
  const mid = headerValues(container, "message-id", false)[0];
  return {
    messageId: mid ? (msgIdsOf(mid)[0] ?? null) : null,
    references: headerValues(container, "references", true).flatMap(msgIdsOf),
    inReplyTo: headerValues(container, "in-reply-to", true).flatMap(msgIdsOf)[0] ?? null,
  };
}

/* ─────────────────────── the reconstructed signature ─────────────────────── */

const REPLY_PREFIX = /^(?:re|fw|fwd)\s*:\s*/i;

/** The subject's thread-normal form: reply/forward prefixes stripped (a reply
 *  must land on its parent's signature), whitespace collapsed, lowercased. */
export function normalizeThreadSubject(subject: string): string {
  let s = subject.trim();
  while (REPLY_PREFIX.test(s)) s = s.replace(REPLY_PREFIX, "").trim();
  return s.replace(/\s+/g, " ").toLowerCase();
}

/** from + to (+ a chat shape's sender), normalized, deduped, sorted — one
 *  signature per participant SET, order-independent. */
function participantIds(container: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string") { if (v.trim()) out.push(v.trim().toLowerCase()); return; }
    if (v && typeof v === "object") {
      const r = v as Record<string, unknown>;
      const id = [r.identifier, r.address, r.email].find((x): x is string => typeof x === "string" && x.length > 0);
      if (id) out.push(id.trim().toLowerCase());
    }
  };
  push(container.from_attendee ?? container.from);
  const tos = container.to_attendees ?? container.to;
  if (Array.isArray(tos)) for (const t of tos) push(t);
  else push(tos);
  if (typeof container.sender_id === "string") push(container.sender_id);
  if (typeof container.sender === "string") push(container.sender);
  return [...new Set(out)].sort();
}

/** X47.D.24's last resort, flagged by prefix: `recon:<hash>` over
 *  channel + account + normalized subject + sorted participants. Returns null
 *  when the container carries neither a subject nor any participant — that
 *  mail is genuinely thread-less. */
export function reconstructedThreadRef(
  channel: string,
  accountId: string,
  container: Record<string, unknown>,
): string | null {
  const subject = typeof container.subject === "string" ? normalizeThreadSubject(container.subject) : "";
  const participants = participantIds(container);
  if (!subject && participants.length === 0) return null;
  const sig = createHash("sha256")
    .update(`${channel}\n${accountId}\n${subject}\n${participants.join("\n")}`)
    .digest("hex")
    .slice(0, 16);
  return `recon:${sig}`;
}

/* ─────────────────────────── the derivation ladder ───────────────────────── */

/**
 * One raw → its thread_ref, or null when the raw carries no thread signal at
 * all. The provider rung IS the ingest rule (normalizeUnipileEvent is the
 * function the sync/webhook/backfill stamp from), so a repaired row and new
 * mail on the same thread carry the SAME ref.
 */
export function deriveThreadRefFromRaw(raw: unknown): ThreadDerivation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  const normalized = normalizeUnipileEvent(event);
  if (normalized.threadRef) return { threadRef: normalized.threadRef, source: "provider" };
  const container = unipileMessageContainer(event);
  if (normalized.channel === "email") {
    const h = parseRfcThreadHeaders(container);
    const root = h.references[0] ?? h.inReplyTo ?? h.messageId;
    if (root) return { threadRef: `mid:${root}`, source: "headers" };
  }
  const recon = reconstructedThreadRef(normalized.channel, normalized.providerAccountId, container);
  return recon ? { threadRef: recon, source: "reconstructed" } : null;
}

/* ─────────────────────────── the batched repair ─────────────────────────── */

export interface ThreadRefRepairStats {
  tenant_id: string | null;
  dry_run: boolean;
  batches: number;
  scanned: number;
  /** In an apply run: rows actually written (the guarded update matched). In
   *  a dry run: rows that WOULD be written — stats.dry_run says which. */
  stamped_provider: number;
  stamped_headers: number;
  stamped_reconstructed: number;
  /** The named residue — nulls the pass can never repair: */
  threadless: number;   // the raw carries no thread signal at all (a normal outcome)
  no_raw_ref: number;   // the row has no raw to recover from
  missing_raw: number;  // the R2 object is gone
  queue_empty: boolean;
  deadline_hit: boolean;
  cursor_before: RepairCursor | null;
  cursor_after: RepairCursor | null;
  /** The acceptance numbers, re-read after the pass: the nulls that remain
   *  and the rate against the table. */
  remaining_null: number | null;
  total_messages: number | null;
  errors: string[];
}

export interface ThreadRefRepairOpts {
  tenantId?: string;
  /** rows per batch (R2 reads are pooled 16-wide inside a batch) */
  limit?: number;
  /** DEFAULT TRUE — an apply is an explicit dryRun:false */
  dryRun?: boolean;
  deadlineMs?: number;
  cursor?: RepairCursor | null;
  /** test seam — production is the real R2 read */
  getRaw?: (ref: string) => Promise<unknown>;
}

export const THREAD_REF_REPAIR_MAX_LIMIT = 500;
export const THREAD_REF_REPAIR_MAX_CHAIN_DEPTH = 30;

const cursorFilter = (c: RepairCursor) =>
  // quoted values: an ISO timestamp carries the filter grammar's own
  // punctuation (`.`, `:`, `+`) — unquoted it mis-parses
  `received_at.gt."${c.received_at}",and(received_at.eq."${c.received_at}",id.gt."${c.id}")`;

function countDerivation(stats: ThreadRefRepairStats, source: ThreadRefSource): void {
  if (source === "provider") stats.stamped_provider++;
  else if (source === "headers") stats.stamped_headers++;
  else stats.stamped_reconstructed++;
}

export async function repairThreadRefs(
  db: SupabaseClient,
  opts: ThreadRefRepairOpts = {},
): Promise<ThreadRefRepairStats> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), THREAD_REF_REPAIR_MAX_LIMIT);
  const dryRun = opts.dryRun ?? true;
  const getRaw = opts.getRaw ?? getRawObject;
  const deadline = opts.deadlineMs != null ? Date.now() + opts.deadlineMs : Infinity;
  const stats: ThreadRefRepairStats = {
    tenant_id: opts.tenantId ?? null, dry_run: dryRun,
    batches: 0, scanned: 0,
    stamped_provider: 0, stamped_headers: 0, stamped_reconstructed: 0,
    threadless: 0, no_raw_ref: 0, missing_raw: 0,
    queue_empty: false, deadline_hit: false,
    cursor_before: opts.cursor ?? null, cursor_after: opts.cursor ?? null,
    remaining_null: null, total_messages: null,
    errors: [],
  };
  let cursor = opts.cursor ?? null;

  while (true) {
    let q = db.from("messages")
      .select("id, raw_ref, received_at")
      .is("thread_ref", null)
      .order("received_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(limit);
    if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
    if (cursor) q = q.or(cursorFilter(cursor));
    const { data: rows, error } = await q;
    if (error) throw new Error(`thread-ref repair scan: ${error.message}`);
    const batch = rows ?? [];
    stats.batches++;
    stats.scanned += batch.length;

    const outcome = await pool(batch, 16, async (row) => {
      const rawRef = row.raw_ref as string | null;
      if (!rawRef) { stats.no_raw_ref++; return; }
      let raw: unknown;
      try {
        raw = await getRaw(rawRef);
      } catch (e) {
        const msg = (e as Error).message;
        if (/404|not found/i.test(msg)) stats.missing_raw++;
        else if (stats.errors.length < 20) stats.errors.push(`${row.id}: ${msg.slice(0, 120)}`);
        return;
      }
      const derived = deriveThreadRefFromRaw(raw);
      if (!derived) { stats.threadless++; return; }
      if (dryRun) { countDerivation(stats, derived.source); return; }
      // the guard: never stomp a live value — a concurrent stamper (the echo
      // reconcile, a second fire) wins, and the zero-match is just not counted
      const { error: upErr, data: marked } = await db.from("messages")
        .update({ thread_ref: derived.threadRef })
        .eq("id", row.id as string)
        .is("thread_ref", null)
        .select("id");
      if (upErr) { if (stats.errors.length < 20) stats.errors.push(`${row.id}: ${upErr.message}`); return; }
      if ((marked ?? []).length > 0) countDerivation(stats, derived.source);
    });
    for (const r of outcome.results) {
      if (r.status === "rejected" && stats.errors.length < 20) stats.errors.push(`pool: ${String(r.reason).slice(0, 120)}`);
    }

    if (batch.length) {
      const last = batch[batch.length - 1];
      cursor = { received_at: String(last.received_at), id: String(last.id) };
      stats.cursor_after = cursor;
    }
    // the honesty pair — never both true: queue_empty is PROVEN by a short
    // page, deadline_hit says the loop exited on time instead
    if (batch.length < limit) { stats.queue_empty = true; break; }
    if (Date.now() >= deadline) { stats.deadline_hit = true; break; }
  }

  // The acceptance read (X52.4: null rate < 10% after the pass, the residue
  // named by cause) — head counts, cheap on the partitioned table.
  let nulls = db.from("messages").select("id", { count: "exact", head: true }).is("thread_ref", null);
  if (opts.tenantId) nulls = nulls.eq("tenant_id", opts.tenantId);
  const { count: nullCount, error: nullErr } = await nulls;
  if (nullErr) stats.errors.push(`remaining-null count: ${nullErr.message}`);
  else stats.remaining_null = nullCount ?? null;
  let all = db.from("messages").select("id", { count: "exact", head: true });
  if (opts.tenantId) all = all.eq("tenant_id", opts.tenantId);
  const { count: totalCount, error: totalErr } = await all;
  if (totalErr) stats.errors.push(`total count: ${totalErr.message}`);
  else stats.total_messages = totalCount ?? null;

  return stats;
}

/**
 * The self-chain decision (the signature-mine / tonnage-identity precedent):
 * a hop fires while the queue remains and the depth wall stands, carrying the
 * cursor so residue pages can never block the repairable rows behind them.
 * queue_empty is the ONLY drain signal; a fresh fire without a cursor
 * re-scans from the start and — after a successful apply — writes zero rows.
 */
export function threadRefRepairChainBody(
  stats: Pick<ThreadRefRepairStats, "queue_empty" | "cursor_after">,
  aim: { tenantId?: string; limit?: number; deadlineMs?: number },
  chainDepth: number,
): Record<string, unknown> | null {
  if (stats.queue_empty || chainDepth >= THREAD_REF_REPAIR_MAX_CHAIN_DEPTH) return null;
  return {
    ...(aim.tenantId ? { tenant_id: aim.tenantId } : {}),
    ...(aim.limit ? { limit: aim.limit } : {}),
    ...(aim.deadlineMs ? { deadline_ms: aim.deadlineMs } : {}),
    dry_run: false,
    ...(stats.cursor_after ? { cursor: stats.cursor_after } : {}),
    chain_depth: chainDepth + 1,
  };
}
