/**
 * X52.4 — the thread_ref repair (the X47.D.24 design, fired): one idempotent
 * pass over the null-thread_ref cohort (16,520 of 29,673 messages, 56%) from
 * the R2 raws. The ladder: provider thread id re-normalized by the ingest's
 * OWN normalizeUnipileEvent (repaired refs and new mail agree by
 * construction) → RFC822 Message-ID/References/In-Reply-To (`mid:<root>`) →
 * the subject+participants signature (`recon:`-prefixed, flagged by shape).
 * The residue stays null and is named by cause.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  deriveThreadRefFromRaw,
  normalizeThreadSubject,
  parseRfcThreadHeaders,
  reconstructedThreadRef,
  repairThreadRefs,
  threadRefRepairChainBody,
  THREAD_REF_REPAIR_MAX_CHAIN_DEPTH,
  type ThreadRefRepairStats,
} from "../lib/email/thread-repair";
import { normalizeUnipileEvent } from "../lib/unipile";

/* ─────────────────────────── the fake db ───────────────────────────
 * The x30-4-5 pattern, extended for this worker: order/limit/or-cursor are
 * APPLIED (the batch/chain honesty tests page for real), update matching is
 * deferred to await-time (supabase-js applies the chained filters when the
 * query is SENT), and { count, head } reads resolve a count. */

type Op = {
  op: string; table: string; payload?: unknown;
  filters: [string, string, unknown][];
  orders: [string, boolean][];
  lim?: number; head?: boolean;
};

const CURSOR_RE = /received_at\.gt\."([^"]+)",and\(received_at\.eq\."[^"]+",id\.gt\."([^"]+)"\)/;

function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [], orders: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      const matches = (r: Record<string, unknown>) =>
        rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "or") {
            const g = CURSOR_RE.exec(col);
            if (!g) return true; // the only or() this lane writes is the cursor
            return String(r.received_at) > g[1] || (String(r.received_at) === g[1] && String(r.id) > g[2]);
          }
          return true;
        });
      const filtered = () => {
        // stable sorts, last-declared key first → composite (received_at, id)
        let out = rows.filter(matches);
        for (const [col, asc] of [...rec.orders].reverse()) {
          out = [...out].sort((a, z) => {
            const d = String(a[col] ?? "").localeCompare(String(z[col] ?? ""));
            return asc ? d : -d;
          });
        }
        if (rec.lim != null) out = out.slice(0, rec.lim);
        return out;
      };
      b.select = (_cols?: string, o?: { count?: string; head?: boolean }) => { if (o?.head) rec.head = true; return chain(); };
      for (const m of ["eq", "neq", "is", "in", "not", "like", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => { rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.order = (col: string, o?: { ascending?: boolean }) => { rec.orders.push([col, o?.ascending !== false]); return chain(); };
      b.limit = (n: number) => { rec.lim = n; return chain(); };
      b.or = (s: string) => { rec.filters.push(["or", s, null]); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "update") {
          // filters only — orders/limit are read-path clauses
          const matched = rows.filter(matches);
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: matched.map((r) => ({ ...r })), error: null }).then(ok);
        }
        if (rec.head) return Promise.resolve({ data: null, count: filtered().length, error: null }).then(ok);
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops };
}

/* ─────────────────────────── raw fixtures ─────────────────────────── */

/** The sync envelope exactly as runEmailSync ingests it (X42.29). */
const SYNC_RAW = {
  type: "mail_received", channel: "email", account_id: "acc-1",
  message: {
    id: "e-1", conversation_id: "conv-1",
    from_attendee: { identifier: "broker@grain.co" },
    subject: "mv alpha open", date: "2026-07-01T09:00:00Z",
  },
};

/** The X42.28(b) wrapped webhook: the mail object one key down. */
const WRAPPED_RAW = {
  type: "mail_received", account_id: "acc-1",
  email: {
    id: "e-2", conversation_id: "conv-2",
    from_attendee: { identifier: "ops@owner.co" },
    date: "2026-07-02T09:00:00Z",
  },
};

