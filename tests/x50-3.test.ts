/**
 * X50.3 — delta work only: STALENESS is the unit of spend. The pins:
 *
 *   1. THE TILER'S SLA — a tile whose newest fix is inside POSITION_SLA_MS
 *      (3 h) is skipped by the sweep and COUNTED (tiles_fresh_skipped, never
 *      a silent skip); a tile whose newest fix is STALE is swept; a
 *      never-swept tile (no fixes at all) is always due (X44.5a); and the
 *      coverage % reads the union — fresh-skipped tiles count as COVERAGE
 *      (they were already covered), never as newly swept.
 *   2. DEST RESOLUTION AT INGEST — an extract write carrying a
 *      destination/open/position text resolves it through the X46.3
 *      waterfall THEN (deterministic rungs: ZERO model calls); a residue
 *      text rides the batched model call exactly once; the second circular
 *      carrying the same text is FREE (the permanent dest_resolutions cache).
 *   3. NEVER RE-BOUGHT — a statics pass over a hull with a fresh
 *      statics_checked_at spends nothing (ensureStatics' own doctrine,
 *      pinned at the guard); an ownership sync over a hull with a fresh
 *      vessel_ownership row spends nothing (the X50.3 guard in
 *      syncOwnership — the sieve's freeCure path re-bought her every run).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runAisDiscoverySweep, runCommissionedSweep, circleTiles, anchorsForRun,
  partitionTilesByFixFreshness, SWEEP_MAX_AREAS_PER_RUN,
  type SweepGeometryRow,
} from "../lib/ais/sweep";
import { FixtureProvider, type SweepAnchor } from "../lib/ais/provider";
import type { IsochroneRouteFn } from "../lib/ais/isochrone";
import { portCoords } from "../lib/ais/reachability";
import { ensureStatics } from "../lib/ais/statics";
import { syncOwnership } from "../lib/discovery/ownership";
import { runExtractionBatch } from "../lib/pipeline/extract";
import { fakeSupabase } from "./fake-supabase";

const NOW = new Date("2026-08-14T12:00:00Z");
const FRESH_FIX = new Date(NOW.getTime() - 1 * 3600_000).toISOString(); // 1 h old — inside the 3 h SLA
const STALE_FIX = new Date(NOW.getTime() - 5 * 3600_000).toISOString(); // 5 h old — older than the SLA

/* ── 1 · the tiler ─────────────────────────────────────────────────────── */

test("X50.3: the freshness partition — a fresh fix inside the SLA skips the tile; stale or absent fixes leave it DUE", async () => {
  const tiles: SweepAnchor[] = [
    { key: "t#1", basin: "t", lat: 44.0, lon: 29.0, radiusNm: 50 },
    { key: "t#2", basin: "t", lat: 45.2, lon: 29.0, radiusNm: 50 },
    { key: "t#3", basin: "t", lat: 44.0, lon: 31.0, radiusNm: 50 },
  ];
  const { db } = fakeSupabase({
    vessel_positions: [
      { imo: 9000001, lat: 44.0, lon: 29.0, observed_at: FRESH_FIX }, // inside t#1's disk, FRESH
      { imo: 9000002, lat: 45.2, lon: 29.0, observed_at: STALE_FIX }, // inside t#2's disk but STALE
    ],
  });
  const part = await partitionTilesByFixFreshness(db as never, tiles, NOW);
  assert.deepEqual(part.fresh, ["t#1"], "the tile with a fresh fix is fresh-skipped");
  assert.deepEqual(part.due.map((t) => t.key), ["t#2", "t#3"], "the stale-fixed tile AND the never-swept tile are both due (X44.5a)");
  assert.equal(part.note, null);
});

