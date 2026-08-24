/**
 * X55.2 — identity resolution goes DEMAND-DRIVEN (Artem, 2026-08-23; amends
 * X52.2). The eager side loses:
 *
 *   1. the `vessel-find` hourly cron is DEAD — the ladder survives as the
 *      on-demand instrument (a circle entry fires it, or the desk/loop asks);
 *   2. unresolved circle members ride boards name-only with the X42.11
 *      pending-identity marker; the next circle hit re-runs them; a same-window
 *      re-ask answers from the CACHE (the 7d/30d backoff is a dedup now);
 *   3. the X52.2 pool-wide backfill is cancelled in scope — the
 *      tonnage-identity worker's DEFAULT cohort is circle members on demand,
 *      {scope:"pool"} the explicit wide instrument — and the X42.22 identity
 *      metric re-targets BOARD members ≥90% (the pool-wide number survives as
 *      a labeled context line);
 *   4. the sweep-found BUG: the retroactive write-back keyed facets by the
 *      UN-normalized `name:${alias}` while the facet builder and vessel-find
 *      key by `name:${normalizeName(...)}` (X39.6) — the divergence that sat
 *      evidence.imo at 98% null despite the write-back shipping.
 *
 * Test kinds, per the repo's conventions: the on-demand ladder is EXECUTED
 * against a stateful filter-honest stub (below — the key-shape regression is
 * invisible to tests/ fakeSupabase, whose writes neither mutate rows nor
 * record filters); the cron/registry/wiring facts are pinned at the source
 * (the ops-incidents / ops-pipeline suites bind the registries for real).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveVesselIdentityOnDemand, FIND_BACKOFF_DAYS } from "../lib/pipeline/vessel-find";
import { applyTonnageIdentity, type IdentityVerdict } from "../lib/pipeline/tonnage-identity";
import { MERGE_CONFIDENCE } from "../lib/pipeline/resolve";
import { normalizeName } from "../lib/pipeline/normalize-name";
import { detectPoolIdentity } from "../lib/ops/detect";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

const REAL_FETCH = globalThis.fetch;
const ENV_KEYS = ["OPENROUTER_API_KEY", "DATALASTIC_API_KEY", "PERPLEXITY_API_KEY"] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.OPENROUTER_API_KEY = "test";
  process.env.DATALASTIC_API_KEY = "test";
  process.env.PERPLEXITY_API_KEY = "test";
});
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/* the x35 envelope: chatJson reads response_format.json_schema.name */
const envelope = (content: unknown) => JSON.stringify({
  model: "deepseek/deepseek-v4-flash",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

function stubModels(handlers: Record<string, unknown>) {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } } }) : {};
    const name = body.response_format?.json_schema?.name ?? "";
    if (name in handlers) return new Response(envelope(handlers[name]), { status: 200 });
    return new Response(envelope({ imo: null, reason: "unstubbed schema — declining" }), { status: 200 });
  }) as typeof fetch;
}

/* ─────────────── the stateful, filter-honest stub ───────────────
 *
 * Why not tests/fake-supabase: that harness deliberately neither mutates rows
 * on a write nor records a query's filters — and the X55.2 key-shape defect
 * lives EXACTLY there (an update whose subject_key filter silently matched
 * nothing). This stub honors the filter verbs the two identity modules issue,
 * mutates matched rows on update, appends on insert, and records every op
 * WITH its filters, so the key a write carried is assertable.
 */
type Row = Record<string, unknown>;
interface StubOp { table: string; op: string; row: unknown; filters: [string, string, unknown][] }