/** A chat raw (the WhatsApp cohort — 103 of the nulls). */
const CHAT_RAW = {
  type: "whatsapp_message_new", channel: "whatsapp", account_id: "acc-wa",
  message: { id: "w-1", chat_id: "chat-9", sender_id: "905551112233", is_sender: 0, timestamp: 1754300000 },
};

/** No provider thread id, RFC822 headers as an object map. */
const HEADER_RAW = {
  type: "mail_received", channel: "email", account_id: "acc-1",
  message: {
    id: "e-3", from_attendee: { identifier: "broker@grain.co" },
    subject: "mv alpha open", date: "2026-07-03T09:00:00Z",
    headers: {
      "Message-ID": "<e3@grain.co>",
      "References": "<root@owner.co> <mid2@grain.co>",
      "In-Reply-To": "<mid2@grain.co>",
    },
  },
};

/** Subject + participants only — the last-resort cohort. */
const RECON_RAW = {
  type: "mail_received", channel: "email", account_id: "acc-1",
  message: {
    id: "e-4", from_attendee: { identifier: "Broker@Grain.co" },
    to_attendees: [{ identifier: "desk@navore.com" }],
    subject: "Re: mv alpha open", date: "2026-07-04T09:00:00Z",
  },
};

/** No thread signal of any kind — genuinely thread-less mail. */
const THREADLESS_RAW = {
  type: "mail_received", channel: "email", account_id: "acc-1",
  message: { id: "e-5", date: "2026-07-05T09:00:00Z" },
};

/* ─────────────────── 1. RFC822 header parsing ─────────────────── */

test("X52.4 headers: the object map parses case-insensitively; the References ROOT is the thread key", () => {
  const h = parseRfcThreadHeaders(HEADER_RAW.message as never);
  assert.equal(h.messageId, "e3@grain.co");
  assert.deepEqual(h.references, ["root@owner.co", "mid2@grain.co"]);
  assert.equal(h.inReplyTo, "mid2@grain.co");
});

test("X52.4 headers: the [{name, value}] array shape", () => {
  const h = parseRfcThreadHeaders({
    headers: [
      { name: "Message-ID", value: "<e5@grain.co>" },
      { name: "In-Reply-To", value: "<root@owner.co>" },
    ],
  });
  assert.equal(h.messageId, "e5@grain.co");
  assert.equal(h.inReplyTo, "root@owner.co");
  assert.deepEqual(h.references, []);
});

test("X52.4 headers: a raw RFC822 block — folded References unfold before parsing", () => {
  const h = parseRfcThreadHeaders({
    headers: "Message-ID: <e6@grain.co>\r\nReferences: <root@owner.co>\r\n\t<mid2@grain.co>\r\nSubject: mv alpha open",
  });
  assert.equal(h.messageId, "e6@grain.co");
  assert.deepEqual(h.references, ["root@owner.co", "mid2@grain.co"], "the folded second id survives");
});

test("X52.4 headers: references/in_reply_to ride top-level provider fields; message_id does NOT (provider-ambiguous)", () => {
  const h = parseRfcThreadHeaders({
    message_id: "prov-12345", // a provider id must never become a mid: key
    in_reply_to: "<root@owner.co>",
    references: "<root@owner.co> <a@b.co>",
  });
  assert.equal(h.messageId, null, "top-level message_id is the provider's id, not the RFC header");
  assert.deepEqual(h.references, ["root@owner.co", "a@b.co"]);
  assert.equal(h.inReplyTo, "root@owner.co");
});

