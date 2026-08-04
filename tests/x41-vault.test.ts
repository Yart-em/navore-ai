/**
 * X41 — the coordinate vault, pinned against the 48-hour failure set: the
 * Armada wk31 two-markets case, the verbatim substring check, the named-gap
 * retrieval, hub discipline (Rotterdam ≠ Istanbul), and the anchor pin that
 * is never the outlier. The pure rules are probed directly; the write path
 * runs against a fake db and injected gates.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  verbatimCheck, parseEffectiveWindow, decayStatus, evidenceTier, syndicationDedup,
  coordsMatch, coordDeltas, retrieve, coordsOf, type VaultRow, type Coords,
} from "../lib/market/vault";
import { segmentMarketReport } from "../lib/market/segment";
import { divergentPairs, CONTRADICTION_TOL } from "../lib/market/contradict";
import { landReportToVault, queryVault } from "../lib/market/vault-writer";
import { folderPrior } from "../lib/mining/cascade";

/* ── the pure rules ── */

test("X41.2: the substring check — commas fold, everything else rejects at zero model cost", () => {
  assert.equal(verbatimCheck(20336, "BSI 11TC at $20,336/day", "… the BSI 11TC at $20,336/day this week …").ok, true);
  assert.equal(verbatimCheck(20337, "BSI 11TC at $20,336/day", "… the BSI 11TC at $20,336/day …").ok, false, "a misread digit dies here");
  assert.equal(verbatimCheck(683, "VLSFO 683", "Rotterdam 786").ok, false, "the quote must appear in the SOURCE too");
});

test("X41.1: the window is the week COVERED — wk31 = 27 Jul–2 Aug 2026, never the receipt date", () => {
  const w = parseEffectiveWindow("Armada weekly report, week 31", new Date("2026-08-03T10:00:00Z"))!;
  assert.deepEqual(w, { effective_from: "2026-07-27", effective_to: "2026-08-02" });
  assert.equal(parseEffectiveWindow("no window here", new Date()), null, "no window, no row — the receipt date is forbidden");
  // a future window rolls back a year, never invents a future benchmark
  const y = parseEffectiveWindow("week 52", new Date("2026-01-05T00:00:00Z"))!;
  assert.ok(y.effective_from.startsWith("2025-12"));
});

test("X41.7: decay from window END, by volatility class", () => {
  const war = decayStatus({ effective_to: "2026-07-30", decay_class: "war_zone_coaster" }, new Date("2026-08-09T00:00:00Z"));
  assert.equal(war.state, "stale", "a war-zone coaster lane is stale inside two weeks");
  assert.ok(war.note.includes("age named"));
  const idx = decayStatus({ effective_to: "2026-08-02", decay_class: "index" }, new Date("2026-08-06T00:00:00Z"));
  assert.equal(idx.state, "fresh");
  const ldt = decayStatus({ effective_to: "2026-04-15", decay_class: "recycling_ldt" }, new Date("2026-08-06T00:00:00Z"));
  assert.equal(ldt.state, "aging", "113 days past window end, past the 90-day class decay");
});

test("X41.3: the hierarchy — own pins > reported fixture > index > assessed > sentiment > derived (never an observation)", () => {
  assert.ok(evidenceTier("own_negotiation") < evidenceTier("reported_fixture"));
  assert.ok(evidenceTier("reported_fixture") < evidenceTier("index"));
  assert.ok(evidenceTier("index") < evidenceTier("assessed_range"));
  assert.ok(evidenceTier("assessed_range") < evidenceTier("sentiment"));
  assert.ok(evidenceTier("sentiment") < evidenceTier("derived_estimate"), "a triangulation can never masquerade as an observation");
  assert.ok(evidenceTier("refusal") === evidenceTier("own_fixture"), "'60 levels no go' is first-person evidence too");
});

