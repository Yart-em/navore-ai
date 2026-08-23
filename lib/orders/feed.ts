/**
 * X53 — the orders feed read model. "What cargo has the inbox brought us?"
 * answered without a chat turn: every `cargo_orders` row the extraction
 * materialized (status heard/active), newest first, with the X42.3/4
 * freshness verdict computed ON READ — never stored, so a row's verdict can
 * never lie about having been computed at some earlier now.
 *
 * The read-path rules this module carries (X53.2):
 *  - Keyset pagination on (heard_at, id) — no OFFSET, no 1,000-row cap
 *    (X47.0b). The cursor is the last row of the previous page, verbatim.
 *  - Every PostgREST read captures `error` and THROWS — an empty feed because
 *    of a dropped error is the defect class this page must never reintroduce
 *    (X47.0a). The route turns the throw into a loud 500.
 *  - Stale orders are SHOWN with their verdict, never filtered — the feed is
 *    the record of what arrived; the boards are where validity gates bite.
 *  - `private` rows render for their OWN desk only (X53.1): RLS stops at the
 *    tenant (0123), so the desk scope is the query's own filter — one clause,
 *    here, never re-derived at a call site.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const ORDERS_FEED_DEFAULT_LIMIT = 50;
export const ORDERS_FEED_MAX_LIMIT = 200;

export type FreshnessVerdict = "valid" | "stale";

/** X42.3/X42.4: a declared position is valid for its window + 3 days. */
export const VALIDITY_GRACE_DAYS = 3;

/**
 * The X42.3/4 verdict, computed on read. A stated laycan end expires 3 days
 * after it passes; a row with NO parseable end date never expires (0085:
 * `valid_until is null or valid_until > now()` — NULL decays on the boards
 * instead of expiring). Both views gate on exactly this; the feed shows it.
 */
export function freshnessVerdict(
  laycanTo: string | null | undefined,
  now: Date = new Date(),
): { verdict: FreshnessVerdict; valid_until: string | null; stale_reason: string | null } {
  if (!laycanTo) return { verdict: "valid", valid_until: null, stale_reason: null };
  const end = Date.parse(laycanTo);
  if (!Number.isFinite(end)) return { verdict: "valid", valid_until: null, stale_reason: null };
  const validUntil = new Date(end + VALIDITY_GRACE_DAYS * 86_400_000);
  const stale = validUntil.getTime() <= now.getTime();
  return {
    verdict: stale ? "stale" : "valid",
    valid_until: validUntil.toISOString(),
    stale_reason: stale
      ? `laycan ended ${laycanTo}; the X42.3/4 window closed ${validUntil.toISOString().slice(0, 10)}`
      : null,
  };
}

/* ── keyset cursor (X47.0b) ── */

export interface OrdersFeedCursor {
  heard_at: string;
  id: string;
}

const ISO_LIKE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const UUID_LIKE = /^[0-9a-fA-F-]{32,36}$/;

/**
 * The PostgREST or-clause for "strictly older than the cursor row".
 * Values are QUOTED — an ISO timestamp carries the filter grammar's own
 * punctuation (`.`, `:`, `+`) and mis-parses bare (the thread-repair lesson,
 * lib/email/thread-repair.ts). Both parts are shape-checked before
 * interpolation: a clause built from caller input is an injection surface.
 */
export function ordersCursorClause(c: OrdersFeedCursor): string {
  if (!ISO_LIKE.test(c.heard_at) || !UUID_LIKE.test(c.id)) {
    throw new Error(`orders cursor is not a (heard_at, id) pair: ${JSON.stringify(c).slice(0, 120)}`);
  }
  return `heard_at.lt."${c.heard_at}",and(heard_at.eq."${c.heard_at}",id.lt."${c.id}")`;
}

/**
 * The P&C scope (X53.1): non-private rows for the whole tenant, private rows
 * for their OWN desk only. A deskless caller sees no private rows at all;
 * a private row with no desk attribution is owned by nobody and shows for
 * nobody — the safe default, stated here once.
 */
