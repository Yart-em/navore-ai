/**
 * X53 — the orders feed. What this file pins:
 *
 *  - the read model: keyset pagination on (heard_at, id) proven past a seeded
 *    1,100-row fixture (the 1,000-row cap class stays dead — X47.0b), the
 *    X42.3/4 freshness verdict computed ON READ, stale shown not filtered,
 *    and every PostgREST error failing LOUDLY (X47.0a);
 *  - the P&C scope: a `private` order of ANOTHER desk is absent — not
 *    redacted — and a deskless caller sees no private rows at all (X53.1/4);
 *  - the click-through chain: order → evidence → message → R2 verbatim (R2
 *    stubbed), and the hand-entered order saying "desk-entered" with its
 *    input text.
 *
 * The keyset harness below is deliberately NOT fakeSupabase: the shared fake
 * treats `.or()` as a no-op, which would make a pagination test VACUOUS — a
 * dropped cursor clause would still "pass". This harness parses the clause
 * strictly and THROWS on any shape it cannot evaluate, so a broken or
 * dropped predicate fails the test instead of being ignored.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  decodeOrdersCursor,
  encodeOrdersCursor,
  fetchOrdersPage,
  freshnessVerdict,
  ordersCursorClause,
  privateScopeClause,
  toFeedRow,
  type CargoOrderRow,
  type OrdersFeedCursor,
} from "../lib/orders/feed";
import { loadOrderSource } from "../lib/orders/source";
import { fakeSupabase } from "./fake-supabase";

const feedSrc = readFileSync(new URL("../lib/orders/feed.ts", import.meta.url), "utf8");
const feedRouteSrc = readFileSync(new URL("../app/api/data/orders-feed/route.ts", import.meta.url), "utf8");
const sourceRouteSrc = readFileSync(new URL("../app/api/data/order-source/route.ts", import.meta.url), "utf8");
const viewSrc = readFileSync(new URL("../components/OrdersView.tsx", import.meta.url), "utf8");

const NOW = new Date("2026-08-23T12:00:00.000Z");
const DESK_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DESK_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/* ───────────────── the strict keyset harness ───────────────── */

/** Split a PostgREST or-clause on TOP-LEVEL commas only (quotes/parens nest). */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0, quoted = false, cur = "";
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function evalPred(row: Record<string, unknown>, pred: string): boolean {
  const p = pred.trim();
  if (p.startsWith("and(") && p.endsWith(")")) {
    return splitTopLevel(p.slice(4, -1)).every((q) => evalPred(row, q));
  }
  const m = /^(\w+)\.(eq|lt|is)\.(?:"([^"]*)"|([^,\s"][^,\s]*))$/.exec(p);
  if (!m) throw new Error(`harness cannot evaluate predicate: ${p} — a clause it cannot read must FAIL here, not pass silently`);
  const [, col, op, quoted, bare] = m;
  const val = quoted ?? bare;
  const rv = row[col];
  if (op === "is") {
    if (val === "null") return rv === null || rv === undefined;
    if (val === "false") return rv === false;
    if (val === "true") return rv === true;
    throw new Error(`is.${val} unsupported by the harness`);
  }
  if (op === "eq") return String(rv) === val;
  // lt on ISO timestamps / uuid ids: lexicographic IS the ordering when the
  // fixtures are uniformly formatted (they are).
  return rv != null && String(rv) < val;
}

interface RecordedRead { ors: string[]; statuses: string[] | null; limit: number | null }

/**
 * A cargo_orders-only stand-in that HONOURS the or-clauses. Everything the
 * feed query emits must be evaluable here or the test crashes — the vacuous
 * green is the failure this exists to prevent.
 */