test("X41.3: different coordinates NEVER compete — the CVB range and the Danube fixture are two markets", () => {
  const a = coordsOf({ load_basin: "cvb", segment: "5-7k" } as never);
  const b = coordsOf({ load_basin: "ua_danube", segment: "3-4k" } as never);
  assert.equal(coordsMatch(a, b), false);
  assert.deepEqual(coordDeltas(a as Coords, b as Coords).sort(), ["basin", "segment"]);
});

test("X41.6: two sources quoting one upstream print are ONE source", () => {
  const rows = [
    { unit: "$/day", value_lo: 20336, value_hi: 20336, effective_from: "2026-07-27", upstream: "BSI" },
    { unit: "$/day", value_lo: 20336, value_hi: 20336, effective_from: "2026-07-27", upstream: "BSI" },
    { unit: "$/day", value_lo: 19500, value_hi: 19500, effective_from: "2026-07-27", upstream: "self" },
  ];
  assert.equal(syndicationDedup(rows).length, 2, "the common-root rule, verbatim from X39.9");
});

/* ── X41.8.6: Deleted Items are a nudge, never a kill ── */

test("X41.8.6: a cargo circular in Deleted Items still enters intake (folder prior ranks, never kills)", () => {
  assert.equal(folderPrior("Deleted Items"), -1, "a nudge — the Richards Bay coal order sat here");
  assert.equal(folderPrior("chartering-dry"), 2);
  assert.ok(folderPrior("Deleted Items") > -Infinity, "never excluded");
});