export function privateScopeClause(deskId: string | null): string {
  const base = "private.is.false,private.is.null";
  if (!deskId) return base;
  if (!UUID_LIKE.test(deskId)) throw new Error(`desk id is not a uuid: ${String(deskId).slice(0, 60)}`);
  return `${base},desk_id.eq."${deskId}"`;
}

/** opaque wire form: base64url JSON — decodable only through decodeOrdersCursor. */
export function encodeOrdersCursor(c: OrdersFeedCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

/** Null on ANY malformation — the route turns that into a 400, never a guess. */
export function decodeOrdersCursor(raw: string | null | undefined): OrdersFeedCursor | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8"));
    const c = parsed as Partial<OrdersFeedCursor> | null;
    if (!c || typeof c.heard_at !== "string" || typeof c.id !== "string") return null;
    if (!ISO_LIKE.test(c.heard_at) || !UUID_LIKE.test(c.id)) return null;
    return { heard_at: c.heard_at, id: c.id };
  } catch {
    return null;
  }
}

/* ── the row ── */

/** The feed's wire shape — every field nullable where the envelope's gap is
 *  real; the UI says "not stated" for those, never a guessed fill (X53.3). */
export interface OrderFeedRow {
  id: string;
  status: string;
  heard_at: string | null;
  private: boolean;
  cargo: string | null;
  stem_qty: number | null;
  /** 0..1 fraction (0.1 = ±10%); the producer's arithmetic, not re-derived. */
  tolerance: number | null;
  option_direction: string | null;
  sf: number | null;
  laycan_from: string | null;
  laycan_to: string | null;
  /** The verbatim laycan words, when the columns couldn't hold them. */
  laycan_text: string | null;
  /** The doctrine rule an inferred window came from — labelled, never silent. */
  laycan_inferred: string | null;
  load_code: string | null;
  /** Resolved NAME from the ports table — the feed never shows a bare code. */
  load_name: string | null;
  load_text: string | null;
  disch_code: string | null;
  disch_name: string | null;
  disch_text: string | null;
  channel: string | null;
  sender: string | null;
  /** X42.9: broker | direct | unknown. */
  source_type: string | null;
  /** Where the row came from: decoded from a message, or keyed by the desk. */
  provenance: "inbox" | "desk_entered" | "unknown";
  verdict: FreshnessVerdict;
  valid_until: string | null;
  stale_reason: string | null;
}