function filterDb(tables: Record<string, Row[]>) {
  const ops: StubOp[] = [];
  const builder = (table: string) => {
    const rows: Row[] = (tables[table] ??= []);
    const filters: [string, string, unknown][] = [];
    let pending: { op: "insert" | "update" | "upsert"; row: Row } | null = null;
    let pickOne: false | "single" | "maybeSingle" = false;
    let limitN: number | null = null;
    const match = (r: Row): boolean =>
      filters.every(([m, c, v]) => {
        if (!(c in r)) return true; // lenient per row — fixtures model the columns that matter
        if (m === "eq") return r[c] === v;
        if (m === "is") return v === null ? r[c] == null : r[c] === v;
        if (m === "in") return Array.isArray(v) && (v as unknown[]).includes(r[c]);
        if (m === "lt") return typeof r[c] === "number" && typeof v === "number" && r[c] < v;
        if (m === "ilike" || m === "like") {
          const re = new RegExp("^" + String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", m === "ilike" ? "i" : "");
          return typeof r[c] === "string" && re.test(r[c] as string);
        }
        return true; // contains/order-adjacent verbs are row-lenient here
      });
    const proxy: unknown = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop === "symbol") return undefined;
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => {
            if (pending?.op === "update") {
              const hit = rows.filter(match);
              for (const r of hit) Object.assign(r, pending.row);
              resolve({ data: hit.map((r) => ({ ...r })), error: null });
              return;
            }
            if (pending) { // insert/upsert echo what they were handed (and it landed)
              const row = { id: `${table}_${rows.length + 1}`, created_at: "2026-08-24T00:00:00.000Z", ...pending.row };
              rows.push(row);
              resolve({ data: [row], error: null });
              return;
            }
            let out = rows.filter(match);
            if (limitN != null) out = out.slice(0, limitN);
            if (pickOne) out = out.slice(0, 1);
            resolve({ data: pickOne ? (out[0] ?? null) : out, error: null });
          };
        }
        return (...args: unknown[]) => {
          if (prop === "update" || prop === "insert" || prop === "upsert") {
            pending = { op: prop, row: args[0] as Row };
            ops.push({ table, op: prop, row: args[0], filters }); // filters array is LIVE — later .eq/.is land in it
          } else if (prop === "eq" || prop === "is" || prop === "lt" || prop === "in" || prop === "ilike" || prop === "like") {
            filters.push([prop, args[0] as string, args[1]]);
          } else if (prop === "limit") {
            limitN = typeof args[0] === "number" ? args[0] : null;
          } else if (prop === "single" || prop === "maybeSingle") {
            pickOne = prop;
          }
          return proxy;
        };
      },
    });
    return proxy;
  };
  return { db: { from: (t: string) => builder(t) } as unknown as SupabaseClient, ops, tables };
}

/* ───────────────── 1. the cron removal + the registries ───────────────── */

test("X55.2: the vessel-find hourly cron is GONE — vercel.json, the WORKERS registry, and the ops declarations agree", () => {
  const crons = (JSON.parse(read("../vercel.json")) as { crons: { path: string; schedule: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("vessel-find")), "the :51 hourly cron is dead — identity is demand-driven now");

  // the WORKERS registry is vercel.json's cron list EXACTLY (ops-incidents
  // binds it) — a dead cron must not be watched as if scheduled
  const anomaliesSrc = read("../app/api/ops/anomalies/route.ts");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:\s*"([^"]+)",\s*intervalMinutes:\s*(\d+),\s*queue:\s*(null|"[a-z_]+")\s*\}/g)].map((m) => m[1]);
  assert.ok(registered.length > 0, "the registry parse itself must not go vacuous");
  assert.ok(!registered.includes("vessel-find"), "not in WORKERS — nothing schedules it, nothing watches it as a cron");

  // …and the cron-shaped GET it keeps is DECLARED unscheduled (the pipeline
  // tab's own doctrine: a worker that cannot run on a clock is named, never
  // omitted), while the queue depth stays countable — the queue drains on
  // demand, it did not stop existing
  const pipelineSrc = read("../app/api/ops/pipeline/route.ts");
  const unscheduled = /const UNSCHEDULED_WORKERS[\s\S]*?\n\];/.exec(pipelineSrc)?.[0] ?? "";
  assert.ok(unscheduled.includes('worker: "vessel-find"'), "the on-demand instrument is declared, not orphaned");
  assert.ok(unscheduled.includes("X55.2"), "the declaration names the decision");
  assert.ok(/"vessel-find":\s*\{\s*kind: "claim"/.test(pipelineSrc), "the pending-alias queue depth survives on the pipeline tab");
});