test("X52.4 derivation order: References root beats In-Reply-To beats the message's own Message-ID", () => {
  assert.equal(deriveThreadRefFromRaw(HEADER_RAW)?.threadRef, "mid:root@owner.co");
  const irtOnly = { ...HEADER_RAW, message: { ...(HEADER_RAW.message as object), headers: { "In-Reply-To": "<root@owner.co>", "Message-ID": "<e7@grain.co>" } } };
  assert.equal(deriveThreadRefFromRaw(irtOnly)?.threadRef, "mid:root@owner.co");
  const midOnly = { ...HEADER_RAW, message: { ...(HEADER_RAW.message as object), headers: { "Message-ID": "<root@owner.co>" } } };
  assert.equal(deriveThreadRefFromRaw(midOnly)?.threadRef, "mid:root@owner.co");
  // the consistency consequence: a thread ROOT (own Message-ID) and its REPLY
  // (References[0] = the root's id) land on the SAME key
  assert.equal(deriveThreadRefFromRaw(midOnly)?.threadRef, deriveThreadRefFromRaw(HEADER_RAW)?.threadRef);
});

/* ─────────────── 2. the ladder + the ingest-consistency pin ─────────────── */

test("X52.4 the provider rung IS the ingest rule — repaired refs equal what new mail stamps", () => {
  for (const raw of [SYNC_RAW, WRAPPED_RAW, CHAT_RAW]) {
    const derived = deriveThreadRefFromRaw(raw);
    assert.ok(derived, "a threaded raw derives");
    assert.equal(derived!.source, "provider");
    // THE pin: the same function the sync/webhook/backfill stamp from — never
    // a copied rule that can drift from it
    assert.equal(derived!.threadRef, normalizeUnipileEvent(raw as never).threadRef);
    assert.ok(derived!.threadRef.length > 0);
  }
  assert.equal(deriveThreadRefFromRaw(SYNC_RAW)?.threadRef, "conv-1");
  assert.equal(deriveThreadRefFromRaw(WRAPPED_RAW)?.threadRef, "conv-2", "the wrapped X42.28(b) shape yields its thread");
  assert.equal(deriveThreadRefFromRaw(CHAT_RAW)?.threadRef, "chat-9");
});

test("X52.4 headers fallback only fires when the provider gives nothing", () => {
  const withBoth = {
    ...HEADER_RAW,
    message: { ...(HEADER_RAW.message as object), conversation_id: "conv-3" },
  };
  const d = deriveThreadRefFromRaw(withBoth);
  assert.equal(d?.source, "provider");
  assert.equal(d?.threadRef, "conv-3", "the provider id wins — header refs never shadow a real thread");
});

test("X52.4 the reconstructed rung: subject+participants signature, flagged recon:, reply-invariant", () => {
  const d = deriveThreadRefFromRaw(RECON_RAW);
  assert.equal(d?.source, "reconstructed");
  assert.match(d!.threadRef, /^recon:[0-9a-f]{16}$/, "the prefix IS the flag — never presented as a real provider thread");
  // "Re: mv alpha open" == "mv alpha open" == "FWD: Re: MV ALPHA OPEN  "
  const base = { ...RECON_RAW, message: { ...(RECON_RAW.message as object), subject: "mv alpha open" } };
  const fwd = { ...RECON_RAW, message: { ...(RECON_RAW.message as object), subject: "FWD: Re: MV ALPHA OPEN  " } };
  assert.equal(deriveThreadRefFromRaw(base)?.threadRef, d?.threadRef, "a reply lands on its parent's signature");
  assert.equal(deriveThreadRefFromRaw(fwd)?.threadRef, d?.threadRef);
  // a different participant set is a DIFFERENT thread
  const other = { ...RECON_RAW, message: { ...(RECON_RAW.message as object), to_attendees: [{ identifier: "other@navore.com" }] } };
  assert.notEqual(deriveThreadRefFromRaw(other)?.threadRef, d?.threadRef);
  // deterministic
  assert.equal(deriveThreadRefFromRaw(RECON_RAW)?.threadRef, d?.threadRef);
});