/* ── the write path, executed (fake db + injected gates) ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "neq") return String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "gte") return String(r[col]) >= String(v);
          return true;
        }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => {
        rec.op = "update"; rec.payload = p;
        for (const r of filtered()) Object.assign(r, p as Record<string, unknown>);
        return chain();
      };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const ARMADA_ROW = {
  value_lo: 27, value_hi: 29, unit: "$/mt",
  segment: "5-7k", basis_vessel: null, load_basin: "ua", discharge_basin: "east_med",
  parcel_band: "unspecified", cargo: "wheat", war_risk_regime: "black_sea",
  quote_verbatim: "Ukraine – East Med USD 27–29 (wk31)",
  source_type: "assessed_range" as const, scope_note: "charterers continued searching for alternative loading options through Danube and Romanian ports",
  effective_window_text: "week 31",
};

const OWN_ROW = {
  value_lo: 62, value_hi: 65, unit: "$/mt",
  // the COARSE surface: a naive read of "взял по 63 danube-egypt 3.5k" stores
  // the same coordinates as the Armada row — the gate fires, and the hidden
  // mismatch (danube vs seaports, 3–4k vs 5–7k) is the gate's to find
  segment: "5-7k", basis_vessel: null, load_basin: "ua", discharge_basin: "east_med",
  parcel_band: "unspecified", cargo: "wheat", war_risk_regime: "black_sea",
  quote_verbatim: "взял по 63, danube-egypt 3.5k",
  source_type: "assessed_range" as const, scope_note: null,
  effective_window_text: "week 31",
};

function fakeSegment(rows: unknown[]): typeof segmentMarketReport {
  return (async () => ({
    rows: rows.map((r) => ({ ...(r as object), effective_from: "2026-07-27", effective_to: "2026-08-02" })),
    rejected: [],
    report_scope_notes: [],
    is_market_report: true,
    modelId: "test-segment",
  })) as never;
}

test("X41.8.1: Armada wk31 + the desk's own WhatsApp — TWO rows, a dated premium relation, no averaging, the pin is never the outlier", async () => {
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  // (1) the Armada report lands first (assessed range, ua→east_med)
  const seg1 = fakeSegment([ARMADA_ROW]);
  const land1 = await landReportToVault(db.client as never, "t-1",
    { text: "Armada weekly wk31 … Ukraine – East Med USD 27–29 (wk31) …", source: "Armada", received_at: "2026-08-03T09:00:00Z" },
    { segmentImpl: seg1 });
  assert.equal(land1.rows_landed, 1);
  // (2) the desk's own WhatsApp traffic lands as an OWN pin at the same coarse basin
  const seg2 = fakeSegment([OWN_ROW]);
  const adjudicateImpl = (async (pairs: unknown[]) => ({
    verdicts: (pairs as unknown[]).map((_, i) => ({
      pair_idx: i,
      resolution: "split_keep_both" as const,
      hidden_coordinate: "basin (ua_danube ≠ ua_seaports — a 2–3× gap is two markets, not a contradiction)",
      spread_kind: "danube_premium_over_cvb",
      spread_ratio: 2.25,
      reason: "the Armada row excludes the Danube by its own scope note; the desk's 62–65 is Danube river 3–4k",
    })),
    modelId: "test-k3",
  })) as never;
  const land2 = await landReportToVault(db.client as never, "t-1",
    { text: "взял по 63, danube-egypt 3.5k … 60 levels no go", source: "desk_whatsapp", received_at: "2026-08-03T10:00:00Z", source_type_override: "own_negotiation" },
    { segmentImpl: seg2, adjudicateImpl });

  // both rows kept — the gate saw the pair (same coarse basin, 2.25× divergence)
  assert.equal(land2.pairs_adjudicated, 1);
  assert.equal(land2.rows_landed, 1, "the own pin lands ACTIVE");
  const rows = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.state !== "quarantined"), "the split keeps BOTH — no averaging, nothing quarantined");
  assert.ok(!rows.some((r) => r.source_type === "own_negotiation" && r.state === "quarantined"), "the desk's own fixture is never flagged as an outlier against 'the market'");
  // the dated premium relation landed
  const spread = db.ops.find((o) => o.table === "market_spread_relations" && o.op === "upsert")!.payload as Record<string, unknown>;
  assert.equal(spread.kind, "danube_premium_over_cvb");
  assert.equal(spread.ratio, 2.25);
  assert.equal(spread.as_of, "2026-07-27", "dated to the window the split was computed at");
  // the scope sentence rode as data
  const assessed = rows.find((r) => r.source_type === "assessed_range")!;
  assert.ok(String(assessed.scope_note ?? "").includes("Danube"), "the author's own caveat is stored, never summarized away");
});

test("X41.4: a GENUINE same-coordinate divergence — the tier decides the side, and a pin is never quarantined", async () => {
  const existing = [{
    id: "old-1", tenant_id: "t-1", source: "assessed-report", source_type: "assessed_range",
    value_lo: 60, value_hi: 62, unit: "$/mt", segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt",
    parcel_band: "unspecified", cargo: "wheat", war_risk_regime: "black_sea",
    effective_from: "2026-07-27", effective_to: "2026-08-02", state: "active",
  }];
  const db = fakeDb({ market_benchmarks: existing, market_spread_relations: [] });
  const adjudicateImpl = (async (pairs: unknown[]) => ({
    verdicts: (pairs as unknown[]).map((_, i) => ({
      pair_idx: i, resolution: "quarantine_new" as const, hidden_coordinate: null,
      spread_kind: null, spread_ratio: null, reason: "genuine same-coordinate divergence",
    })),
    modelId: "test-k3",
  })) as never;
  // an OWN pin contradicting the assessed row at the SAME coordinates: the
  // tier flips the model's quarantine_new — the assessed row dies, never the pin
  const land = await landReportToVault(db.client as never, "t-1",
    { text: "взял по 63", source: "desk_whatsapp", received_at: "2026-08-03T10:00:00Z", source_type_override: "own_negotiation" },
    { segmentImpl: fakeSegment([{ ...OWN_ROW, segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt", value_lo: 30, value_hi: 31 }]), adjudicateImpl });
  assert.equal(land.pairs_adjudicated, 1);
  const old = (db.client.from("market_benchmarks") as never) && existing[0];
  assert.equal((old as Record<string, unknown>).state, "quarantined", "the demoted side quarantines — the model said 'new', the tier said the assessed row");
  const ownInsert = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  assert.ok(ownInsert.every((r) => r.state !== "quarantined"), "the pin is never the number that quarantines");
});

test("X41.2: a row failing the verbatim check never enters the vault (zero model cost, zero tolerance)", async () => {
  const seg: typeof segmentMarketReport = (async (text: string, receivedAt: Date, opts?: { chat?: unknown }) => {
    const chat = (async () => ({
      data: {
        is_market_report: true,
        report_scope_notes: [],
        rows: [
          { ...ARMADA_ROW, value_lo: 28, value_hi: 29, quote_verbatim: "Ukraine – East Med USD 27–29 (wk31)" }, // 28 not in quote
        ],
      },
      modelId: "test",
      usage: null,
    })) as never;
    return (await import("../lib/market/segment")).segmentMarketReport(text, receivedAt, { chat } as never);
  }) as never;
  // call the REAL segmentMarketReport with the fake chat through the writer's segmentImpl
  const realSeg = (await import("../lib/market/segment")).segmentMarketReport;
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  const land = await landReportToVault(db.client as never, "t-1",
    { text: "Armada weekly wk31 … Ukraine – East Med USD 27–29 (wk31) …", source: "Armada", received_at: "2026-08-03T09:00:00Z" },
    {
      segmentImpl: (async (text: string, at: Date) =>
        realSeg(text, at, {
          chat: (async () => ({
            data: {
              is_market_report: true, report_scope_notes: [],
              rows: [{ ...ARMADA_ROW, value_lo: 28, quote_verbatim: "Ukraine – East Med USD 27–29 (wk31)", effective_window_text: "week 31" }],
            },
            modelId: "test", usage: null,
          })) as never,
        })) as never,
    });
  assert.equal(land.rows_landed, 0);
  assert.equal(land.rows_rejected_verbatim, 1, "the misread digit died at zero model cost");
  assert.equal(db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").length, 0);
  void seg;
});

/* ── the retrieval (X41.5) ── */

