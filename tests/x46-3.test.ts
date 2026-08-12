/**
 * X46.3 — LLM destination resolution for the behavioral step. The pins:
 *
 *   1. the waterfall order is fixed — artifact → range grammar → open-marker
 *      dictionary → gazetteer — and a text resolved upstream NEVER spends a
 *      model call (the fetch is stubbed and the calls are COUNTED);
 *   2. the permanent dest_resolutions cache answers the residue — a hit is
 *      free, the single-text read path consults the same row;
 *   3. a hallucinated LOCODE (not in ports) is REJECTED loudly — the purpose
 *      claim dies with the identity it rode in on — while a gazetteer-
 *      verified answer banks in the cache, one batched call for the set;
 *   4. the call purposes drive free_at: a bunkering-classified call is looked
 *      THROUGH (never a free_at at the bunker stop), a discharge verdict ends
 *      the voyage with "model-resolved" on the row, and "FOR ORDER"/"TO
 *      ORDER"/"ORDER" read as open markers — never unresolved_discharge_port.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveDestinations, cachedDestResolution,
  type DestResolution,
} from "../lib/pipeline/dest-resolve";
import { matchOpenMarker } from "../lib/discovery/open-markers";
import { WAYPOINT_PORTS } from "../lib/engine/matching/x40-config";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

/* ── a filtering db stub — the query surface resolvePlace/dest-resolve use ── */

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const ops: ((rs: Row[]) => Row[])[] = [];
      const apply = () => ops.reduce((rs, f) => f(rs), [...rows]);
      const b: Record<string, (...args: any[]) => unknown> = {};
      b.select = () => b;
      b.eq = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => r[c] === v)); return b; };
      b.in = (c: string, vs: unknown[]) => { ops.push((rs) => rs.filter((r) => vs.includes(r[c]))); return b; };
      b.ilike = (c: string, pat: string) => {
        const re = new RegExp("^" + pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", "i");
        ops.push((rs) => rs.filter((r) => re.test(String(r[c] ?? ""))));
        return b;
      };
      b.is = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => (r[c] ?? null) === v)); return b; };
      for (const m of ["not", "order", "range", "gte", "lte", "lt", "gt", "neq"]) b[m] = () => b;
      b.limit = (n: number) => { ops.push((rs) => rs.slice(0, n)); return b; };
      b.maybeSingle = () => Promise.resolve({ data: apply()[0] ?? null, error: null });
      b.upsert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return Promise.resolve({ data: null, error: null }); };
      b.insert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return Promise.resolve({ data: null, error: null }); };
      b.update = () => b;
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: apply(), error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

/* ── the model stub — fetch-level, calls counted (the x42-14 pattern) ── */