function keysetDb(rows: CargoOrderRow[]) {
  const reads: RecordedRead[] = [];
  const db = {
    from(table: string) {
      assert.equal(table, "cargo_orders", "the feed reads cargo_orders only in this harness");
      const rec: RecordedRead = { ors: [], statuses: null, limit: null };
      reads.push(rec);
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.in = (col: string, vals: string[]) => { if (col === "status") rec.statuses = vals; return chain; };
      chain.or = (clause: string) => { rec.ors.push(clause); return chain; };
      chain.order = () => chain;
      chain.limit = (n: number) => { rec.limit = n; return chain; };
      chain.then = (resolve: (v: unknown) => void) => {
        let out = rows as unknown as Record<string, unknown>[];
        if (rec.statuses) out = out.filter((r) => rec.statuses!.includes(String(r.status)));
        // Chained .or() groups AND in PostgREST.
        for (const clause of rec.ors) out = out.filter((r) => splitTopLevel(clause).some((p) => evalPred(r, p)));
        out = [...out].sort((a, b) => {
          const ha = String(a.heard_at), hb = String(b.heard_at);
          if (ha !== hb) return ha < hb ? 1 : -1;          // heard_at DESC
          return String(a.id) < String(b.id) ? 1 : -1;     // id DESC tiebreak
        });
        if (rec.limit != null) out = out.slice(0, rec.limit);
        resolve({ data: out, error: null });
      };
      return chain;
    },
  } as unknown as SupabaseClient;
  return { db, reads };
}

let seq = 0;
function heardOrder(over: Partial<CargoOrderRow> & { terms?: Record<string, unknown> }): CargoOrderRow {
  seq++;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    status: "heard",
    private: false,
    desk_id: DESK_A,
    heard_at: "2026-08-20T09:00:00.000Z",
    stem_qty: 30000,
    tolerance: null,
    option_direction: null,
    sf: null,
    laycan_from: "2026-08-25",
    laycan_to: "2026-08-27",
    load_port: null,
    disch_port: null,
    terms: { cargo: "wheat", source: "desk_evidence" },
    ...over,
  };
}

/* ───────────────── the freshness verdict (X42.3/4, computed on read) ───────────────── */

test("X53: the X42.3/4 verdict — laycan end + 3 days; NULL never expires", () => {
  assert.equal(freshnessVerdict("2026-08-30", NOW).verdict, "valid");
  // the boundary itself: valid_until == now is OUT (the views gate `> now()`)
  assert.equal(freshnessVerdict("2026-08-20", NOW).verdict, "stale");
  assert.equal(freshnessVerdict("2026-08-19", NOW).verdict, "stale");
  assert.equal(freshnessVerdict("2026-08-21", NOW).verdict, "valid");
  assert.equal(freshnessVerdict(null, NOW).verdict, "valid", "no parseable end date decays, never expires (0085)");
  assert.equal(freshnessVerdict("not a date", NOW).verdict, "valid");
  const stale = freshnessVerdict("2026-08-19", NOW);
  assert.match(stale.stale_reason ?? "", /laycan ended 2026-08-19/, "the verdict carries its reason");
});