const VAULT_ROWS: VaultRow[] = [
  {
    source: "BSI", source_type: "index", value_lo: 20336, value_hi: 20336, unit: "$/day",
    segment: "11TC", load_basin: "unspecified", discharge_basin: "unspecified", parcel_band: "unspecified",
    cargo: "unspecified", war_risk_regime: "unspecified", effective_from: "2026-07-27", effective_to: "2026-08-02", decay_class: "index",
  },
  {
    source: "vendor-report", source_type: "derived_estimate", value_lo: 17500, value_hi: 17500, unit: "$/day",
    segment: "52-63.5k", load_basin: "arabian_sea", discharge_basin: "unspecified", parcel_band: "unspecified",
    cargo: "clinker", war_risk_regime: "red_sea", effective_from: "2026-07-27", effective_to: "2026-08-02", decay_class: "war_zone_coaster",
    derived: { method: "triangulated between Asia rv 15.5k and BSI 20.3k", inputs: { low: 15500, high: 20336 } },
  },
];

test("X41.8.2: the reservation query returns the derived estimate WITH method — never a bare borrowed print", () => {
  const hit = retrieve(VAULT_ROWS, {
    load_basin: "arabian_sea", discharge_basin: "unspecified", segment: "52-63.5k",
    parcel_band: "unspecified", cargo: "clinker", war_risk_regime: "red_sea", unit: "$/day",
  }, new Date("2026-08-03T00:00:00Z"));
  assert.equal(hit.kind, "exact");
  assert.equal(hit.row!.source_type, "derived_estimate");
  assert.ok(String((hit.row!.derived as { method: string }).method).includes("triangulated"), "the method travels with the number — it can never masquerade as an observation");
});