function stubModels(handlers: Record<string, unknown>) {
  const REAL_FETCH = globalThis.fetch;
  const savedKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test";
  const calls: { schema: string; user: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("openrouter")) {
      const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      const name = body.response_format?.json_schema?.name ?? "";
      calls.push({ schema: name, user: String(body.messages?.[1]?.content ?? "") });
      const handler = handlers[name];
      if (typeof handler === "function") return (handler as () => Response)();
      return new Response(JSON.stringify({
        model: "test-luna",
        choices: [{ message: { content: JSON.stringify(handler ?? { items: [] }) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = REAL_FETCH;
      if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = savedKey;
    },
  };
}

/* ── 1. the waterfall order — zero model calls for upstream answers ── */

test("X46.3: the waterfall answers artifact/range/marker/gazetteer texts with ZERO model calls", async () => {
  const db = fakeDb({
    port_aliases: [],
    ports: [{ unlocode: "TRIST", name: "Trieste", geo: "(13.75,45.63)", country: "IT" }],
    dest_resolutions: [],
  });
  const stub = stubModels({});
  try {
    const res = await resolveDestinations(db.client as never, ["gigib", "ECSA", "TO ORDER", "trist"]);
    assert.equal(stub.calls.length, 0, "no Luna call for texts the artifact/gazetteer answer");
    assert.equal(res.llmCalls, 0);
    assert.equal(res.byText.get("gigib")?.code, "GIGIB");
    assert.equal(res.byText.get("gigib")?.resolved_by, "artifact");
    assert.equal(res.byText.get("ECSA")?.resolved_by, "range");
    assert.ok(res.byText.get("ECSA")?.note.includes("membership claim"), "a range is named as a membership claim, not a port");
    assert.equal(res.byText.get("TO ORDER")?.purpose, "orders_open");
    assert.equal(res.byText.get("TO ORDER")?.resolved_by, "open_marker");
    assert.equal(res.byText.get("TO ORDER")?.code, null, "an open marker is NOT a port");
    // the live Novo/Bizerte run a966840e class: "trist" must resolve Trieste
    const trist = res.byText.get("trist");
    assert.equal(trist?.code, "TRIST", "'trist' resolves Trieste — the gazetteer's UN/LOCODE, not a transit-mark guess");
    assert.equal(trist?.resolved_by, "gazetteer");
    assert.ok(trist?.note.includes("Trieste"));
    assert.ok(!WAYPOINT_PORTS.has("trist"), "TRIST is out of WAYPOINT_PORTS — the 'TR IST' guess is dead (X46.3)");
  } finally {
    stub.restore();
  }
});

/* ── 2. the cache hit path ── */

test("X46.3: the permanent cache answers the residue — the repeat ask is FREE", async () => {
  const db = fakeDb({
    port_aliases: [],
    ports: [], // the gazetteer refuses everything: the cache is the only answer short of the model
    dest_resolutions: [{
      normalized_text: "novorosiysk", code: "RUNVO", lat: 44.72, lon: 37.77,
      purpose: "discharge_or_loading", reason: "misspelled Novorossiysk", resolved_by: "model", model_id: "luna-x",
    }],
  });
  const stub = stubModels({});
  try {
    const res = await resolveDestinations(db.client as never, ["NOVOROSIYSK"]);
    assert.equal(stub.calls.length, 0, "a cache hit never re-buys the model");
    const r = res.byText.get("NOVOROSIYSK");
    assert.equal(r?.code, "RUNVO");
    assert.equal(r?.resolved_by, "model_cache");
    assert.equal(r?.purpose, "discharge_or_loading");
    assert.equal(res.cacheHits, 1);
    assert.equal(db.tables.dest_resolutions.length, 1, "nothing re-written on a hit — bought once, ever");
    // the single-text read path (the behavioral lane's consult) hits the same row
    const one = await cachedDestResolution(db.client as never, "  Novorosiysk  ");
    assert.equal(one?.code, "RUNVO", "the normalized key is case/whitespace-insensitive");
    assert.equal(one?.resolved_by, "model_cache");
  } finally {
    stub.restore();
  }
});

/* ── 3. hallucinated-code rejection + the verified bank, ONE batched call ── */

test("X46.3: a hallucinated LOCODE is REJECTED loudly; the verified answer banks; ONE batched call for the set", async () => {
  const db = fakeDb({
    port_aliases: [],
    ports: [{ unlocode: "RUNVO", name: "Novorossiysk", geo: "(37.77,44.72)", country: "RU" }],
    dest_resolutions: [],
  });
  const stub = stubModels({
    dest_resolution_batch: {
      items: [
        { id: "t0", normalized_place: "RUNVO", call_purpose: "discharge_or_loading", reason: "misspelled Novorossiysk — cargo port" },
        { id: "t1", normalized_place: "XXZZZ", call_purpose: "discharge_or_loading", reason: "confident guess" },
      ],
    },
  });
  try {
    const res = await resolveDestinations(db.client as never, ["NOVOROSIYSK", "NOWHERE PORT"]);
    assert.equal(stub.calls.length, 1, "ONE batched, schema-forced call over the distinct-text set");
    assert.equal(stub.calls[0].schema, "dest_resolution_batch");
    assert.ok(stub.calls[0].user.includes("NOVOROSIYSK") && stub.calls[0].user.includes("NOWHERE PORT"), "both residue texts ride the one prompt");
    const good = res.byText.get("NOVOROSIYSK");
    assert.equal(good?.code, "RUNVO");
    assert.equal(good?.resolved_by, "model");
    assert.equal(good?.lat, 44.72, "the coords ride from the VERIFIED gazetteer row, never from the model");
    assert.equal(good?.purpose, "discharge_or_loading");
    const bad = res.byText.get("NOWHERE PORT");
    assert.equal(bad?.code, null, "a code the ports table never heard of never becomes an identity");
    assert.equal(bad?.purpose, "unknown", "the purpose claim dies with the identity it rode in on");
    assert.ok(bad?.note.includes("XXZZZ") && bad?.note.includes("rejected loudly"), "the rejection is LOUD and names the invented code");
    // the cache write: the verified answer AND the rejection verdict — both bought once
    const written = db.tables.dest_resolutions;
    const runvo = written.find((r) => r.normalized_text === "novorosiysk");
    assert.equal(runvo?.code, "RUNVO");
    assert.equal(runvo?.resolved_by, "model");
    assert.equal(runvo?.model_id, "test-luna", "the SERVED model id is stamped, never the requested one");
    const rej = written.find((r) => r.normalized_text === "nowhere port");
    assert.equal(rej?.code, null);
    assert.equal(rej?.purpose, "unknown");
    assert.ok(String(rej?.reason).includes("XXZZZ"), "the rejection verdict is banked — the same hallucination is never re-bought");
  } finally {
    stub.restore();
  }
});

/* ── 4. the purpose classes drive free_at — the behavioral step ── */

const NOW = "2026-08-03T00:00:00.000Z";

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: new Date(NOW),
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      return ["TRISK", "GIGIB", "BRIGI", "BRSSZ", "NLRTM"].includes(k) ? k : null;
    },
    classHire: () => ({ hire_usd_day: 17200, basis: "test hire (assumed)" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 17000, basis: "test index (assumed)" }),
    warRisk: () => ({ usd: 0, basis: "test: no war risk" }),
    portCosts: () => ({ usd: 50000, basis: "test ports" }),
    riskZone: () => ({ level: 3, note: "test: disch is a rated risk zone" }),
    ...over,
  };
}

const CLINKER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-08-05", laycan_to: "2026-08-16",
  freight_idea_usd_mt: 22,
};

const GIB_BUNKERS: DestResolution = {
  code: "GIGIB", lat: 36.12, lon: -5.35, purpose: "bunkering",
  reason: "Gibraltar bunker call", resolved_by: "model_cache", note: "cached",
};

test("X46.3: a bunkering-classified call is LOOKED THROUGH — a laden hull never gets a free_at at the bunker stop", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000101, name: "BUNKER-LADEN", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: 33.9, lon: -7.6, status: "underway", draught_m: 12.2, destination_text: "GIB BUNKERS" } },
  ];
  const env = testEnv({ destClassificationFor: async (t) => (t === "gib bunkers" ? GIB_BUNKERS : null) });
  const r = await runTonnageLane(CLINKER, fleet, env);
  assert.equal(r.candidates.length + r.unpriced.length, 0, "no free_at at Gibraltar — treating the bunker call as discharge is the forbidden default");
  assert.equal(r.unresolved.length, 1);
  assert.ok(r.unresolved[0].reason.includes("bunker"), "the quarantine names the bunkering class");
  assert.ok(r.unresolved[0].reason.includes("looked THROUGH"), "the leg continues — free_at comes from the leg after, which the lane cannot see");
  assert.ok(r.unresolved[0].reason.includes("model-resolved"), "the model provenance rides the row");
});