test("X53: the verdict is computed ON READ — the same row flips with the clock, nothing is stored", () => {
  const row = heardOrder({ laycan_to: "2026-08-24" });
  const earlier = toFeedRow(row, new Map(), new Date("2026-08-20T00:00:00Z"));
  const later = toFeedRow(row, new Map(), new Date("2026-09-01T00:00:00Z"));
  assert.equal(earlier.verdict, "valid");
  assert.equal(later.verdict, "stale", "same stored row, later read: the verdict moved — it was never persisted");
  // and the write path never carries it: no update/insert of a verdict column
  assert.ok(!feedSrc.includes(".update(") && !feedSrc.includes(".insert("), "the feed is a read path — it writes nothing");
  assert.match(feedSrc, /freshnessVerdict\(/, "the verdict is derived in the read mapping");
});

/* ───────────────── keyset pagination past 1,000 rows (X47.0b) ───────────────── */

test("X53/X47.0b: keyset pagination walks a 1,100-row ledger completely — no OFFSET, no overlap, no gap", async () => {
  // Ties everywhere: heard_at repeats every 7 rows, so the (heard_at, id)
  // tiebreak is exercised on EVERY page boundary, not just in theory.
  const rows: CargoOrderRow[] = [];
  for (let i = 0; i < 1100; i++) {
    const minute = Math.floor(i / 7);
    rows.push(heardOrder({
      id: `00000000-0000-4000-8000-${String(1100 - i).padStart(12, "0")}`, // newest rows get the SMALLEST ids within a tie — id DESC must not lose them
      heard_at: `2026-08-${String(22 - Math.floor(minute / 1440)).padStart(2, "0")}T${String(Math.floor((minute % 1440) / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`,
    }));
  }
  const { db, reads } = keysetDb(rows);

  const seen: string[] = [];
  let cursor: OrdersFeedCursor | null = null;
  let pages = 0;
  for (;;) {
    const page = await fetchOrdersPage(db, { deskId: DESK_A, cursor, limit: 200, now: NOW });
    pages++;
    for (const r of page.rows) {
      assert.ok(!seen.includes(r.id), `row ${r.id} appeared twice — the cursor clause lost or duplicated rows`);
      seen.push(r.id);
    }
    if (!page.next_cursor) break;
    assert.ok(page.rows.length > 0, "a page with a cursor must not be empty — that is how feeds stall");
    cursor = page.next_cursor;
    assert.ok(pages < 20, "pagination did not terminate — the cursor is not advancing");
  }
  assert.equal(seen.length, 1100, `every row seen exactly once across ${pages} pages — the 1,000-row cap class stays dead`);
  assert.ok(pages > 5, "1100 rows at 200/page must take 6 pages");

  // strictly descending on (heard_at, id) — the ledger's own order
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (let i = 1; i < seen.length; i++) {
    const prev = byId.get(seen[i - 1])!, cur = byId.get(seen[i])!;
    const keyPrev = `${prev.heard_at}|${prev.id}`, keyCur = `${cur.heard_at}|${cur.id}`;
    assert.ok(keyPrev > keyCur, `order broke at ${seen[i - 1]} → ${seen[i]}`);
  }
  // and the FIRST page is the newest — the feed leads with what just landed
  const firstPage = seen.slice(0, 200);
  assert.ok(firstPage.every((id) => byId.get(id)!.heard_at! >= "2026-08-22T02:"), "page one is the newest window");

  // every paginated read carried BOTH clauses: the P&C scope AND the cursor
  assert.equal(reads[0].ors.length, 1, "page one carries the private-scope clause only");
  for (const r of reads.slice(1)) {
    assert.equal(r.ors.length, 2, "a paginated read must carry scope AND cursor clauses");
    assert.match(r.ors[1], /^heard_at\.lt\."[^"]+",and\(heard_at\.eq\."[^"]+",id\.lt\."[^"]+"\)$/, "the keyset clause's shape");
  }
  assert.ok(!feedSrc.includes(".range("), "no OFFSET/range pagination on the feed");
});

test("X53: a cursor survives the wire round-trip; malformed cursors are rejected, never guessed", () => {
  const c = { heard_at: "2026-08-20T09:00:00.000Z", id: DESK_A };
  assert.deepEqual(decodeOrdersCursor(encodeOrdersCursor(c)), c);
  assert.equal(decodeOrdersCursor("not-base64!!!"), null);
  assert.equal(decodeOrdersCursor(Buffer.from('{"heard_at":"x","id":"y"}').toString("base64url")), null);
  assert.equal(decodeOrdersCursor(""), null);
  assert.equal(decodeOrdersCursor(null), null);
  assert.throws(() => ordersCursorClause({ heard_at: 'x",id.lt."injected', id: DESK_A }), /not a \(heard_at, id\) pair/);
  // quoted values: the thread-repair lesson (ISO punctuation mis-parses bare)
  assert.match(ordersCursorClause(c), /heard_at\.lt\."2026-08-20T09:00:00\.000Z"/);
  // the route turns a bad cursor into a 400, not a silent first page
  assert.match(feedRouteSrc, /status: 400/);
  assert.match(feedRouteSrc, /decodeOrdersCursor/);
});

/* ───────────────── the P&C scope (X53.1/X53.4) ───────────────── */

test("X53: private orders render for their OWN desk only — another desk's is absent, not redacted", async () => {
  const rows = [
    heardOrder({ id: "00000000-0000-4000-8000-0000000000a1", private: false, desk_id: DESK_B }),
    heardOrder({ id: "00000000-0000-4000-8000-0000000000a2", private: true, desk_id: DESK_A, heard_at: "2026-08-19T09:00:00.000Z" }),
    heardOrder({ id: "00000000-0000-4000-8000-0000000000a3", private: true, desk_id: DESK_B, heard_at: "2026-08-18T09:00:00.000Z" }),
    heardOrder({ id: "00000000-0000-4000-8000-0000000000a4", private: true, desk_id: null, heard_at: "2026-08-17T09:00:00.000Z" }),
  ];
  const { db } = keysetDb(rows);

  const mine = await fetchOrdersPage(db, { deskId: DESK_A, limit: 50, now: NOW });
  assert.deepEqual(mine.rows.map((r) => r.id).sort(), [
    "00000000-0000-4000-8000-0000000000a1",
    "00000000-0000-4000-8000-0000000000a2",
  ], "own desk's private + everyone else's non-private; desk B's private is ABSENT (not redacted), the deskless private shows for nobody");

  const deskless = await fetchOrdersPage(db, { deskId: null, limit: 50, now: NOW });
  assert.deepEqual(deskless.rows.map((r) => r.id), ["00000000-0000-4000-8000-0000000000a1"],
    "a caller with no desk sees no private rows at all — the safe default");

  // the clause itself: one definition, shape-checked before interpolation
  assert.equal(privateScopeClause(null), "private.is.false,private.is.null");
  assert.match(privateScopeClause(DESK_A), /desk_id\.eq\."aaaaaaaa/);
  assert.throws(() => privateScopeClause('x" or 1=1 --'), /not a uuid/);
});

test("X53: the source endpoint 404s a cross-desk private order — indistinguishable from never existing", async () => {
  const order = heardOrder({
    id: "00000000-0000-4000-8000-0000000000b1",
    private: true, desk_id: DESK_B,
    terms: { cargo: "secret stem", source: "desk_evidence", source_message_id: "m-1" },
  });
  const { db } = fakeSupabase({ cargo_orders: [order as never] });
  const r = await loadOrderSource(db, { orderId: order.id, deskId: DESK_A, getRaw: async () => ({ message: "x" }) });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.status, 404);
    assert.equal(r.error, "order not found", "same wording as a missing row — nothing leaks about existence");
  }
  // and the route maps the refusal to 404, not a redacted 200
  assert.match(sourceRouteSrc, /status: r\.status/);
});