test("X50.3: the standing sweep re-sweeps ONLY stale tiles — the fresh-skipped tile is counted, named, never bought", async () => {
  const GEOM: SweepGeometryRow[] = [
    { kind: "port_circle", key: "test-constanta", label: "Constanța roads", lat: 44.2, lon: 28.7, radius_nm: 80, priority: 10, last_swept_at: null },
    { kind: "chokepoint", key: "test-bosphorus", label: "Bosphorus", lat: 41.1, lon: 29.1, radius_nm: 60, priority: 20, last_swept_at: null },
  ];
  const slice = anchorsForRun(GEOM.flatMap(circleTiles), SWEEP_MAX_AREAS_PER_RUN, NOW).sweep;
  assert.ok(slice.length >= 2, `the fixture slice tiles (got ${slice.length})`);
  const { db } = fakeSupabase({
    sweep_geometry: GEOM as unknown as Record<string, unknown>[],
    vessel_positions: [
      { imo: 9000001, lat: slice[0].lat, lon: slice[0].lon, observed_at: FRESH_FIX },
      { imo: 9000002, lat: slice[1].lat, lon: slice[1].lon, observed_at: STALE_FIX },
    ],
  });
  const provider = new FixtureProvider([], []);
  const bought: string[] = [];
  const orig = provider.areaSweep.bind(provider);
  provider.areaSweep = async (a) => { bought.push(a.key); return orig(a); };

  const stats = await runAisDiscoverySweep(provider, { now: NOW, db: db as never });
  assert.equal(stats.tiles_fresh_skipped, 1, "the fresh tile is COUNTED on the run stats — never a silent skip");
  assert.ok(stats.errors.some((e) => e.includes("fresh-skipped") && e.includes(slice[0].key)), "the skip is NAMED with the tile key");
  assert.ok(!bought.includes(slice[0].key), "the vendor call for the fresh tile was never spent");
  assert.ok(bought.includes(slice[1].key), "the tile whose newest fix is STALE is re-bought");
  assert.deepEqual(bought.sort(), slice.slice(1).map((a) => a.key).sort(), "every other slice tile is stale-or-never-swept — all due");
});

test("X50.3: the commissioned sweep — fresh tile skipped + counted + read as coverage through the UNION, stale and never-swept tiles swept", async () => {
  const center = portCoords("MAJFL");
  assert.ok(center, "Jorf Lasfar is in the routing artifact");
  const tileSet = circleTiles({ key: "order:o1", lat: center.lat, lon: center.lon, radius_nm: 120 });
  assert.ok(tileSet.length >= 3, `the fixture circle actually tiles (got ${tileSet.length})`);
  const { db, to } = fakeSupabase({
    sweep_geometry: [],
    cargo_orders: [{ id: "o1" }],
    vessel_positions: [
      { imo: 9000001, lat: tileSet[0].lat, lon: tileSet[0].lon, observed_at: FRESH_FIX },
      { imo: 9000002, lat: tileSet[1].lat, lon: tileSet[1].lon, observed_at: STALE_FIX },
    ],
  });
  const provider = new FixtureProvider([], []);
  const bought: string[] = [];
  const orig = provider.areaSweep.bind(provider);
  provider.areaSweep = async (a) => { bought.push(a.key); return orig(a); };

  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-18", terms: {},
    // the stored circle is FRESH (inputs match) — the run tiles exactly tileSet
    reach_radius_nm: 120,
    reach_inputs: { laycan_to: "2026-08-18", load_port: "MAJFL", vessel_class: null },
  }, { kind: "register", now: NOW, route: (async () => null) as IsochroneRouteFn });

  assert.equal(r.tiles_total, tileSet.length, "the whole circle is the tile set (no standing coverage seeded)");
  assert.equal(r.stats.tiles_fresh_skipped, 1, "the fresh tile is counted");
  assert.ok(r.notes.some((n) => n.includes("fresh-skipped")), "the skip is named on the run notes");
  assert.ok(!bought.includes(tileSet[0].key), "the fresh tile was never bought");
  assert.ok(bought.includes(tileSet[1].key), "the stale-fixed tile was re-bought");
  assert.equal(r.swept.length, tileSet.length - 1, "every other tile — stale or never-swept — was swept (X44.5a)");
  assert.equal(r.tiles_swept_total, tileSet.length - 1, "the fresh-skipped tile is NOT counted as newly swept");
  assert.equal(r.coverage_pct, 100, "coverage reads the UNION: the fresh-skipped tile was already covered, so a delta-only run still completes the circle");
  assert.equal(r.remaining, 0, "nothing is owed — the chain stops (a second order into a fresh basin buys ZERO vendor sweep calls)");
  const logWrite = to("cargo_orders").find((w) => w.op === "update" && Array.isArray((w.row as { sweep_log?: unknown[] }).sweep_log));
  const entry = (logWrite!.row as { sweep_log: { fresh_skipped?: number }[] }).sweep_log[0];
  assert.equal(entry.fresh_skipped, 1, "the ledger says what staleness was paid");
});