test("X46.3: a bunkering-classified call is LOOKED THROUGH — a ballast hull opens AT the call, never 'discharge elsewhere'", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000102, name: "BUNKER-BALLAST", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: 33.9, lon: -7.6, status: "underway", draught_m: 7.6, destination_text: "GIB BUNKERS" } },
  ];
  const order: LaneOrder = { ...CLINKER, load_port: "UAIZM", disch_port: "TRISK", laycan_from: "2026-08-20", laycan_to: "2026-08-30" };
  const env = testEnv({
    basinFor: (c) => (c === "UAIZM" ? "bsea" : c === "TRISK" ? "med" : null),
    destClassificationFor: async (t) => (t === "gib bunkers" ? GIB_BUNKERS : null),
  });
  const r = await runTonnageLane(order, fleet, env);
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "BUNKER-BALLAST");
  assert.ok(c, "kept — a look-through never drops her as 'discharge unresolved'");
  assert.equal(c.open_port, "GIGIB", "the open position is taken AT the call — the classified, gazetteer-verified code");
  assert.equal(c.readiness, "open", "never discharge_elsewhere_then_ballast — a bunker stop is not a voyage end");
  assert.ok(c.flags.some((f) => f.includes("looked THROUGH") && f.includes("model-resolved")), "the model-resolved look-through rides the flags");
});