/* ───────────────── stale: shown greyed, never filtered (X53.2) ───────────────── */

test("X53: stale orders are SHOWN with the verdict, not filtered from the feed", async () => {
  const rows = [
    heardOrder({ id: "00000000-0000-4000-8000-0000000000c1", laycan_to: "2026-08-30", heard_at: "2026-08-22T08:00:00.000Z" }),
    heardOrder({ id: "00000000-0000-4000-8000-0000000000c2", laycan_to: "2026-08-01", heard_at: "2026-08-22T07:00:00.000Z" }),
    heardOrder({ id: "00000000-0000-4000-8000-0000000000c3", laycan_to: null, heard_at: "2026-08-21T07:00:00.000Z" }),
  ];
  const { db } = keysetDb(rows);
  const page = await fetchOrdersPage(db, { deskId: DESK_A, limit: 50, now: NOW });
  assert.equal(page.rows.length, 3, "the stale row is IN the feed — validity gates bite on the boards, not here");
  const stale = page.rows.find((r) => r.id.endsWith("c2"))!;
  assert.equal(stale.verdict, "stale");
  assert.match(stale.stale_reason ?? "", /window closed/);
  assert.equal(page.rows.find((r) => r.id.endsWith("c3"))!.verdict, "valid", "no laycan end → decays, never expires");

  // greyed in the render: the stale row rides the greyest ramp step and says why
  assert.match(viewSrc, /verdict === "stale"/);
  assert.match(viewSrc, /fresh-5/, "stale rows render at the ramp's grey end");
  assert.match(viewSrc, /stale_reason/, "the verdict's reason is on the row");
  // and neither the route nor the lib filters on the verdict (comments
  // stripped first — the doctrine PROSE above names the rule)
  const feedCode = feedSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  assert.ok(!/verdict.*(filter|where)|\.filter\([^)]*verdict/.test(feedCode), "the feed never filters by verdict");
  // the ≤10-day rule stays a BOARD rule: no heard_at cutoff on the feed query
  assert.ok(!feedCode.includes("FRESH_ORDER_MAX_AGE_DAYS") && !feedCode.includes("interval"), "no X42.5 cutoff on the feed");
});