test("X55.2: the route stays as the on-demand instrument — POST {names} + the batch drain, the cron-shaped GET declared-unscheduled", () => {
  const routeSrc = read("../app/api/workers/vessel-find/route.ts");
  assert.match(routeSrc, /export async function POST/, "the on-demand door");
  assert.match(routeSrc, /x-ingest-secret/, "secret-gated, as every worker here");
  assert.match(routeSrc, /resolveVesselIdentityOnDemand/, "the per-name instrument runs in the route");
  assert.match(routeSrc, /Array\.isArray\(body\?\.names\)/, "POST {names} — the circle-entry fire's shape");
  assert.match(routeSrc, /ON_DEMAND_NAME_CAP/, "the names batch is capped");
  assert.match(routeSrc, /mode: "on-demand"/, "the response names the mode");
  assert.match(routeSrc, /export async function GET/, "the cron-shaped handler survives as the declared manual fire…");
  assert.match(routeSrc, /CRON_SECRET/, "…still gated, never public");

  // the desk/loop ask survives untouched: lane_trigger maps the lane to THIS route
  const dispatchSrc = read("../lib/mcp/dispatch.ts");
  assert.ok(dispatchSrc.includes('"vessel-find": "/api/workers/vessel-find"'), "the desk ask (b): lane_trigger fires the same instrument");
});

/* ─────────────── 2. the on-demand ladder + the cache dedup ─────────────── */

const VENDOR_HIT = { imo: 9500002, name: "MYSTERY", deadweight: 33100, year_built: 2011, country_iso: "PA", type: "Cargo", type_specific: "General Cargo" };

function vendorStub(counter: { calls: number }, rows: unknown[] = [VENDOR_HIT]) {
  return (async (url: unknown) => {
    const u = String(url instanceof Request ? url.url : url);
    if (!u.includes("datalastic.com")) throw new Error(`unexpected non-vendor call: ${u.slice(0, 80)}`);
    counter.calls++;
    return new Response(JSON.stringify({ data: rows }), { status: 200 });
  }) as typeof fetch;
}

test("X55.2 on-demand: a circle-entry hull needing IMO fires the instrument — the full ladder runs, once", async () => {
  stubModels({ vessel_merge_gate: { confirm: true, reason: "name, size and trade cohere" } });
  const counter = { calls: 0 };
  const db = filterDb({
    // the extraction contract (X42.11a) already parked her as a pending alias —
    // the circle hit is what fires the ladder now
    vessel_aliases: [{ id: "va-1", alias: "mystery", imo: null, confidence: 0.5, find_attempted_at: null, find_attempts: 0, stated_dwt: 33000 }],
    evidence: [{ id: "e1", payload: { subject: "MYSTERY", dwt: 33000 } }],
    vessels: [],
    evidence_facets: [{ id: "f1", fact_type: "open_tonnage", subject_key: "name:mystery", imo: null }],
  });
  const res = await resolveVesselIdentityOnDemand(db.db, "MYSTERY", { fetchImpl: vendorStub(counter) });
  assert.equal(res.state, "resolved");
  assert.equal(res.imo, 9500002);
  assert.equal(res.cache_hit, false, "a first ask RUNS the ladder");
  assert.equal(counter.calls, 1, "one exact vendor call — the band made it a 1-credit search");
  assert.ok(res.model_calls >= 1, "the X35.5 gate judged the merge");
  // and the landing: the alias carries the link, the facet's typed column filled
  assert.equal(db.tables.vessel_aliases[0].imo, 9500002, "the alias plane holds the link");
  assert.equal(db.tables.evidence_facets[0].imo, 9500002, "the facet write-back landed at resolution (X42.22)");
});