test("X52.4 threadless: no provider id, no headers, no subject, no participants → null, never a fabrication", () => {
  assert.equal(deriveThreadRefFromRaw(THREADLESS_RAW), null);
  assert.equal(deriveThreadRefFromRaw(null), null);
  assert.equal(deriveThreadRefFromRaw("a string raw"), null);
  assert.equal(normalizeThreadSubject("Re: fwd: MV Alpha  OPEN "), "mv alpha open");
  assert.equal(reconstructedThreadRef("email", "acc-1", {}), null, "no subject and no participants is thread-less");
});

/* ─────────────────────── 3. the repair pass ─────────────────────── */

const row = (id: string, receivedAt: string, rawRef: string | null) => ({
  id, tenant_id: "t-1", channel: "email", thread_ref: null, raw_ref: rawRef, received_at: receivedAt,
});

test("X52.4 apply: provider/headers/reconstructed rows stamp their refs through the guarded write", async () => {
  const db = fakeDb({
    messages: [
      row("m-1", "2026-07-01T09:00:00Z", "r2/1"),
      row("m-2", "2026-07-03T09:00:00Z", "r2/2"),
      row("m-3", "2026-07-04T09:00:00Z", "r2/3"),
    ],
  });
  const raws: Record<string, unknown> = { "r2/1": SYNC_RAW, "r2/2": HEADER_RAW, "r2/3": RECON_RAW };
  const stats = await repairThreadRefs(db.client as never, {
    dryRun: false,
    getRaw: (ref) => Promise.resolve(raws[ref]),
  });
  assert.equal(stats.scanned, 3);
  assert.equal(stats.stamped_provider, 1);
  assert.equal(stats.stamped_headers, 1);
  assert.equal(stats.stamped_reconstructed, 1);
  assert.equal(stats.queue_empty, true);
  assert.equal(stats.deadline_hit, false, "the honesty pair — never both true");
  const updates = db.ops.filter((o) => o.table === "messages" && o.op === "update");
  assert.equal(updates.length, 3);
  for (const u of updates) {
    assert.ok(
      u.filters.some(([m, col, v]) => m === "is" && col === "thread_ref" && v === null),
      "every write is guarded .is(thread_ref, null) — a live value is never stomped",
    );
  }
  const byId = new Map(updates.map((u) => [String(u.filters.find(([m, c]) => m === "eq" && c === "id")?.[2]), u]));
  assert.equal((byId.get("m-1")!.payload as { thread_ref: string }).thread_ref, "conv-1");
  assert.equal((byId.get("m-2")!.payload as { thread_ref: string }).thread_ref, "mid:root@owner.co");
  assert.match((byId.get("m-3")!.payload as { thread_ref: string }).thread_ref, /^recon:/);
  // the acceptance read rides the stats
  assert.equal(stats.remaining_null, 0);
  assert.equal(stats.total_messages, 3);
});

test("X52.4 dry-run purity: derives everything, writes NOTHING, and says so", async () => {
  const db = fakeDb({ messages: [row("m-1", "2026-07-01T09:00:00Z", "r2/1"), row("m-2", "2026-07-04T09:00:00Z", "r2/3")] });
  const raws: Record<string, unknown> = { "r2/1": SYNC_RAW, "r2/3": RECON_RAW };
  const stats = await repairThreadRefs(db.client as never, { getRaw: (ref) => Promise.resolve(raws[ref]) });
  assert.equal(stats.dry_run, true, "dry_run defaults TRUE — an apply is explicit");
  assert.equal(stats.stamped_provider + stats.stamped_reconstructed, 2, "the report names what WOULD be stamped");
  assert.equal(db.ops.filter((o) => o.op === "update").length, 0, "a dry run writes nothing");
  assert.ok(db.ops[0].table === "messages" && db.ops.every((o) => o.op !== "insert"), "no mutations of any kind");
});