test("X41.8.4/5: a retrieval miss produces a NAMED gap, and a Rotterdam price never answers an Istanbul bunker query", () => {
  const bunkers: VaultRow[] = [
    { source: "hub-report", source_type: "index", value_lo: 683, value_hi: 683, unit: "$/mt", segment: "VLSFO", load_basin: "rotterdam", discharge_basin: "unspecified", parcel_band: "unspecified", cargo: "bunker", war_risk_regime: "unspecified", effective_from: "2026-08-01", effective_to: "2026-08-02" },
  ];
  const hit = retrieve(bunkers, {
    load_basin: "istanbul", discharge_basin: "unspecified", segment: "VLSFO",
    parcel_band: "unspecified", cargo: "bunker", war_risk_regime: "unspecified", unit: "$/mt",
  }, new Date("2026-08-03T00:00:00Z"));
  assert.equal(hit.kind, "nearest");
  assert.ok(hit.note.includes("differs: basin"), "the gap is NAMED — 683 Rotterdam is never read as Istanbul's price");
  const none = retrieve([], { load_basin: "fujairah", discharge_basin: "unspecified", segment: "VLSFO", parcel_band: "unspecified", cargo: "bunker", war_risk_regime: "unspecified", unit: "$/mt" }, new Date());
  assert.equal(none.kind, "none");
  assert.ok(none.note.includes("gap"));
});

test("divergentPairs: tolerance band and coordinate discipline", () => {
  const a = { ...VAULT_ROWS[0], load_basin: "black_sea" };
  const same = { ...a, value_lo: 21000, value_hi: 21000 };
  assert.equal(divergentPairs([a], [same]).length, 0, "3% apart is inside the band");
  const far = { ...a, value_lo: 30000, value_hi: 30000 };
  assert.equal(divergentPairs([a], [far]).length, 1, "47% apart is a gate event");
  const otherBasin = { ...a, load_basin: "ua_danube" };
  assert.equal(divergentPairs([a], [otherBasin]).length, 0, "different coordinates never pair");
  assert.ok(CONTRADICTION_TOL === 0.15);
});

/* ── the X41 bounty round: regressions pinned ── */

test("bounty #2: the verbatim check is token-aware — a DELETED digit fails as loudly as a substituted one", () => {
  assert.equal(verbatimCheck(20337, "BSI 11TC at $20,336/day", "… BSI 11TC at $20,336/day …").ok, false, "substituted digit");
  assert.equal(verbatimCheck(2033, "BSI 11TC at $20,336/day", "… BSI 11TC at $20,336/day …").ok, false, "DELETED digit — the digit soup certified this");
  assert.equal(verbatimCheck(20, "BSI 11TC at $20,336/day", "… BSI 11TC at $20,336/day …").ok, false, "a prefix is not a number");
  assert.equal(verbatimCheck(20336, "BSI 11TC at $20,336/day", "… BSI 11TC at $20,336/day …").ok, true);
  assert.equal(verbatimCheck(20.3, "BSI at $20.3k", "… BSI at $20.3k …").ok, true, "the k-notation folds when printed exactly");
  // the named floor: a small value matching a run inside an identifier ("11"
  // from "11TC") passes the string check — it is a floor, not a proof; the
  // segmenter zod + the gate carry the semantic layer
  assert.equal(verbatimCheck(11, "BSI 11TC at $20,336/day", "… BSI 11TC at $20,336/day …").ok, true, "named string-floor: identifier runs match — documented, not hidden");
});