test("X55.2 on-demand: a second ask inside the backoff window answers from the CACHE — zero duplicate vendor calls", async () => {
  stubModels({});
  const counter = { calls: 0 };
  const db = filterDb({
    vessel_aliases: [{ id: "va-1", alias: "mystery", imo: null, confidence: 0.5, find_attempted_at: new Date(Date.now() - 3_600_000).toISOString(), find_attempts: 1, stated_dwt: 33000 }],
    evidence: [],
    vessels: [],
    evidence_facets: [],
  });
  const res = await resolveVesselIdentityOnDemand(db.db, "MYSTERY", { fetchImpl: vendorStub(counter) });
  assert.equal(res.state, "cached", "the 7d/30d backoff is the dedup, not a metronome");
  assert.equal(res.cache_hit, true);
  assert.equal(counter.calls, 0, "a same-window re-ask never re-buys the vendor");
  assert.match(res.note, /dedup window/, "the answer says why nothing ran");
  assert.deepEqual([...FIND_BACKOFF_DAYS], [7, 30], "the window is the X35.0 ladder, unchanged in value");
});

test("X55.2 on-demand: an answered ladder STAMPS the attempt — the immediate re-ask dedups on it", async () => {
  // the vendor knows nothing and the rewriter has no better spelling: the
  // ladder runs, declines, and the stamp is what the NEXT circle hit reads
  stubModels({ vessel_query_rewrite: { note: "no better spelling" } });
  const counter = { calls: 0 };
  const fetchImpl = vendorStub(counter, []);
  const db = filterDb({
    vessel_aliases: [{ id: "va-1", alias: "ghost of kythira", imo: null, confidence: 0.5, find_attempted_at: null, find_attempts: 0, stated_dwt: 33000 }],
    evidence: [{ id: "e1", payload: { subject: "GHOST OF KYTHIRA", dwt: 33000 } }],
    vessels: [],
    evidence_facets: [],
  });
  const first = await resolveVesselIdentityOnDemand(db.db, "GHOST OF KYTHIRA", {
    fetchImpl,
    search: async () => [], // the web has nothing — rungs 3+4 never spend a model call
  });
  assert.equal(first.state, "queued", "ran, unanswered — the queue entry is the honest answer");
  assert.ok(counter.calls > 0, "the ladder really climbed");
  assert.notEqual(db.tables.vessel_aliases[0].find_attempted_at, null, "the attempt stamp landed — that stamp IS the cache");

  const before = counter.calls;
  const second = await resolveVesselIdentityOnDemand(db.db, "GHOST OF KYTHIRA", { fetchImpl });
  assert.equal(second.state, "cached", "the next circle hit re-asks; the window answers");
  assert.equal(counter.calls, before, "zero duplicate vendor calls on the re-ask");
});

test("X55.2 on-demand: the plane answers an already-linked name, and junk is refused — both at zero spend", async () => {
  const counter = { calls: 0 };
  const db = filterDb({
    vessel_aliases: [{ id: "va-1", alias: "elias", imo: 9500001, confidence: 0.95, find_attempted_at: null, find_attempts: 0, stated_dwt: 35000 }],
  });
  const held = await resolveVesselIdentityOnDemand(db.db, "ELIAS", { fetchImpl: vendorStub(counter) });
  assert.equal(held.state, "identified");
  assert.equal(held.imo, 9500001);
  assert.equal(held.cache_hit, true, "no ladder run — the identity plane answers");
  assert.equal(counter.calls, 0);

  const junk = await resolveVesselIdentityOnDemand(db.db, "harmless bulk cargo", { fetchImpl: vendorStub(counter) });
  assert.equal(junk.state, "refused", "the X42.32(a) name-shape gate stands in front of the instrument");
  assert.equal(counter.calls, 0, "junk never spends");
});