test("X52.4 idempotent: the re-run after apply scans zero rows and writes zero rows", async () => {
  const db = fakeDb({ messages: [row("m-1", "2026-07-01T09:00:00Z", "r2/1"), row("m-2", "2026-07-04T09:00:00Z", "r2/3")] });
  const raws: Record<string, unknown> = { "r2/1": SYNC_RAW, "r2/3": RECON_RAW };
  const getRaw = (ref: string) => Promise.resolve(raws[ref]);
  const first = await repairThreadRefs(db.client as never, { dryRun: false, getRaw });
  assert.equal(first.stamped_provider + first.stamped_reconstructed, 2);
  const writesAfterApply = db.ops.filter((o) => o.op === "update").length;
  const second = await repairThreadRefs(db.client as never, { dryRun: false, getRaw });
  assert.equal(second.scanned, 0, "stamped rows leave the cohort — the scan selects thread_ref-null only");
  assert.equal(second.queue_empty, true);
  assert.equal(db.ops.filter((o) => o.op === "update").length, writesAfterApply, "zero rows touched");
  assert.equal(second.remaining_null, 0);
});

test("X52.4 the residue is named by cause: no_raw_ref / missing_raw / threadless — and never written", async () => {
  const db = fakeDb({
    messages: [
      row("m-1", "2026-07-01T09:00:00Z", null),            // no raw to recover from
      row("m-2", "2026-07-02T09:00:00Z", "r2/gone"),       // the R2 object is gone
      row("m-3", "2026-07-05T09:00:00Z", "r2/5"),          // genuinely thread-less
    ],
  });
  const stats = await repairThreadRefs(db.client as never, {
    dryRun: false,
    getRaw: (ref) => ref === "r2/gone"
      ? Promise.reject(new Error("R2 GET failed (404) for r2://x"))
      : Promise.resolve(THREADLESS_RAW),
  });
  assert.equal(stats.scanned, 3);
  assert.equal(stats.no_raw_ref, 1);
  assert.equal(stats.missing_raw, 1);
  assert.equal(stats.threadless, 1, "the raw with no thread signal is counted, never fabricated");
  assert.equal(stats.stamped_provider + stats.stamped_headers + stats.stamped_reconstructed, 0);
  assert.equal(db.ops.filter((o) => o.op === "update").length, 0);
  assert.equal(stats.remaining_null, 3, "the residue stays null — genuinely thread-less mail is a normal outcome");
  assert.equal(stats.queue_empty, true);

  // the threadless row, reached for real
  const db2 = fakeDb({ messages: [row("m-3", "2026-07-05T09:00:00Z", "r2/5")] });
  const s2 = await repairThreadRefs(db2.client as never, { dryRun: false, getRaw: () => Promise.resolve(THREADLESS_RAW) });
  assert.equal(s2.threadless, 1);
  assert.equal(db2.ops.filter((o) => o.op === "update").length, 0);
});

test("X52.4 deadline/queue honesty + the cursor: a deadline-hit run names it and resumes where it stopped", async () => {
  const db = fakeDb({
    messages: [row("m-1", "2026-07-01T09:00:00Z", "r2/1"), row("m-2", "2026-07-03T09:00:00Z", "r2/2")],
  });
  const raws: Record<string, unknown> = { "r2/1": SYNC_RAW, "r2/2": HEADER_RAW };
  const getRaw = (ref: string) => Promise.resolve(raws[ref]);
  const first = await repairThreadRefs(db.client as never, { dryRun: false, getRaw, limit: 1, deadlineMs: 0 });
  assert.equal(first.deadline_hit, true, "the loop exited on TIME and says so");
  assert.equal(first.queue_empty, false, "never both true");
  assert.equal(first.scanned, 1);
  assert.deepEqual(first.cursor_after, { received_at: "2026-07-01T09:00:00Z", id: "m-1" });

  const second = await repairThreadRefs(db.client as never, { dryRun: false, getRaw, limit: 1, cursor: first.cursor_after });
  assert.equal(second.scanned, 1, "the cursor pages past the first row — residue can never head-of-line block");
  assert.equal(second.queue_empty, true);
  assert.equal(second.stamped_headers, 1, "m-2 repaired on the resume");
  assert.deepEqual(second.cursor_before, first.cursor_after);
});