test("X46.3: a discharge_or_loading verdict ENDS the voyage — free_at = ETA + discharge time, model-resolved on the row", async () => {
  const egDam: DestResolution = {
    code: "EGDAM", lat: 31.42, lon: 31.81, purpose: "discharge_or_loading",
    reason: "'EG DAM' shorthand — Damietta", resolved_by: "model_cache", note: "cached",
  };
  const fleet: LaneFleetRow[] = [
    { imo: 9000103, name: "EGYPT-BOUND", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: 34.5, lon: 33.0, status: "underway", draught_m: 12.4, destination_text: "EG DAM", eta_utc: "2026-08-04T00:00:00.000Z" } },
  ];
  const order: LaneOrder = { ...CLINKER, load_port: "TRISK", disch_port: "NLRTM", laycan_from: "2026-08-05", laycan_to: "2026-08-30" };
  const env = testEnv({ destClassificationFor: async (t) => (t === "eg dam" ? egDam : null) });
  const r = await runTonnageLane(order, fleet, env);
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "EGYPT-BOUND");
  assert.ok(c, "timed through the discharge — never the unresolved pile");
  assert.equal(c.open_port, "EGDAM");
  assert.equal(c.readiness, "discharge_elsewhere_then_ballast", "the discharge read — the voyage ENDS at Damietta");
  assert.ok(c.free_at != null, "a computed free date");
  assert.ok(c.free_at!.startsWith("2026-08-0"), "free_at = ETA (8/4) + the discharge allowance + the short ballast — days, not the weeks a look-through would imply");
  assert.ok(c.flags.some((f) => f.includes("model-resolved") && f.includes("EGDAM")), "the 'model-resolved' provenance rides the row wherever it decides a free_at");
});

test("X46.3: 'FOR ORDER'/'TO ORDER'/'ORDER' read as OPEN MARKERS — never unresolved_discharge_port", async () => {
  // the dictionary itself: the whole-text bare ORDER joins X14.2b (run a966840e)
  assert.equal(matchOpenMarker("ORDER"), "ORDER");
  assert.equal(matchOpenMarker("TO ORDER"), "TO ORDER");
  assert.equal(matchOpenMarker("FOR ORDER"), "FOR ORDERS");
  assert.equal(matchOpenMarker("REORDERING"), null, "the phrase-anchor rule stands — a substring never misfires on port names");
  // laden + an open marker: the discharge is undeclared, the open signal is the finding
  const fleet: LaneFleetRow[] = [
    { imo: 9000104, name: "LADEN-OPEN", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: 33.9, lon: -7.6, status: "underway", draught_m: 12.2, destination_text: "TO ORDER" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  assert.equal(r.candidates.length + r.unpriced.length, 0, "laden with her discharge undeclared — no free_at is invented at a port that was not named");
  assert.equal(r.unresolved[0]?.cause, "orders_open", "the open-marker read — NOT unresolved_discharge_port");
  assert.ok(r.unresolved[0].reason.includes("OPEN marker"), "the marker is named");
  assert.ok(!r.unresolved[0].reason.startsWith("unresolved_discharge_port:"), "the run a966840e defect class is dead — the reason does not read as an unresolved port");
});

test("X46.3: moored with an open marker and no draught reads as IDLE-AT-REST (open now, inferred) — never 'discharging now'", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000105, name: "WAITING-OPEN", dwt: 63500, built_year: 2012, confidence: 0.8,
      position: { lat: -24.0, lon: -46.3, status: "moored", draught_m: null, destination_text: "FOR ORDER" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "WAITING-OPEN");
  assert.ok(c, "kept — the open-now inference, not the unresolved pile and not an invented discharge");
  assert.equal(c.readiness, "open", "an open marker is not a discharge in progress");
  assert.equal(c.free_at_inferred, true, "the date is an INFERENCE, flagged end to end (X44.4)");
  assert.ok(c.flags.some((f) => f.includes("OPEN marker")), "the marker read is named on the row");
});

/* ── 5. the wiring pins ── */

test("X46.3: the triggers are wired — the enrich-phase pass, the read-only lane consult, the pool fallback, the migration", () => {
  const laneRunSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
  const poolSrc = readFileSync(new URL("../lib/engine/matching/pool.ts", import.meta.url), "utf8");
  const laneSrc = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
  const mig = readFileSync(new URL("../supabase/migrations/0111_dest_resolutions.sql", import.meta.url), "utf8");
  assert.ok(laneRunSrc.includes("resolveDestinations"), "the batched classification pass exists");
  assert.ok(/X46\.3 DEST-RESOLUTION \(enrich phase ONLY/.test(laneRunSrc), "the batch fires from the ENRICH phase — price never calls a model (X44.13b)");
  assert.ok(laneRunSrc.includes("destClassificationFor") && laneRunSrc.includes("cachedDestResolution"), "the lane and the dest-capture consult the cache read-only");
  assert.ok(poolSrc.includes("resolveDestinations"), "the pool's market-row deep-resolve fallback runs the full waterfall");
  assert.ok(laneSrc.includes("destClassificationFor"), "the behavioral step carries the hook");
  assert.ok(mig.includes("create policy read_all on dest_resolutions"), "authenticated reads the bought answers");
  assert.ok(mig.includes("revoke insert, update, delete on dest_resolutions from anon, authenticated"), "only the service role writes (the rls-lint ratchet)");
});