test("X55.2 marker: name-only circle members ride the board name-only (X42.11c), and the circle hit is the fire point (a)", () => {
  const poolSrc = read("../lib/engine/matching/pool.ts");
  assert.ok(poolSrc.includes('"pending_alias"'), "the pending-identity marker still rides the candidate…");
  assert.ok(poolSrc.includes("c.resolution"), "…as an explicit resolution state, never a bare 'unknown'");

  const laneSrc = read("../lib/engine/matching/lane-run.ts");
  assert.ok(laneSrc.includes("X55.2 — demand-driven identity, fire point (a)"), "the lane names the trigger");
  assert.ok(laneSrc.includes('origin}/api/workers/vessel-find'), "the fire lands on the instrument's route");
  assert.ok(laneSrc.includes("body: JSON.stringify({ names: identityAskNames })"), "the fire carries the name-only board members");
  assert.ok(laneSrc.includes("LANE_IDENTITY_ASK_CAP"), "capped per run — the pool's score order takes the most relevant names first");
  assert.ok(laneSrc.includes("c.imo == null"), "the ask is exactly the hulls that need the IMO for the fresh fix + statics");
});

/* ───────────────── 3. the worker scope (amends X52.2) ───────────────── */

test("X55.2 scope: the tonnage-identity worker's DEFAULT cohort is circle members; {scope:'pool'} runs wide; both ride the response", () => {
  const routeSrc = read("../app/api/workers/tonnage-identity/route.ts");
  assert.match(routeSrc, /scope: z\.enum\(\["circle", "pool"\]\)\.optional\(\)/, "the scope is a body param");
  assert.match(routeSrc, /parsed\.data\.scope \?\? "circle"/, "the default narrowed — the 19.6k pool-wide pass is explicit-only");
  assert.match(routeSrc, /scope:\$\{stats\.scope\}/, "the response's note names the scope that ran");

  const laneSrc = read("../lib/pipeline/tonnage-identity.ts");
  assert.ok(laneSrc.includes('opts.scope ?? "circle"'), "the backfill's default is the circle cohort");
  assert.ok(laneSrc.includes("loadCircleNames"), "the circle cohort reads the board plane");
  assert.ok(laneSrc.includes('if (circleNames && !circleNames.has(alias)) continue'), "a hull no live board can surface is nobody's resolution job today");
  assert.ok(laneSrc.includes("circle_names"), "the stats name the narrowing");
  // the behavior pins (circle excludes, pool includes, both drained-honest)
  // live in tests/x52-2.test.ts, updated to the new scope.
});

/* ───────────────── 4. the key-shape bug — one normalizer, both directions ───────────────── */

test("X55.2 key-shape: the write-back and the facet builder AGREE on the key — the regression the 98%-null divergence needed", async () => {
  const db = filterDb({
    vessel_aliases: [],
    evidence: [],
    // the facet AS THE BUILDER WROTE IT — subjectKey() keys name:${normalizeName(subject)}
    evidence_facets: [{ id: "f1", fact_type: "open_tonnage", subject_key: "name:m v mystery", imo: null }],
  });
  const verdict: IdentityVerdict = {
    imo: 9500002, confidence: MERGE_CONFIDENCE, source: "circular-context-verified",
    reason: "verified: coheres", modelCalls: 1, verifiedBy: "m-1", chosen: null,
  };
  // the caller hands the name AS WRITTEN — the door must normalize it
  const out = await applyTonnageIdentity(db.db, { alias: "M.V. Mystery!", evidenceIds: [], verdict, dryRun: false });
  assert.deepEqual(out.errors, []);
  assert.equal(out.facets_stamped, 1, "the write-back MATCHED the builder's facet — the pre-fix key (`name:M.V. Mystery!`) matched nothing and evidence.imo sat null");

  const facetWrite = db.ops.find((o) => o.table === "evidence_facets" && o.op === "update");
  assert.ok(facetWrite, "the facet write-back fired");
  const keyFilter = facetWrite!.filters.find(([m, c]) => m === "eq" && c === "subject_key");
  assert.ok(keyFilter, "the write keys by subject_key");
  assert.equal(keyFilter![2], "name:m v mystery");
  assert.equal(keyFilter![2], `name:${normalizeName("M.V. Mystery!")}`, "ONE normalizer (X39.6), computed the builder's way");
  assert.notEqual(`name:${"M.V. Mystery!"}`, keyFilter![2], "the raw key is the bug, pinned dead");

  const aliasInsert = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "insert");
  assert.equal((aliasInsert!.row as Row).alias, "m v mystery", "the alias plane also keys normalized at the door — one convention, no second shape");
});