/* ─────────────────────── 4. the self-chain ─────────────────────── */

test("X52.4 the chain decision: fires while the queue remains, carries the cursor, walled at the depth cap", () => {
  const cursor = { received_at: "2026-07-01T09:00:00Z", id: "m-1" };
  const stats = { queue_empty: false, cursor_after: cursor } as Pick<ThreadRefRepairStats, "queue_empty" | "cursor_after">;
  const body = threadRefRepairChainBody(stats, { tenantId: "t-1", limit: 500, deadlineMs: 240_000 }, 0);
  assert.deepEqual(body, {
    tenant_id: "t-1", limit: 500, deadline_ms: 240_000,
    dry_run: false, cursor, chain_depth: 1,
  });
  assert.equal(threadRefRepairChainBody({ queue_empty: true, cursor_after: cursor }, {}, 0), null, "queue_empty is the only drain signal");
  assert.equal(threadRefRepairChainBody(stats, {}, THREAD_REF_REPAIR_MAX_CHAIN_DEPTH), null, "the depth wall stands");
  // a chain with nothing behind the cursor still fires — the next hop proves empty
  assert.ok(threadRefRepairChainBody({ queue_empty: false, cursor_after: null }, {}, 0));
});

/* ─────────────────── 5. the route + repo tripwires ─────────────────── */

const routeSrc = readFileSync(new URL("../app/api/workers/thread-ref-repair/route.ts", import.meta.url), "utf8");
const libSrc = readFileSync(new URL("../lib/email/thread-repair.ts", import.meta.url), "utf8");

test("X52.4 the route is the one-off precedent: secret-gated POST, heartbeated, dry-run default, self-chaining", () => {
  assert.match(routeSrc, /secretEquals\(req\.headers\.get\("x-ingest-secret"\)/, "POST + x-ingest-secret, the one-off gate");
  assert.match(routeSrc, /withHeartbeat\("thread-ref-repair"/, "runs logged in worker_runs under the route's name");
  assert.match(routeSrc, /parsed\.data\.dry_run \?\? true/, "dry-run default TRUE — an apply is an explicit dry_run:false");
  assert.match(routeSrc, /threadRefRepairChainBody\(stats, aim, chainDepth\)/, "the chain fires on the pure decision");
  assert.match(routeSrc, /fireWorker\(/, "the timeout-confirmed dispatch");
  assert.match(routeSrc, /dryRun \? null : threadRefRepairChainBody/, "a DRY RUN never chains — one report");
});

test("X52.4 the repair derives through the INGEST'S OWN normalizer — the consistency pin at the wiring level", () => {
  assert.match(libSrc, /import \{ normalizeUnipileEvent, unipileMessageContainer \} from "@\/lib\/unipile"/,
    "the provider rung is normalizeUnipileEvent itself — repaired refs and new mail agree by construction");
  assert.match(libSrc, /normalizeUnipileEvent\(event\)/, "the derivation calls the ingest rule, not a copy of it");
});

test("X52.4 one-off tripwire: the worker is in NEITHER vercel.json NOR the WORKERS cron registry", () => {
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] };
  assert.ok(!vercel.crons.some((c) => c.path.includes("thread-ref-repair")),
    "no cron — ops-incidents binds the WORKERS registry to vercel.json's crons exactly");
  const anomalies = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  assert.ok(!anomalies.includes("thread-ref-repair"), "no registry entry — the email-repair/contact-dedup/tonnage-identity precedent");
});