/* ───────────────── loud errors (X47.0a) ───────────────── */

test("X53/X47.0a: a PostgREST error fails LOUDLY — never an empty 200", async () => {
  const { db } = fakeSupabase(
    { cargo_orders: [] },
    { errors: { cargo_orders: { message: "permission denied for table cargo_orders" } } },
  );
  await assert.rejects(
    fetchOrdersPage(db, { deskId: DESK_A, limit: 50, now: NOW }),
    /orders feed read: permission denied/,
    "the error is captured and thrown with its message",
  );

  const { db: pDb } = fakeSupabase(
    {
      cargo_orders: [heardOrder({ load_port: "BRSSZ" }) as never],
      ports: [],
    },
    { errors: { ports: { message: "ports read blew up" } } },
  );
  await assert.rejects(
    fetchOrdersPage(pDb, { deskId: DESK_A, limit: 50, now: NOW }),
    /orders feed port names: ports read blew up/,
    "the name-resolution read is captured too — a silent fallback to bare codes is the quiet-defect shape",
  );

  // the route turns the throw into a 500 with the message, and logs it
  assert.match(feedRouteSrc, /status: 500/);
  assert.match(feedRouteSrc, /console\.error/);
  assert.doesNotMatch(feedRouteSrc, /rows: \[\]/, "no empty-200 swallow — an error path never fabricates an empty feed");
});

/* ───────────────── the list row's content (X53.1) ───────────────── */

test("X53: the row resolves port NAMES, never bare codes; gaps say so honestly", async () => {
  const rows = [
    heardOrder({
      id: "00000000-0000-4000-8000-0000000000d1",
      load_port: "BRSSZ", disch_port: "IQKUR",
      terms: { cargo: "wheat", source: "desk_evidence", sender: "charterer@cargo.co", channel: "email", source_type: "direct" },
    }),
    heardOrder({
      id: "00000000-0000-4000-8000-0000000000d2",
      heard_at: "2026-08-19T09:00:00.000Z",
      laycan_from: null, laycan_to: null,
      terms: { cargo: "clinker", source: "desk_evidence", load_text: "reni", disch_text: "constanta", laycan_text_from: "early SEP" },
    }),
  ];
  const { db } = fakeSupabase({
    cargo_orders: rows as never,
    ports: [{ unlocode: "BRSSZ", name: "Santos" }, { unlocode: "IQKUR", name: "Khor al Zubair" }] as never,
  });
  const page = await fetchOrdersPage(db, { deskId: DESK_A, limit: 50, now: NOW });
  const named = page.rows.find((r) => r.id.endsWith("d1"))!;
  assert.equal(named.load_name, "Santos", "the code resolved to the NAME");
  assert.equal(named.disch_name, "Khor al Zubair");
  assert.equal(named.sender, "charterer@cargo.co");
  assert.equal(named.provenance, "inbox");

  const free = page.rows.find((r) => r.id.endsWith("d2"))!;
  assert.equal(free.load_name, null);
  assert.equal(free.load_text, "reni", "unresolved ports ride their free text, never a guessed code (the x36 convention)");
  assert.equal(free.laycan_from, null);
  assert.equal(free.laycan_text, "early SEP", "the envelope's gap is shown with its verbatim text — 'not stated', never a guess (X53.3)");

  // the UI renders the name first and says "not stated" for the gap
  assert.match(viewSrc, /portLabel\(r\.load_name, r\.load_text\)/);
  assert.match(viewSrc, /not stated/);
});