/** What the producing writer actually leaves on cargo_orders (X42.8, X51). */
export interface CargoOrderRow {
  id: string;
  status: string;
  private: boolean | null;
  desk_id: string | null;
  heard_at: string | null;
  stem_qty: number | null;
  tolerance: number | null;
  option_direction: string | null;
  sf: number | null;
  laycan_from: string | null;
  laycan_to: string | null;
  load_port: string | null;
  disch_port: string | null;
  terms: Record<string, unknown> | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Where a row came from — ONE rule, shared by the feed row and the source
 * panel so the list and the click-through can never disagree. register_order
 * and desk chat both stamp terms.source "mcp_desk"; the X42.8 materializer
 * stamps "desk_evidence" plus the source message id.
 */
export function orderProvenance(terms: Record<string, unknown> | null): "inbox" | "desk_entered" | "unknown" {
  const t = terms ?? {};
  if (str(t.source) === "mcp_desk") return "desk_entered";
  if (str(t.source_message_id) || str(t.source) === "desk_evidence") return "inbox";
  return "unknown";
}

/**
 * One raw row → the wire row. Pure, so the mapping (and its verdict) is
 * unit-tested without a database in the loop.
 */
export function toFeedRow(
  r: CargoOrderRow,
  portNames: Map<string, string>,
  now: Date = new Date(),
): OrderFeedRow {
  const t = r.terms ?? {};
  const loadCode = str(r.load_port);
  const dischCode = str(r.disch_port);
  const laycanTextFrom = str(t.laycan_text_from);
  const laycanTextTo = str(t.laycan_text_to);
  const laycanText = laycanTextFrom || laycanTextTo
    ? [laycanTextFrom, laycanTextTo].filter(Boolean).join(" – ")
    : null;
  const inferred = t.laycan_inferred as { rule?: unknown } | null;
  const v = freshnessVerdict(r.laycan_to, now);
  return {
    id: r.id,
    status: r.status,
    heard_at: r.heard_at,
    private: r.private === true,
    cargo: str(t.cargo),
    stem_qty: num(r.stem_qty),
    tolerance: num(r.tolerance),
    option_direction: str(r.option_direction),
    sf: num(r.sf),
    laycan_from: str(r.laycan_from),
    laycan_to: str(r.laycan_to),
    laycan_text: laycanText,
    laycan_inferred: str(inferred?.rule),
    load_code: loadCode,
    load_name: loadCode ? (portNames.get(loadCode) ?? null) : null,
    load_text: str(t.load_text),
    disch_code: dischCode,
    disch_name: dischCode ? (portNames.get(dischCode) ?? null) : null,
    disch_text: str(t.disch_text),
    channel: str(t.channel),
    sender: str(t.sender),
    source_type: str(t.source_type),
    provenance: orderProvenance(r.terms),
    verdict: v.verdict,
    valid_until: v.valid_until,
    stale_reason: v.stale_reason,
  };
}

export interface OrdersFeedPage {
  rows: OrderFeedRow[];
  /** Set when there is an older page; null at the end of the ledger. */
  next_cursor: OrdersFeedCursor | null;
}

/**
 * One keyset page of the feed. `limit + 1` rows are read so "there is more"
 * is a fact, not a guess; the extra row never leaves the server.
 *
 * Errors THROW (X47.0a): a PostgREST error returned as an empty 200 is the
 * exact defect class this page exists under — the route answers 500 instead.
 */
export async function fetchOrdersPage(
  db: SupabaseClient,
  opts: { deskId: string | null; cursor?: OrdersFeedCursor | null; limit: number; now?: Date },
): Promise<OrdersFeedPage> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(Math.floor(opts.limit), ORDERS_FEED_MAX_LIMIT));

  let q = db
    .from("cargo_orders")
    .select("id, status, private, desk_id, heard_at, stem_qty, tolerance, option_direction, sf, laycan_from, laycan_to, load_port, disch_port, terms")
    .in("status", ["heard", "active"])
    .or(privateScopeClause(opts.deskId))
    .order("heard_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);
  if (opts.cursor) q = q.or(ordersCursorClause(opts.cursor));

  const { data, error } = await q;
  if (error) throw new Error(`orders feed read: ${error.message}`);
  const raw = ((data ?? []) as unknown as CargoOrderRow[]);
  const pageRows = raw.slice(0, limit);
  const hasMore = raw.length > limit;

  // Codes → NAMES (X53.1: "resolved names, not bare codes"). Reference plane,
  // one bounded read per page; the free text rides terms when no code exists.
  const codes = [...new Set(pageRows.flatMap((r) => [str(r.load_port), str(r.disch_port)]).filter((c): c is string => c != null))];
  const portNames = new Map<string, string>();
  if (codes.length > 0) {
    const { data: ports, error: pErr } = await db
      .from("ports")
      .select("unlocode, name")
      .in("unlocode", codes);
    if (pErr) throw new Error(`orders feed port names: ${pErr.message}`);
    for (const p of ports ?? []) {
      portNames.set(String((p as { unlocode: unknown }).unlocode), String((p as { name: unknown }).name));
    }
  }

  const last = pageRows[pageRows.length - 1];
  return {
    rows: pageRows.map((r) => toFeedRow(r, portNames, now)),
    next_cursor: hasMore && last && last.heard_at ? { heard_at: last.heard_at, id: last.id } : null,
  };
}