test("X55.2 key-shape: all three name-key writers carry the SAME formula at the write site", () => {
  const identitySrc = read("../lib/pipeline/tonnage-identity.ts");
  assert.ok(identitySrc.includes("name:${normalizeName(alias)}"), "the write-back normalizes at the site (the fix)");
  assert.ok(identitySrc.includes("const alias = normalizeName(args.alias)"), "…and at the door, so the alias plane cannot diverge either");
  const findSrc = read("../lib/pipeline/vessel-find.ts");
  assert.ok(findSrc.includes("name:${normalizeName(alias)}"), "vessel-find's stamp — the pre-existing correct side");
  const resolveSrc = read("../lib/pipeline/resolve.ts");
  assert.ok(resolveSrc.includes("name:${normalizeName(subject)}"), "the facet builder — the convention's origin");
});

/* ───────────────── 5. the metric re-target (board members ≥90%) ───────────────── */

test("X55.2 metric: pool_identity reads BOARD members — the detector's title, note and facts follow the scope", () => {
  const now = new Date("2026-08-24T12:00:00.000Z");
  const events = detectPoolIdentity([{ tenant_id: "t-1", total: 100, with_identity: 55, scope: "board" }], now);
  assert.equal(events.length, 1, "below the 90% bar fires, board scope included");
  assert.match(events[0].title, /^Board tonnage is 55% identified/, "the title names the board, not the pool");
  assert.match(events[0].note, /board plane \(open_tonnage_current/, "the note states the denominator honestly");
  assert.match(events[0].note, /demand-driven cure \(X55\.2/, "the cure is the circle-entry fire + the write-back, not the cancelled pool sweep");
  assert.equal(events[0].facts?.scope, "board");
  assert.equal(events[0].facts?.total_30d, 100, "the facts key is stable across the re-target (existing pins hold)");
  assert.deepEqual(events[0].sourceRefs, { view: "open_tonnage_current" }, "the source is the board read plane");

  // the legacy shape is untouched — a caller without the scope gets the
  // pre-X55.2 wording (tests/x42-21-22 pins it)
  const legacy = detectPoolIdentity([{ tenant_id: "t-1", total: 100, with_identity: 55 }], now);
  assert.match(legacy[0].title, /^Own tonnage pool is 55% identified/);
  assert.equal(legacy[0].facts?.scope, undefined);
});

test("X55.2 metric: the route's query is re-scoped to the board plane; the pool-wide number is a labeled context line", () => {
  const src = read("../app/api/ops/anomalies/route.ts");
  // anchored FORWARD to the next section header — a bare "live_extract_lag"
  // appears earlier (the detector registry), which would slice to nothing
  const start = src.indexOf("pool_identity (X42.22, re-scoped by X55.2)");
  const block = src.slice(start, src.indexOf("── live_extract_lag", start));
  assert.ok(block.length > 200, "the re-scoped block is actually being read");
  assert.ok(block.includes('from("open_tonnage_current")'), "the target reads the rows a live order's board can serve");
  assert.ok(block.includes('r.imo != null && r.dwt != null'), "identity = imo + a resolvable dwt, the typed columns the matcher reads (the view's join)");
  assert.ok(block.includes('detectPoolIdentity([...perTenant.values()].map((r) => ({ ...r, scope: "board" }))'), "the detector hears the scope");
  assert.ok(block.includes("pool-wide context"), "the old pool-wide number survives as a clearly-labeled second line…");
  assert.ok(block.includes('from("evidence_facets")'), "…still computed from the facet plane the write-back stamps");
  assert.ok(block.includes("never the target"), "and is never the target");
});