test("bounty #3: a text-grade rate lands as a sentiment row with NULL numbers — never invented precision", async () => {
  const realSeg = (await import("../lib/market/segment")).segmentMarketReport;
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  const land = await landReportToVault(db.client as never, "t-1",
    { text: "owner says very high 90ies bec of huge war insurance, wk31", source: "desk_whatsapp", received_at: "2026-08-03T10:00:00Z", source_type_override: "own_negotiation" },
    {
      segmentImpl: (async (text: string, at: Date) =>
        realSeg(text, at, {
          chat: (async () => ({
            data: {
              is_market_report: true, report_scope_notes: [],
              rows: [{
                value_lo: null, value_hi: null, unit: "$/mt", segment: "3-4k", basis_vessel: null,
                load_basin: "ua_danube", discharge_basin: "egypt", parcel_band: null, cargo: "wheat",
                war_risk_regime: "black_sea", quote_verbatim: "very high 90ies bec of huge war insurance",
                source_type: "sentiment", scope_note: null, effective_window_text: "week 31",
              }],
            },
            modelId: "test", usage: null,
          })) as never,
        })) as never,
    });
  assert.equal(land.rows_landed, 1, "the owner's words land — as sentiment, verbatim, NOT as a hard number");
  const row = db.ops.find((o) => o.table === "market_benchmarks" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(row.value_lo, null);
  assert.equal(row.value_hi, null);
  assert.ok(String(row.quote_verbatim).includes("90ies"), "the quote is the data; no 90 was manufactured");
});

test("bounty #4/5: dedup keeps different cargos, and one print from two reports is ONE source across landings", async () => {
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  const segWheatCorn = fakeSegment([
    { ...ARMADA_ROW, cargo: "wheat" },
    { ...ARMADA_ROW, cargo: "corn" },
  ]);
  const land1 = await landReportToVault(db.client as never, "t-1",
    { text: "x", source: "Armada", received_at: "2026-08-03T09:00:00Z" }, { segmentImpl: segWheatCorn });
  assert.equal(land1.rows_landed, 2, "wheat and corn at the same rate are TWO observations, never one");
  // the same print from a second report on a later day dedupes against the vault
  const land2 = await landReportToVault(db.client as never, "t-1",
    { text: "y", source: "The Freight", received_at: "2026-08-04T09:00:00Z" }, { segmentImpl: fakeSegment([{ ...ARMADA_ROW, cargo: "wheat" }]) });
  assert.equal(land2.rows_landed, 0, "the second source quoting the same print adds nothing (X41.6)");
  assert.ok(land2.rejected.some((r) => r.reason.includes("syndication dedup")), "and the skip is LOUD");
});

test("bounty #6/7: the quote rides with ITS row's coordinates; basis_vessel is never dropped", async () => {
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  const seg = fakeSegment([
    { ...ARMADA_ROW, quote_verbatim: "QUOTE-UA 27-29", basis_vessel: "MV ALPHA" },
    { ...ARMADA_ROW, load_basin: "cvb", quote_verbatim: "QUOTE-CVB 27-29", basis_vessel: "MV BETA" },
  ]);
  await landReportToVault(db.client as never, "t-1", { text: "x", source: "Armada", received_at: "2026-08-03T09:00:00Z" }, { segmentImpl: seg });
  const rows = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  const ua = rows.find((r) => r.load_basin === "ua")!;
  const cvb = rows.find((r) => r.load_basin === "cvb")!;
  assert.equal(ua.quote_verbatim, "QUOTE-UA 27-29");
  assert.equal(cvb.quote_verbatim, "QUOTE-CVB 27-29", "each row keeps its OWN cell — value-only matching misassigned them");
  assert.equal(ua.basis_vessel, "MV ALPHA");
  assert.equal(cvb.basis_vessel, "MV BETA");
});

test("bounty #8: two desk pins contradicting — the NEWER voice supersedes, loudly; equal third-parties quarantine both with review advised", async () => {
  const existing = [{
    id: "pin-old", tenant_id: "t-1", source: "desk_whatsapp", source_type: "own_fixture",
    value_lo: 60, value_hi: 62, unit: "$/mt", segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt",
    parcel_band: "unspecified", cargo: "wheat", war_risk_regime: "black_sea",
    effective_from: "2026-07-27", effective_to: "2026-08-02", state: "active",
  }];
  const db = fakeDb({ market_benchmarks: existing, market_spread_relations: [] });
  const adjudicateImpl = (async (pairs: unknown[]) => ({
    verdicts: (pairs as unknown[]).map((_, i) => ({
      pair_idx: i, resolution: "quarantine_both" as const, hidden_coordinate: null,
      spread_kind: null, spread_ratio: null, reason: "two pins genuinely diverge",
    })),
    modelId: "test-k3",
  })) as never;
  const land = await landReportToVault(db.client as never, "t-1",
    { text: "взял по 31", source: "desk_whatsapp", received_at: "2026-08-03T10:00:00Z", source_type_override: "own_fixture" },
    { segmentImpl: fakeSegment([{ ...OWN_ROW, segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt", value_lo: 30, value_hi: 31 }]), adjudicateImpl });
  assert.equal((existing[0] as Record<string, unknown>).state, "quarantined", "the OLDER pin is superseded by the desk's newer voice (churn)");
  assert.match(String((existing[0] as Record<string, unknown>).quarantine_reason ?? ""), /NEWER/);
  const ownInsert = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  assert.ok(ownInsert.some((r) => r.source_type === "own_fixture" && r.state !== "quarantined"), "the newer pin lands ACTIVE — a pin is never the number that dies");
  assert.equal(land.rows_quarantined, 1, "one supersede, counted once, with the update's error read");
});

test("bounty #10/11/12: the Monday-publish window resolves forward; a year-back window REJECTS; future decay clamps", () => {
  // the report about NEXT week, published Monday
  const fwd = parseEffectiveWindow("week 32", new Date("2026-07-27T09:00:00Z"))!;
  assert.deepEqual(fwd, { effective_from: "2026-08-03", effective_to: "2026-08-09" }, "the weekly report covering next week — the 8-day grace, no year rollback");
  // "31st week" phrasing resolves (the doc promised it)
  const th = parseEffectiveWindow("the 31st week", new Date("2026-08-03T09:00:00Z"))!;
  assert.deepEqual(th, { effective_from: "2026-07-27", effective_to: "2026-08-02" });
  // future decay: no negative ages, no 'fresh forever'
  const fut = decayStatus({ effective_to: "2027-08-09", decay_class: "index" }, new Date("2026-08-03T00:00:00Z"));
  assert.equal(fut.age_d, 0);
  assert.ok(fut.note.includes("not yet decaying") || fut.note.includes("ends in"));
});

test("bounty #14/15: 'nearest' dies past 3 deltas; two all-unspecified rows never pair at the gate", () => {
  const unrelated: VaultRow = {
    source: "x", source_type: "index", value_lo: 100, value_hi: 100, unit: "$/day",
    segment: "cape", load_basin: "ecsa", discharge_basin: "china", parcel_band: "180k",
    cargo: "iron ore", war_risk_regime: "none", effective_from: "2026-08-01", effective_to: "2026-08-02",
  };
  const hit = retrieve([unrelated], {
    load_basin: "arabian_sea", discharge_basin: "east_med", segment: "52-63.5k",
    parcel_band: "unspecified", cargo: "clinker", war_risk_regime: "red_sea", unit: "$/day",
  }, new Date());
  assert.equal(hit.kind, "none", "6 deltas is not 'nearest' — it is unrelated, and the gap is the answer");
  const unspecA = { ...VAULT_ROWS[0], load_basin: "unspecified", source: "Report A" };
  const unspecB = { ...VAULT_ROWS[0], load_basin: "unspecified", source: "Report B", value_lo: 99000, value_hi: 99000 };
  assert.equal(divergentPairs([unspecA], [unspecB]).length, 0, "different sources, nothing in common — no manufactured gate event");
});

/* ── the verify round's regressions, pinned ── */

test("verify NEW-1: a sentence-final number is still verbatim — 'взял по 63.' is how rates are written", () => {
  assert.equal(verbatimCheck(63, "взял по 63.", "… взял по 63. …").ok, true, "the trailing dot is punctuation, not part of the number");
  assert.equal(verbatimCheck(20336, "fixed at $20,336.", "… fixed at $20,336. …").ok, true);
  assert.equal(verbatimCheck(2033, "fixed at $20,336.", "… fixed at $20,336. …").ok, false, "the deletion class stays dead");
});

test("verify NEW-2: a desk-format date is a clean 400, never a silent month-swap", async () => {
  const { POST } = await import("../app/api/workers/report-vault/route");
  const req = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body), headers: { "x-ingest-secret": process.env.INGEST_WEBHOOK_SECRET ?? "" } });
  process.env.INGEST_WEBHOOK_SECRET = "test-secret";
  for (const d of ["03.08.2026", "2026-13-45", "2026-08-03 garbage"]) {
    const res = await POST(req({ tenant_id: "00000000-0000-0000-0000-000000000000", source: "x", text: "some market report text here", received_at: d }) as never);
    assert.equal(res.status, 400, `"${d}" → 400, never a silent misparse`);
  }
});

test("verify NEW-3: same-price rows on different CARGOS keep their own quotes", async () => {
  const db = fakeDb({ market_benchmarks: [], market_spread_relations: [] });
  const seg = fakeSegment([
    { ...ARMADA_ROW, cargo: "wheat", quote_verbatim: "QUOTE-WHEAT 27-29" },
    { ...ARMADA_ROW, cargo: "corn", quote_verbatim: "QUOTE-CORN 27-29" },
  ]);
  await landReportToVault(db.client as never, "t-1", { text: "x", source: "Armada", received_at: "2026-08-03T09:00:00Z" }, { segmentImpl: seg });
  const rows = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  assert.equal(rows.find((r) => r.cargo === "wheat")!.quote_verbatim, "QUOTE-WHEAT 27-29");
  assert.equal(rows.find((r) => r.cargo === "corn")!.quote_verbatim, "QUOTE-CORN 27-29");
});

test("verify NEW-4: two prints of the SAME index pair (the misprint class); unspecified-vs-specified still never pairs", () => {
  const bsiA = { ...VAULT_ROWS[0], load_basin: "unspecified", source: "BSI" };
  const bsiB = { ...VAULT_ROWS[0], load_basin: "unspecified", source: "BSI", value_lo: 30336, value_hi: 30336 };
  assert.equal(divergentPairs([bsiA], [bsiB]).length, 1, "a misread BSI that passed the substring check meets the gate");
  const otherSource = { ...bsiB, source: "Freight Weekly" };
  assert.equal(divergentPairs([bsiA], [otherSource]).length, 0, "different sources with nothing else in common — no manufactured event");
  const specified = { ...VAULT_ROWS[0], load_basin: "black_sea" };
  const unspecified = { ...VAULT_ROWS[0], load_basin: "unspecified" };
  assert.equal(divergentPairs([specified], [unspecified]).length, 0, "one side specified, one not — no market in common");
});

test("verify #8 residual: churn holds for EVERY verdict on two pins — a pin never dies to a side-pick", async () => {
  for (const resolution of ["quarantine_new", "quarantine_existing"] as const) {
    const existing = [{
      id: "pin-x", tenant_id: "t-1", source: "desk_whatsapp", source_type: "own_fixture",
      value_lo: 60, value_hi: 62, unit: "$/mt", segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt",
      parcel_band: "unspecified", cargo: "wheat", war_risk_regime: "black_sea",
      effective_from: "2026-07-27", effective_to: "2026-08-02", state: "active",
    }];
    const db = fakeDb({ market_benchmarks: existing.map((r) => ({ ...r })), market_spread_relations: [] });
    const adjudicateImpl = (async (pairs: unknown[]) => ({
      verdicts: (pairs as unknown[]).map((_, i) => ({ pair_idx: i, resolution, hidden_coordinate: null, spread_kind: null, spread_ratio: null, reason: "genuine" })),
      modelId: "t",
    })) as never;
    const land = await landReportToVault(db.client as never, "t-1",
      { text: "x", source: "desk_whatsapp", received_at: "2026-08-03T10:00:00Z", source_type_override: "own_negotiation" },
      { segmentImpl: fakeSegment([{ ...OWN_ROW, segment: "3-4k", load_basin: "ua_danube", discharge_basin: "egypt", value_lo: 30, value_hi: 31 }]), adjudicateImpl });
    assert.equal(land.rows_landed, 1, `${resolution}: the newer pin lands ACTIVE under every verdict`);
    const inserts = db.ops.filter((o) => o.table === "market_benchmarks" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
    assert.ok(inserts.every((r) => r.state !== "quarantined"), `${resolution}: never the newer pin`);
    assert.ok(land.errors.some((e) => e.startsWith("[advisory]")), "advisories are prefixed, never confused with failures");
  }
});