test("X53: tolerance and option direction ride the row when the writer produced them", () => {
  const row = toFeedRow(
    heardOrder({ tolerance: 0.1, option_direction: "owners", stem_qty: 55000 }),
    new Map(), NOW,
  );
  assert.equal(row.tolerance, 0.1);
  assert.equal(row.option_direction, "owners");
  assert.match(viewSrc, /MOLOO/, "owners' option renders as MOLOO");
  assert.match(viewSrc, /MOLCHOPT/, "charterers' option renders as MOLCHOPT");
});

/* ───────────────── the click-through chain (X53.1/X53.4) ───────────────── */

const VERBATIM = "30K MT WHEAT 5 PCT MOLOO\nKAMBAROLKI PORT / ALEXANDRIA\nLYCN 25-30 AUG";

test("X53: decoded order → evidence → message → R2 verbatim, on demand", async () => {
  const order = heardOrder({
    id: "00000000-0000-4000-8000-0000000000e1",
    terms: { cargo: "wheat", source: "desk_evidence", source_message_id: "m-9", source_text: "capped copy" },
  });
  const { db } = fakeSupabase({
    cargo_orders: [order as never],
    evidence: [
      { id: "ev-1", fact_type: "cargo_order", source_message_id: "m-9", observed_at: "2026-08-22T09:00:00Z", extractor_version: "x1.4", model_id: "qwen3-235b", payload: { subject: "wheat", value: 30000, unit: "mt", load_port: "Kambarolki Port", disch_port: "Alexandria", laycan_from: "2026-08-25", laycan_to: "2026-08-30" } } as never,
      { id: "ev-2", fact_type: "open_tonnage", source_message_id: "m-9", observed_at: "2026-08-22T09:00:00Z", payload: { subject: "MV OTHER" } } as never, // a different fact on the same message — NOT the producing evidence
    ],
    messages: [
      { id: "m-9", channel: "email", sender: "charterer@cargo.co", received_at: "2026-08-22T09:00:00Z", direction: "inbound", raw_ref: "r2://raw-messages/raw/t/email/2026-08/m-9.json" } as never,
    ],
  });
  const refs: string[] = [];
  const r = await loadOrderSource(db, {
    orderId: order.id, deskId: DESK_A,
    getRaw: async (ref) => { refs.push(ref); return { message: VERBATIM, subject: "WHEAT STEM" }; },
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.source.provenance, "inbox");
  assert.equal(refs.length, 1, "the R2 read happens on this click only");
  assert.equal(refs[0], "r2://raw-messages/raw/t/email/2026-08/m-9.json");
  assert.ok(r.source.source_text?.includes("30K MT WHEAT"), "the VERBATIM source text");
  assert.ok(r.source.source_text?.includes("WHEAT STEM"), "the subject leads the extraction (extractText)");
  assert.equal(r.source.message?.sender, "charterer@cargo.co");
  assert.equal(r.source.message?.channel, "email");
  assert.equal(r.source.message?.received_at, "2026-08-22T09:00:00Z");
  assert.equal(r.source.evidence.length, 1, "only the cargo_order evidence is the machine's reading");
  assert.equal(r.source.evidence[0].payload.subject, "wheat");
  assert.equal(r.source.evidence[0].extractor_version, "x1.4", "the reading says WHO read it");
  assert.equal(r.source.source_text_note, null, "a clean read carries no gap note");

  // the panel labels the payload as the machine's reading and keeps R2 off the list path
  assert.match(viewSrc, /machine's reading/);
  assert.ok(!feedSrc.includes("getRawObject") && !feedSrc.includes("@/lib/r2"), "R2 stays off the list path (X53.2)");
});

test("X53: a hand-entered order says desk-entered and shows its free-text input", async () => {
  const order = heardOrder({
    id: "00000000-0000-4000-8000-0000000000e2",
    status: "active",
    terms: { cargo: "clinker", source: "mcp_desk", raw: "please register: 35k clinker Izmail → Mersin, lycn 1-5 Sep" },
  });
  const { db, calls } = fakeSupabase({ cargo_orders: [order as never] });
  const r = await loadOrderSource(db, {
    orderId: order.id, deskId: DESK_A,
    getRaw: async () => { throw new Error("R2 must not be touched for a desk-entered order"); },
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.source.provenance, "desk_entered");
  assert.equal(r.source.input_text, "please register: 35k clinker Izmail → Mersin, lycn 1-5 Sep");
  assert.equal(r.source.message, null);
  assert.equal(r.source.evidence.length, 0);
  assert.ok(!calls.some((c) => c.name === "messages" || c.name === "evidence"),
    "no message/evidence dig for a row that never came from one — provenance named, never blank");
  assert.match(viewSrc, /desk-entered/);
});

test("X53: the chain names its gaps — missing message, missing raw_ref, failed R2 read with the capped copy labelled", async () => {
  const base = {
    id: "00000000-0000-4000-8000-0000000000e3",
    terms: { cargo: "wheat", source: "desk_evidence", source_message_id: "m-gone", source_text: "the on-row capped copy" },
  };
  // message absent from the ledger
  const { db: db1 } = fakeSupabase({ cargo_orders: [heardOrder(base) as never], evidence: [], messages: [] });
  const r1 = await loadOrderSource(db1, { orderId: base.id, deskId: DESK_A, getRaw: async () => ({}) });
  assert.equal(r1.ok, true);
  if (r1.ok) assert.match(r1.source.source_text_note ?? "", /not in this tenant's ledger/);

  // message present, raw_ref null
  const { db: db2 } = fakeSupabase({
    cargo_orders: [heardOrder(base) as never],
    evidence: [],
    messages: [{ id: "m-gone", channel: "whatsapp", sender: "+905551112233", received_at: "2026-08-22T09:00:00Z", raw_ref: null } as never],
  });
  const r2 = await loadOrderSource(db2, { orderId: base.id, deskId: DESK_A, getRaw: async () => ({}) });
  if (r2.ok) assert.match(r2.source.source_text_note ?? "", /no raw_ref/);

  // R2 fails → the order row's capped copy is shown, LABELLED as such
  const { db: db3 } = fakeSupabase({
    cargo_orders: [heardOrder(base) as never],
    evidence: [],
    messages: [{ id: "m-gone", channel: "whatsapp", sender: "+905551112233", received_at: "2026-08-22T09:00:00Z", raw_ref: "r2://raw/x.json" } as never],
  });
  const r3 = await loadOrderSource(db3, {
    orderId: base.id, deskId: DESK_A,
    getRaw: async () => { throw new Error("R2 GET failed (404)"); },
  });
  if (r3.ok) {
    assert.equal(r3.source.source_text, "the on-row capped copy", "the capped on-row copy is the fallback, never a blank");
    assert.match(r3.source.source_text_note ?? "", /capped copy/, "the fallback is labelled, not laundered into the verbatim");
  }
});

test("X53: the source reads fail loudly too — evidence and message errors are captured", async () => {
  const order = heardOrder({
    id: "00000000-0000-4000-8000-0000000000e4",
    terms: { source: "desk_evidence", source_message_id: "m-1" },
  });
  const { db } = fakeSupabase(
    { cargo_orders: [order as never], evidence: [], messages: [] },
    { errors: { evidence: { message: "evidence exploded" } } },
  );
  await assert.rejects(
    loadOrderSource(db, { orderId: order.id, deskId: DESK_A, getRaw: async () => ({}) }),
    /order-source evidence read: evidence exploded/,
  );
  assert.match(sourceRouteSrc, /status: 500/);
});

/* ───────────────── placement + wiring ───────────────── */

test("X53: the feed is wired into the desk surface — nav entry, view, and both API routes", () => {
  const shellSrc = readFileSync(new URL("../components/Shell.tsx", import.meta.url), "utf8");
  const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
  assert.match(shellSrc, /"orders"/, "the view key exists");
  assert.match(shellSrc, /name="brief" \/> Orders/, "the rail entry exists");
  assert.match(pageSrc, /OrdersView/, "the view renders");
  assert.match(feedRouteSrc, /authenticateRead/, "the feed route is JWT→RLS scoped");
  assert.match(sourceRouteSrc, /authenticateRead/, "the source route is JWT→RLS scoped");
  assert.match(viewSrc, /showing the last/, "the window is stated (X53.2)");
});