/* ── 2 · destination resolution at INGEST time ─────────────────────────── */

/* the extract harness (the x42-14 pattern), extended: an upsert the
 * dest_resolutions write-back needs, and handlers that answer PER ASKED ID
 * so two sequential batch runs over different messages share one stub */
type Row = Record<string, unknown>;
type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function extractFakeDb(tables: Record<string, Row[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.not = (a?: unknown, _op?: unknown, d?: unknown) => { rec.filters.push(["not", String(a), d]); return chain(); };
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = () => chain();
      const filtered = () => rows.filter((r) => rec.filters.every(([m, col, v]) => {
        if (m === "eq") return String(r[col]) === String(v);
        if (m === "is") return v === null ? r[col] == null : r[col] != null;
        if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
        if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
        return true;
      }));
      const page = () => (limitN != null ? filtered().slice(0, limitN) : filtered());
      b.maybeSingle = () => Promise.resolve({ data: page()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: page()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return chain(); };
      // the dest_resolutions write-back: bank the row so a later read hits it
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert" || rec.op === "upsert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Row);
          return Promise.resolve({ data: matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: page(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

const ENV_KEYS = ["OPENROUTER_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
type BatchHandler = (askedIds: string[]) => unknown;
function stubModels(handlers: Record<string, unknown | BatchHandler>, raws: Record<string, unknown>) {
  const REAL_FETCH = globalThis.fetch;
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) process.env[k] = "test";
  const calls: { schema: string; user: string }[] = [];
  const okJson = (payload: unknown) => new Response(JSON.stringify({
    model: "test-model",
    choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200 });
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("openrouter")) {
      const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      const name = body.response_format?.json_schema?.name ?? "";
      const user = String(body.messages?.[1]?.content ?? "");
      calls.push({ schema: name, user });
      const handler = handlers[name];
      if (handler === undefined) return new Response("{}", { status: 200 });
      if (typeof handler === "function") {
        // the batch prompts carry [{id, ...}] — the handler answers per asked id
        let asked: string[] = [];
        try { asked = (JSON.parse(user) as { id?: string }[]).map((x) => String(x.id)); } catch { asked = []; }
        return okJson((handler as BatchHandler)(asked));
      }
      return okJson(handler);
    }
    const key = u.split("/").pop()!;
    return new Response(JSON.stringify(raws[key.replace(".json", "")] ?? {}), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => {
    globalThis.fetch = REAL_FETCH;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  } };
}

const fact = (over: Record<string, unknown> = {}) => ({
  fact_type: "open_tonnage",
  subject: "MV ALPHA", value: null, unit: null, currency: null, dwt: 63000,
  laycan_from: null, laycan_to: null, load_port: null, disch_port: null,
  indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
  comm_adcom_pct: null, comm_broker_pct: null, comm_total_pct: null,
  qty_max: null, gear_required: null, ports: [], confidence: 0.9, null_reason: null, ...over,
});

function msg(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, tenant_id: "t-1", channel: "email", thread_ref: "t-1", sender: "broker@grain.co",
    raw_ref: `r2://raw/x/${id}.json`, received_at: "2026-08-13T09:00:00Z", created_at: "2026-08-13T10:00:00Z",
    direction: "inbound", is_own_origin: false, processed_at: null, ...over,
  };
}

const rawMail = (body: string) => ({
  type: "mail_received", account_id: "acc-m",
  message: { id: "x", from_attendee: { identifier: "broker@grain.co" }, date: "2026-08-13T09:00:00Z", body_plain: body },
});

/** screen-triage answers every asked id as one actionable circular; the
 *  envelope batch answers every asked id with ITS fixture facts. */
function extractHarness(
  messages: Record<string, unknown>[],
  factsById: Record<string, unknown[]>,
  extraTables: Record<string, Row[]> = {},
  extraHandlers: Record<string, unknown | BatchHandler> = {},
) {
  const db = extractFakeDb({
    messages, extraction_runs: [], evidence: [], vessel_aliases: [], audit_log: [],
    contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
    contact_suppression: [],
    dest_resolutions: [], ports: [], port_aliases: [],
    ...extraTables,
  });
  const raws = Object.fromEntries(Object.keys(factsById).map((id) => [id, rawMail(`body of ${id}`)]));
  const stub = stubModels({
    screen_triage_batch: (asked: string[]) => ({ items: asked.map((id) => ({ id, injection_score: 0.05, labels: ["position_list", "cargo_circular"], confidence: 0.9 })) }),
    shipping_facts_batch: (asked: string[]) => ({ items: asked.map((id) => ({ id, facts: factsById[id] ?? [], contact_channels: [] })) }),
    ...extraHandlers,
  }, raws);
  return { db, stub };
}

test("X50.3: a landed fact's destination/open/position texts resolve AT INGEST via the deterministic waterfall — ZERO model calls", async () => {
  const { db, stub } = extractHarness(
    [msg("m-1")],
    {
      "m-1": [
        // the OPEN position text (open_tonnage's load_port): "gigib" is an artifact name — waterfall rung 1
        fact({ load_port: "gigib" }),
        // the DESTINATION text: "TO ORDER" is an X14.2b open marker — waterfall rung 3
        fact({ fact_type: "cargo_order", subject: "wheat", value: 30000, dwt: null, disch_port: "TO ORDER" }),
      ],
    },
    // NO dest_resolution_batch handler — if the model were called, the texts
    // would fail unresolved and the pins below would go red
  );
  try {
    const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
    assert.equal(stats.evidence_written, 2, "both facts landed");
    assert.equal(stats.dests_resolved, 2, "both envelope-marked place texts resolved at ingest");
    const destCalls = stub.calls.filter((c) => c.schema === "dest_resolution_batch");
    assert.equal(destCalls.length, 0, "the deterministic waterfall answered everything — the model was NEVER called at ingest");
  } finally {
    stub.restore();
  }
});

test("X50.3: a residue text rides the model batch exactly once — the second circular carrying it is FREE (the permanent cache)", async () => {
  const { db, stub } = extractHarness(
    [msg("m-2")],
    {
      // "NOWHERE PORT" survives the deterministic waterfall (artifact/range/
      // marker/gazetteer all refuse it) — the residue. m-3 is the SECOND
      // circular carrying the same destination text (a different cargo, so a
      // different evidence signature — the fact lands again).
      "m-2": [fact({ fact_type: "cargo_order", subject: "barley", value: 27000, dwt: null, disch_port: "NOWHERE PORT" })],
      "m-3": [fact({ fact_type: "cargo_order", subject: "oats", value: 25000, dwt: null, disch_port: "NOWHERE PORT" })],
    },
    // the gazetteer verifies the model's code (the trust zone)
    { ports: [{ unlocode: "RUNVO", name: "Novorossiysk", geo: "(37.77,44.72)" }] },
    {
      dest_resolution_batch: (asked: string[]) => ({
        items: asked.map((_t, i) => ({ id: `t${i}`, normalized_place: "RUNVO", call_purpose: "discharge_or_loading", reason: "the model's read" })),
      }),
    },
  );
  try {
    const run1 = await runExtractionBatch(25, { dbOverride: db.client as never });
    assert.equal(run1.evidence_written, 1);
    assert.equal(run1.dests_resolved, 1, "the residue resolved at ingest — via the model, gazetteer-verified");
    const destCalls1 = stub.calls.filter((c) => c.schema === "dest_resolution_batch");
    assert.equal(destCalls1.length, 1, "the residue rode the batched model call");
    assert.ok(destCalls1[0].user.includes("NOWHERE PORT"), "the residue text is what the model was asked about");
    assert.ok(db.tables.dest_resolutions.some((r) => r.normalized_text === "nowhere port" && r.code === "RUNVO"), "the answer banked in the permanent cache (bought once, ever)");

    // the second circular: the sender is now KNOWN (screen-triage skips), the
    // envelope extraction still runs — and the dest resolution is a CACHE HIT
    db.tables.messages.push(msg("m-3"));
    const run2 = await runExtractionBatch(25, { dbOverride: db.client as never });
    assert.equal(run2.evidence_written, 1, "the second circular's fact landed");
    assert.equal(run2.dests_resolved, 1, "the cache answered the repeat text");
    const destCallsTotal = stub.calls.filter((c) => c.schema === "dest_resolution_batch");
    assert.equal(destCallsTotal.length, 1, "the model batch fired ONCE across both ingests — the re-ask was free");
  } finally {
    stub.restore();
  }
});

/* ── 3 · never re-bought: the call-site guards ─────────────────────────── */

test("X50.3: a statics pass over a hull with a FRESH statics_checked_at spends nothing", async () => {
  const { db } = fakeSupabase({
    vessels: [{ imo: 101, name: "CHECKED-THIN", dwt: null, summer_draft_m: null, built_year: null, statics_checked_at: new Date().toISOString() }],
  });
  let vendorCalls = 0;
  const st = await ensureStatics(db as never, [101], { fetchOne: async () => { vendorCalls++; return null; } });
  assert.equal(vendorCalls, 0, "a fresh check IS the vendor's answer — vessel_info is not re-bought inside the 30-day recheck class");
  assert.equal(st.already_static, 1, "and the skip is counted");
});

test("X50.3: an ownership sync over a hull with a FRESH vessel_ownership row spends nothing; a stale or missing row is bought", async () => {
  const KEY = "DATALASTIC_API_KEY";
  const savedKey = process.env[KEY];
  process.env[KEY] = "test-key";
  const REAL_FETCH = globalThis.fetch;
  let vendorCalls = 0;
  globalThis.fetch = (async () => {
    vendorCalls++;
    return new Response(JSON.stringify({
      data: [{ imo: "9558050", vessel_name: "KIMBERLY C", commercial_manager: "Vertom Group", dwt_design: 11800, built_year: "2010", modified_at: "2026-01-01T00:00:00Z" }],
      meta: { success: true },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    // fresh row (bought 1 h ago) → skipped, counted
    const fresh = fakeSupabase({
      vessels: [{ imo: 9558050, name: "KIMBERLY C" }],
      vessel_ownership: [{ imo: 9558050, fetched_at: new Date(Date.now() - 3600_000).toISOString() }],
    });
    const s1 = await syncOwnership(fresh.db, [9558050]);
    assert.equal(s1.already_fresh, 1, "the fresh record IS the bought answer");
    assert.equal(s1.fetched, 0);
    assert.equal(vendorCalls, 0, "the vendor was never called for already-known ownership");

    // stale row (bought 31 days ago — past the 30-day ownership TTL) → re-bought
    const stale = fakeSupabase({
      vessels: [{ imo: 9558050, name: "KIMBERLY C" }],
      vessel_ownership: [{ imo: 9558050, fetched_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }],
    });
    const s2 = await syncOwnership(stale.db, [9558050]);
    assert.equal(s2.already_fresh, 0);
    assert.equal(s2.fetched, 1, "a stale record re-buys on the ownership TTL, never sooner");
    assert.equal(vendorCalls, 1);

    // no row at all → bought (the never-checked hull)
    const missing = fakeSupabase({ vessels: [{ imo: 9558050, name: "KIMBERLY C" }] });
    const s3 = await syncOwnership(missing.db, [9558050]);
    assert.equal(s3.fetched, 1);
    assert.equal(vendorCalls, 2);
  } finally {
    globalThis.fetch = REAL_FETCH;
    if (savedKey === undefined) delete process.env[KEY];
    else process.env[KEY] = savedKey;
  }
});
