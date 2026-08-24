/**
 * X52.2 (the X47.D.30 chip) — the circular→IMO resolver for open_tonnage
 * evidence, its one-off retroactive backfill worker, and the read-path wiring
 * into the resolve lane. The measured defect (2026-08-23 audit): evidence.imo
 * null on 19,591 of 19,971 open_tonnage rows (98%), starving X42.22's pool
 * identity-completeness (the /ops pool_identity metric reads
 * evidence_facets.imo + vessels.dwt).
 *
 * X55.2 amended the scope (2026-08-23, Artem): the worker's DEFAULT cohort is
 * circle members on demand (the board read plane's names), {scope:"pool"} is
 * the explicit wide instrument; the facet write-back keys the NORMALIZED name
 * (the 98%-null key-divergence fix); and the /ops metric targets board
 * members with the pool-wide number as a labeled context line. The ladder's
 * own behavior pins below are untouched by that amendment.
 *
 * The ladder itself is exercised on in-memory planes with an injected verify
 * (no DB, no model); the verification rung's REAL model call is fetch-stubbed
 * (the x35 envelope pattern); the write set and the backfill worker run
 * against the shared fakeSupabase harness; the resolve-lane wiring is pinned
 * at the source, per that file's established test convention.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveTonnageIdentity, applyTonnageIdentity, verifyCircularMatch,
  runTonnageIdentityBackfill, tonnageIdentityChainBody,
  VERIFIED_CONFIDENCE, VERIFY_RECHECK_MS, TONNAGE_IDENTITY_MAX_CHAIN_DEPTH,
  type TonnagePlanes, type RegistryHull, type IdentityVerdict,
} from "../lib/pipeline/tonnage-identity";
import { MERGE_CONFIDENCE } from "../lib/pipeline/resolve";
import { fakeSupabase } from "./fake-supabase";

const REAL_FETCH = globalThis.fetch;
let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test";
});
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = savedKey;
});

/* the x35 envelope: chatJson reads response_format.json_schema.name */
const envelope = (content: unknown) => JSON.stringify({
  model: "deepseek/deepseek-v4-flash",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

function stubModels(handlers: Record<string, unknown>, onCall?: (schemaName: string) => void) {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } } }) : {};
    const name = body.response_format?.json_schema?.name ?? "";
    onCall?.(name);
    if (name in handlers) return new Response(envelope(handlers[name]), { status: 200 });
    return new Response(envelope({ imo: null, reason: "unstubbed schema — declining" }), { status: 200 });
  }) as typeof fetch;
}

const hull = (imo: number, name: string, dwt: number | null, over: Partial<RegistryHull> = {}): RegistryHull =>
  ({ imo, name, dwt, built_year: null, flag: null, vessel_class: null, ...over });

const planesOf = (p: Partial<TonnagePlanes> = {}): TonnagePlanes => ({
  aliasesByName: p.aliasesByName ?? new Map(),
  hullsByName: p.hullsByName ?? new Map(),
  hullByImo: p.hullByImo ?? new Map(),
});

const input = (subject: string, statedDwt: number | null = null) =>
  ({ subject, statedDwt, context: `{"subject":"${subject}"}`, tenantId: "t-1" });

const mustNotFire = async (): Promise<{ imo: number | null; reason: string; modelId: string }> => {
  throw new Error("the model fired where the ladder must answer without it");
};

/* ─────────────────────── the resolver ladder ─────────────────────── */

test("X52.2 ladder: a curated alias (≥ the merge bar) resolves EXACTLY, with no model call", async () => {
  const planes = planesOf({
    aliasesByName: new Map([["elias", [{ imo: 9500001, confidence: 0.95, find_attempted_at: null }]]]),
    hullByImo: new Map([[9500001, hull(9500001, "ELIAS", 34800)]]),
  });
  const v = await resolveTonnageIdentity(planes, input("ELIAS", 35000), { verify: mustNotFire });
  assert.equal(v.imo, 9500001);
  assert.equal(v.source, "alias-curated");
  assert.equal(v.modelCalls, 0, "the curated plane never spends a model call");
  assert.ok(v.confidence >= MERGE_CONFIDENCE, "the link is at/above the bar by construction");
});

test("X52.2 ladder: exact registry name + corroborating dwt merges deterministically (name alone caps below the bar)", async () => {
  const planes = planesOf({
    hullsByName: new Map([["lady anna", [hull(9523756, "LADY ANNA", 5269)]]]),
    hullByImo: new Map([[9523756, hull(9523756, "LADY ANNA", 5269)]]),
  });
  const yes = await resolveTonnageIdentity(planes, input("Lady Anna", 5300), { verify: mustNotFire });
  assert.equal(yes.imo, 9523756, "the ±10% dwt corroboration earns the merge");
  assert.equal(yes.confidence, MERGE_CONFIDENCE);
  assert.equal(yes.source, "registry-name+dwt");
  assert.equal(yes.modelCalls, 0);

  const noDwt = await resolveTonnageIdentity(planes, input("Lady Anna", null), {
    verify: async () => ({ imo: null, reason: "nothing in the circular corroborates the hull", modelId: "m" }),
  });
  assert.equal(noDwt.imo, null, "name alone is NOT an identity (fix #15) — it is a candidate for the verification rung, which declined");
  assert.equal(noDwt.source, "verification-declined");
  assert.equal(noDwt.modelCalls, 1, "the LLM rung fires ONLY below the confidence bar");
});

test("X52.2 ladder: several same-name hulls — the dwt band separates to one, or the model adjudicates", async () => {
  const small = hull(9523756, "LADY ANNA", 5269);
  const large = hull(9611111, "LADY ANNA", 35500);
  const planes = planesOf({
    hullsByName: new Map([["lady anna", [small, large]]]),
    hullByImo: new Map([[9523756, small], [9611111, large]]),
  });
  const separated = await resolveTonnageIdentity(planes, input("LADY ANNA", 34000), { verify: mustNotFire });
  assert.equal(separated.imo, 9611111, "exactly one hull fits the stated band — arithmetic, no model");
  assert.equal(separated.modelCalls, 0);

  let seen: number[] = [];
  const judged = await resolveTonnageIdentity(planes, input("LADY ANNA", null), {
    verify: async (args) => {
      seen = args.candidates.map((c) => c.imo);
      return { imo: 9611111, reason: "the circular's open area fits the supramax, not the coaster", modelId: "m-1" };
    },
  });
  assert.equal(judged.imo, 9611111);
  assert.equal(judged.source, "circular-context-verified");
  assert.equal(judged.confidence, VERIFIED_CONFIDENCE);
  assert.equal(VERIFIED_CONFIDENCE, MERGE_CONFIDENCE, "the verified link lands exactly AT the bar — never below it");
  assert.equal(judged.verifiedBy, "m-1", "the model id is the audit handle (find_verified_by)");
  assert.deepEqual([...seen].sort(), [9523756, 9611111], "the model judges the whole same-name shortlist");
});

test("X52.2 ladder: the silent-link ban — a below-bar name NEVER links, at the ladder and again at the write door", async () => {
  // the model declines: no link, whatever the name similarity
  const planes = planesOf({
    hullsByName: new Map([["anna", [hull(9523756, "ANNA", 5269), hull(9611111, "ANNA MARIA", 5300)]]]),
    hullByImo: new Map([[9523756, hull(9523756, "ANNA", 5269)], [9611111, hull(9611111, "ANNA MARIA", 5300)]]),
  });
  const declined = await resolveTonnageIdentity(planes, input("ANNA", 5200), {
    verify: async () => ({ imo: null, reason: "ANNA vs ANNA MARIA are two ships — merely similar", modelId: "m" }),
  });
  assert.equal(declined.imo, null);
  assert.ok(declined.confidence < MERGE_CONFIDENCE);

  // and a sub-bar verdict that somehow reached the write set dies there
  const db = fakeSupabase({ evidence: [{ id: "e1" }], vessel_aliases: [], evidence_facets: [] });
  const forged: IdentityVerdict = { imo: 9523756, confidence: 0.85, source: "registry-name-only", reason: "forged below the bar", modelCalls: 0, verifiedBy: null, chosen: null };
  const out = await applyTonnageIdentity(db.db, { alias: "anna", evidenceIds: ["e1"], verdict: forged, dryRun: false });
  assert.equal(out.evidence_stamped, 0);
  assert.equal(db.writes.length, 0, "NOTHING writes below 0.9 — the resolve.ts rule, enforced at the door");
  assert.match(out.errors.join(" "), /below the 0\.9 bar/);
});

test("X52.2 ladder: a curated CONFLICT (two hulls at/above the bar) is adjudicated, never silently first-wins", async () => {
  const planes = planesOf({
    aliasesByName: new Map([["atlas", [
      { imo: 9500001, confidence: 0.95, find_attempted_at: null },
      { imo: 9500002, confidence: 0.9, find_attempted_at: null },
    ]]]),
    hullByImo: new Map([[9500001, hull(9500001, "ATLAS", 30000)], [9500002, hull(9500002, "ATLAS I", 31000)]]),
  });
  const declined = await resolveTonnageIdentity(planes, input("ATLAS"), {
    verify: async () => ({ imo: null, reason: "both curated claims are plausible", modelId: "m" }),
  });
  assert.equal(declined.imo, null, "no silent first-win over a conflicted alias plane");
  assert.equal(declined.source, "alias-conflict-declined");

  const judged = await resolveTonnageIdentity(planes, input("ATLAS"), {
    verify: async (args) => {
      assert.deepEqual(args.candidates.map((c) => c.imo).sort(), [9500001, 9500002], "the model sees BOTH curated hulls");
      return { imo: 9500002, reason: "the circular's dwt fits ATLAS I", modelId: "m" };
    },
  });
  assert.equal(judged.imo, 9500002);
});

test("X52.2 ladder: the recheck guard — a name attempted inside the window is not re-judged (no re-bought model calls across chain hops)", async () => {
  const fresh = new Date(Date.now() - 3_600_000).toISOString(); // 1 h ago, inside the 24 h window
  const planes = planesOf({
    aliasesByName: new Map([["mystery", [{ imo: null, confidence: 0.5, find_attempted_at: fresh }]]]),
    hullsByName: new Map([["mystery", [hull(9500002, "MYSTERY", 33000)]]]),
    hullByImo: new Map([[9500002, hull(9500002, "MYSTERY", 33000)]]),
  });
  const v = await resolveTonnageIdentity(planes, input("MYSTERY"), { verify: mustNotFire });
  assert.equal(v.imo, null);
  assert.equal(v.source, "recently-attempted");
  assert.equal(v.modelCalls, 0);
  assert.ok(VERIFY_RECHECK_MS < 7 * 86_400_000, "the local recheck is shorter than the X35.0 vendor backoff — a model call is the cheap retry");

  const stale = new Date(Date.now() - VERIFY_RECHECK_MS - 3_600_000).toISOString();
  const planes2 = planesOf({
    aliasesByName: new Map([["mystery", [{ imo: null, confidence: 0.5, find_attempted_at: stale }]]]),
    hullsByName: new Map([["mystery", [hull(9500002, "MYSTERY", 33000)]]]),
    hullByImo: new Map([[9500002, hull(9500002, "MYSTERY", 33000)]]),
  });
  let fired = 0;
  await resolveTonnageIdentity(planes2, input("MYSTERY"), {
    verify: async () => { fired++; return { imo: null, reason: "still nothing", modelId: "m" }; },
  });
  assert.equal(fired, 1, "past the window the name is judged again — a guard, never a tombstone");
});

test("X52.2 ladder: nothing local at all feeds the X35 vendor queue — never a guess; junk never reaches the planes", async () => {
  const none = await resolveTonnageIdentity(planesOf(), input("ORIOLE", 28000), { verify: mustNotFire });
  assert.equal(none.imo, null);
  assert.equal(none.source, "no-candidate");

  const junk = await resolveTonnageIdentity(planesOf(), input("harmless bulk cargo"), { verify: mustNotFire });
  assert.equal(junk.imo, null);
  assert.equal(junk.source, "no-alias", "the X42.32(a) name-shape gate stands in front of the ladder");
});

/* ─────────────── rung 3 — the real verification call (fetch-stubbed) ─────────────── */

test("X52.2 rung 3: schema-forced, zod-validated, untrusted-content — and the model may only pick from the shortlist", async () => {
  const calls: string[] = [];
  stubModels({ tonnage_circular_identity: { imo: 9500002, reason: "dwt 33k and the open area cohere" } }, (n) => calls.push(n));
  const candidates = [hull(9500002, "MYSTERY", 33000, { built_year: 2011, flag: "MT" })];
  const v = await verifyCircularMatch({ statedName: "MYSTERY", statedDwt: 33500, context: "MV MYSTERY 33,000 dwt open Paradip", candidates, tenantId: "t-1" });
  assert.equal(v.imo, 9500002);
  assert.equal(v.modelId, "deepseek/deepseek-v4-flash");
  assert.deepEqual(calls, ["tonnage_circular_identity"], "one call, schema-forced by name");

  stubModels({ tonnage_circular_identity: { imo: 9999999, reason: "a hull I invented" } });
  const offList = await verifyCircularMatch({ statedName: "MYSTERY", statedDwt: null, context: "…", candidates, tenantId: "t-1" });
  assert.equal(offList.imo, null, "an off-shortlist answer is the model declining, not a link (the vessel-find guard)");
  assert.match(offList.reason, /not on the shortlist/);

  stubModels({ tonnage_circular_identity: { imo: null, reason: "two equally plausible hulls" } });
  const decline = await verifyCircularMatch({ statedName: "MYSTERY", statedDwt: null, context: "…", candidates, tenantId: "t-1" });
  assert.equal(decline.imo, null, "decline freely — an unresolved name costs a queue entry, a wrong IMO corrupts the registry");
});

/* ─────────────────── the write set: evidence + alias + facet ─────────────────── */

test("X52.2 write set: a resolution stamps evidence.imo, writes the alias at 0.9 with the model id, and fills the facet's typed column", async () => {
  const verdict: IdentityVerdict = {
    imo: 9500002, confidence: VERIFIED_CONFIDENCE, source: "circular-context-verified",
    reason: "verified by m-1: coheres", modelCalls: 1, verifiedBy: "deepseek/deepseek-v4-flash", chosen: null,
  };
  const db = fakeSupabase({
    evidence: [{ id: "e1" }, { id: "e2" }],
    vessel_aliases: [], // nothing below the bar, nothing pending → the row is INSERTED
    evidence_facets: [{ id: "f1", fact_type: "open_tonnage", subject_key: "name:mystery", imo: null }],
  });
  const out = await applyTonnageIdentity(db.db, { alias: "mystery", evidenceIds: ["e1", "e2"], verdict, dryRun: false });
  assert.deepEqual(out.errors, []);
  assert.equal(out.alias_written, "inserted");

  const ev = db.to("evidence").filter((w) => w.op === "update");
  assert.equal(ev.length, 1, "one chunked update for the two rows");
  assert.deepEqual(ev[0].row, { imo: 9500002 });

  const alias = db.to("vessel_aliases").filter((w) => w.op === "insert");
  assert.equal(alias.length, 1);
  assert.equal((alias[0].row as Record<string, unknown>).imo, 9500002);
  assert.equal((alias[0].row as Record<string, unknown>).confidence, 0.9, "AT the bar, distinguishable by source");
  assert.equal((alias[0].row as Record<string, unknown>).source, "circular-context-verified");
  assert.equal((alias[0].row as Record<string, unknown>).find_verified_by, "deepseek/deepseek-v4-flash", "auditable, like the X35.5 gate");

  const facets = db.to("evidence_facets").filter((w) => w.op === "update");
  assert.equal(facets.length, 1);
  assert.deepEqual(facets[0].row, { imo: 9500002 }, "the facet rebuild: the typed column the /ops pool_identity metric and open_tonnage_current read");

  // a curated hit writes NO alias row — the plane already holds the link
  const db2 = fakeSupabase({ evidence: [{ id: "e3" }], vessel_aliases: [{ id: "va1", alias: "elias", imo: 9500001 }], evidence_facets: [] });
  const curated: IdentityVerdict = { imo: 9500001, confidence: 0.95, source: "alias-curated", reason: "already held", modelCalls: 0, verifiedBy: null, chosen: null };
  const out2 = await applyTonnageIdentity(db2.db, { alias: "elias", evidenceIds: ["e3"], verdict: curated, dryRun: false });
  assert.equal(out2.alias_written, "none");
  assert.equal(db2.to("vessel_aliases").length, 0, "rung 1 touches the alias plane not at all");
});

test("X52.2 write set: a dry run reports what WOULD link and writes nothing", async () => {
  const verdict: IdentityVerdict = {
    imo: 9500001, confidence: 0.95, source: "alias-curated", reason: "held", modelCalls: 0, verifiedBy: null, chosen: null,
  };
  const db = fakeSupabase({ evidence: [{ id: "e1" }, { id: "e2" }, { id: "e3" }], vessel_aliases: [], evidence_facets: [] });
  const out = await applyTonnageIdentity(db.db, { alias: "elias", evidenceIds: ["e1", "e2", "e3"], verdict, dryRun: true });
  assert.equal(out.evidence_stamped, 3, "the report counts the would-be stamps");
  assert.equal(db.writes.length, 0, "and not one of them landed");
});

/* ─────────────────── the retroactive backfill worker ─────────────────── */

const TENANT = "11111111-1111-1111-1111-111111111111";
const cohortFixture = () => ({
  evidence: [
    { id: "e1", tenant_id: TENANT, fact_type: "open_tonnage", imo: null, quarantined: false, is_own_origin: false, payload: { subject: "ELIAS", dwt: 35000, open_port: "Novorossiysk" } },
    { id: "e2", tenant_id: TENANT, fact_type: "open_tonnage", imo: null, quarantined: false, is_own_origin: false, payload: { subject: "ELIAS", dwt: 35000 } },
    { id: "e3", tenant_id: TENANT, fact_type: "open_tonnage", imo: null, quarantined: false, is_own_origin: false, payload: { subject: "MYSTERY" } },
    { id: "e4", tenant_id: TENANT, fact_type: "open_tonnage", imo: null, quarantined: false, is_own_origin: false, payload: { subject: "ORIOLE", dwt: 28000 } },
    { id: "e5", tenant_id: TENANT, fact_type: "quote", imo: null, quarantined: false, is_own_origin: false, payload: { subject: "ELIAS" } }, // NOT the cohort — open_tonnage only
    { id: "e6", tenant_id: TENANT, fact_type: "open_tonnage", imo: 9123456, quarantined: false, is_own_origin: false, payload: { subject: "KNOWN" } }, // already identified
  ],
  vessel_aliases: [
    { id: "va1", alias: "elias", imo: 9500001, confidence: 0.95, find_attempted_at: null },
  ],
  vessels: [
    { imo: 9500001, name: "ELIAS", dwt: 34800, built_year: 2002, flag: "MT", vessel_class: "supramax" },
    { imo: 9500002, name: "MYSTERY", dwt: 33000, built_year: 2011, flag: "PA", vessel_class: "supramax" },
  ],
  // X55.2: the circle cohort reads the BOARD plane — fresh window_to so the
  // open_tonnage_current gates (heard ≤10d, window unexpired) admit the name.
  // ORIOLE deliberately has NO current facet: she is heard but on no live
  // board, so the default cohort never works her (the demand narrowing).
  evidence_facets: [
    { id: "f1", fact_type: "open_tonnage", subject_key: "name:elias", imo: null, window_to: new Date().toISOString() },
    { id: "f2", fact_type: "open_tonnage", subject_key: "name:mystery", imo: null, window_to: new Date().toISOString() },
  ],
});

test("X52.2 backfill (X55.2 scope): the DEFAULT cohort is circle members on demand — a dry run walks the full ladder over the board names and writes NOTHING", async () => {
  let modelCalls = 0;
  stubModels({ tonnage_circular_identity: { imo: 9500002, reason: "the class and area cohere" } }, () => modelCalls++);
  const db = fakeSupabase(cohortFixture());
  const stats = await runTonnageIdentityBackfill({ dryRun: true, batchSize: 10 }, db.db);
  assert.equal(stats.dry_run, true);
  assert.equal(stats.scope, "circle", "X55.2: the default cohort is the circle, not the pool");
  assert.equal(stats.circle_names, 2, "the live board names: elias + mystery (ORIOLE rides no current facet)");
  assert.equal(stats.cohort_rows, 4, "the scan still reads null-imo open_tonnage only — the quote and the identified row stay out");
  assert.equal(stats.subjects, 2, "ORIOLE is heard but on NO live board — the demand-driven cohort never works her");
  assert.equal(stats.resolved_alias, 1, "ELIAS rides the curated alias — no model");
  assert.equal(stats.resolved_llm, 1, "MYSTERY is verified against the registry hull");
  assert.equal(stats.unresolved, 0, "no circle name is unresolved here");
  assert.equal(stats.model_calls, 1);
  assert.equal(modelCalls, 1, "the dry run's report is real — the model judged, the write did not land");
  assert.equal(stats.evidence_stamped, 3, "the would-link count (2 ELIAS + 1 MYSTERY)");
  assert.equal(db.to("evidence").length + db.to("vessel_aliases").length + db.to("evidence_facets").length, 0, "DRY RUN — nothing written");
  assert.equal(stats.queue_empty, true);
  assert.equal(stats.deadline_hit, false);
});

test("X52.2 backfill (X55.2 scope): {scope:'pool'} runs the WIDE cohort — the cancelled-in-scope pass survives as the explicit instrument", async () => {
  stubModels({ tonnage_circular_identity: { imo: 9500002, reason: "the class and area cohere" } });
  const db = fakeSupabase(cohortFixture());
  const stats = await runTonnageIdentityBackfill({ dryRun: true, batchSize: 10, scope: "pool" }, db.db);
  assert.equal(stats.scope, "pool");
  assert.equal(stats.circle_names, 0, "no circle narrowing on the wide pass");
  assert.equal(stats.subjects, 3, "the pool cohort works every heard name — ORIOLE included");
  assert.equal(stats.resolved_alias + stats.resolved_llm, 2);
  assert.equal(stats.unresolved, 1, "ORIOLE has no local candidate — the vendor lane's queue, not a guess");
  assert.equal(stats.queue_empty, true);
});

test("X52.2 backfill: an apply stamps the cohort, and the honest re-run resolves ZERO (idempotent)", async () => {
  stubModels({ tonnage_circular_identity: { imo: 9500002, reason: "cohere" } });
  const db = fakeSupabase(cohortFixture());
  const stats = await runTonnageIdentityBackfill({ dryRun: false, batchSize: 10 }, db.db);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.scope, "circle");
  assert.equal(stats.resolved_alias + stats.resolved_llm, 2);
  assert.equal(stats.find_queue_fed, 0, "the circle cohort holds no no-candidate name — ORIOLE is nobody's job until she boards");

  const stamps = db.to("evidence").filter((w) => w.op === "update").map((w) => (w.row as Record<string, unknown>).imo);
  assert.ok(stamps.includes(9500001) && stamps.includes(9500002), "both resolutions reached the evidence rows");
  const facetStamps = db.to("evidence_facets").filter((w) => w.op === "update");
  assert.equal(facetStamps.length, 2, "both name-keyed facets learned the imo");

  // the pool-wide instrument still feeds the X35 vendor queue for its
  // no-candidate names — the demand-driven default simply never asks about them
  const wideDb = fakeSupabase(cohortFixture());
  const wide = await runTonnageIdentityBackfill({ dryRun: false, batchSize: 10, scope: "pool" }, wideDb.db);
  assert.equal(wide.find_queue_fed, 1, "scope:pool — ORIOLE's pending alias was created for the X35 vendor lane");

  // the re-run sees the post-apply state: rows carry imo, the cohort is empty
  let fired = 0;
  stubModels({}, () => fired++);
  const after = fakeSupabase({
    evidence: [
      { id: "e1", tenant_id: TENANT, fact_type: "open_tonnage", imo: 9500001, quarantined: false, is_own_origin: false, payload: { subject: "ELIAS" } },
      { id: "e3", tenant_id: TENANT, fact_type: "open_tonnage", imo: 9500002, quarantined: false, is_own_origin: false, payload: { subject: "MYSTERY" } },
    ],
    vessel_aliases: [
      { id: "va1", alias: "elias", imo: 9500001, confidence: 0.95, find_attempted_at: null },
      { id: "va2", alias: "mystery", imo: 9500002, confidence: 0.9, find_attempted_at: null },
    ],
    vessels: cohortFixture().vessels,
    evidence_facets: [],
  });
  const rerun = await runTonnageIdentityBackfill({ dryRun: false, batchSize: 10 }, after.db);
  assert.equal(rerun.cohort_rows, 0);
  assert.equal(rerun.resolved_alias + rerun.resolved_registry + rerun.resolved_llm, 0, "a re-run resolves zero — the first pass holds");
  assert.equal(rerun.queue_empty, true);
  assert.equal(fired, 0, "no model spend on a drained queue");
});

test("X52.2 backfill: batch + deadline honesty — queue_empty and deadline_hit are never both true, and never lie", async () => {
  stubModels({ tonnage_circular_identity: { imo: null, reason: "declined" } });
  const db = fakeSupabase(cohortFixture());
  const one = await runTonnageIdentityBackfill({ dryRun: true, batchSize: 1 }, db.db);
  assert.equal(one.batch_subjects, 1, "the batch cap binds");
  assert.equal(one.subjects, 2, "the circle cohort: the two board names (X55.2)");
  assert.equal(one.queue_empty, false, "one subject remains — not a drained queue");
  assert.equal(one.deadline_hit, false);

  const killed = await runTonnageIdentityBackfill({ dryRun: true, batchSize: 10, deadlineMs: 0 }, fakeSupabase(cohortFixture()).db);
  assert.equal(killed.deadline_hit, true, "the loop exited on time, and says so");
  assert.equal(killed.queue_empty, false, "a deadline-killed run is NOT a drained queue");
});

test("X52.2 backfill chain: fires only when work remains AND the run moved work AND the depth wall stands — hops are APPLY hops carrying the run's scope", async () => {
  const base = { resolved_alias: 1, resolved_registry: 0, resolved_llm: 0, find_queue_fed: 0 };
  const body = tonnageIdentityChainBody({ ...base, queue_empty: false }, { tenantId: TENANT, batchSize: 200 }, 0);
  assert.ok(body, "work remains and the run moved — the chain fires");
  assert.equal(body!.dry_run, false, "EXPLICIT — the route's default is a dry run, a chain hop must not flip back");
  assert.equal(body!.scope, "circle", "X55.2: the hop keeps the run's scope — the default circle cohort chains circle-scoped");
  assert.equal(body!.chain_depth, 1);
  assert.equal(body!.tenant_id, TENANT);
  assert.equal(body!.batch_size, 200);

  const wide = tonnageIdentityChainBody({ ...base, queue_empty: false }, { scope: "pool" }, 0);
  assert.equal(wide!.scope, "pool", "a pool-wide instrument pass chains pool-wide");

  assert.equal(tonnageIdentityChainBody({ ...base, queue_empty: true }, {}, 0), null, "drained → no chain");
  assert.equal(
    tonnageIdentityChainBody({ queue_empty: false, resolved_alias: 0, resolved_registry: 0, resolved_llm: 0, find_queue_fed: 0 }, {}, 0),
    null,
    "a zero-work run fires nothing (X42.35) — a stall never re-buys identical verdicts",
  );
  assert.equal(
    tonnageIdentityChainBody({ ...base, queue_empty: false }, {}, TONNAGE_IDENTITY_MAX_CHAIN_DEPTH),
    null,
    "the depth wall stands",
  );
});

/* ─────────────── the read-path wiring (the resolve lane) + the route ─────────────── */

const resolveSrc = readFileSync(new URL("../lib/pipeline/resolve.ts", import.meta.url), "utf8");
const routeSrc = readFileSync(new URL("../app/api/workers/tonnage-identity/route.ts", import.meta.url), "utf8");

test("X52.2 wiring: new open_tonnage evidence is verified in the resolve pass that writes its facet — not in a later sweep", () => {
  assert.ok(resolveSrc.includes('await import("@/lib/pipeline/tonnage-identity")'), "the ladder rides the :41 resolve lane (dynamic — no module cycle)");
  assert.ok(resolveSrc.includes('fact_type === "open_tonnage"'), "the rung scopes to the open_tonnage fact class");
  assert.ok(resolveSrc.includes("RESOLVE_VERIFY_CAP"), "capped per run — the quarter-hourly cadence drains the backlog");
  assert.ok(resolveSrc.includes("verify_deferred") && resolveSrc.includes("verify_resolved") && resolveSrc.includes("model_calls"), "the spend and the outcome are counted, never silent");
  assert.ok(resolveSrc.includes("aliasLinksByName") && resolveSrc.includes("hullsByName"), "the rung reads ALL of a name's rows — a conflict is adjudicated, never collapsed");
  assert.ok(resolveSrc.includes('"imo, name, dwt, vessel_class, built_year, flag"'), "the verification rung reads the hull particulars it judges against");
  assert.doesNotMatch(resolveSrc, /Fully deterministic — NO LLM/, "the header no longer claims what 1c deliberately excepts (X47.D.30)");
});

test("X52.2 route: secret-gated, dry-run by default, heartbeat under its own name, NO cron shape — the email-repair/contact-dedup precedent; X55.2 scope param", () => {
  assert.match(routeSrc, /x-ingest-secret/, "the ingest-secret gate");
  assert.match(routeSrc, /dry_run: z\.boolean\(\)\.optional\(\)/);
  assert.match(routeSrc, /dry_run \?\? true/, "DEFAULT DRY RUN — an apply is an explicit choice");
  assert.match(routeSrc, /scope: z\.enum\(\["circle", "pool"\]\)\.optional\(\)/, "X55.2: the cohort scope is a param");
  assert.match(routeSrc, /parsed\.data\.scope \?\? "circle"/, "X55.2: the DEFAULT cohort is circle members on demand — the wide pass is explicit-only");
  assert.match(routeSrc, /withHeartbeat\("tonnage-identity"/, "the heartbeat lands under the worker's own name");
  assert.match(routeSrc, /dryRun \? null : tonnageIdentityChainBody/, "a DRY RUN never chains — one report");
  assert.doesNotMatch(routeSrc, /export\s+async\s+function\s+GET/, "no cron-shaped GET — nothing for vercel.json to call");

  // the tripwire, pinned: a one-off commissioned worker is in NEITHER the cron
  // list NOR the WORKERS registry — ops-incidents.test.ts binds that registry
  // to vercel.json EXACTLY, so a no-cron worker cannot be added there
  const crons = (JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("tonnage-identity")), "one-off, no cron — fired by ops");
  const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:/g)].map((m) => m[1]);
  assert.ok(!registered.includes("tonnage-identity"), "not in WORKERS — the registry IS vercel.json's cron list");
});

test("X52.2 metric: the /ops pool_identity read — X55.2 re-targeted to BOARD members, the pool-wide number a labeled context line", () => {
  const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  assert.ok(anomaliesSrc.includes("detectPoolIdentity"), "the X42.22 acceptance metric exists");
  assert.ok(anomaliesSrc.includes('from("open_tonnage_current")'), "X55.2: the target reads the BOARD plane — the rows a live order's circle can serve");
  assert.ok(anomaliesSrc.includes('from("evidence_facets")'), "the pool-wide context line still reads the facet plane the backfill stamps");
  assert.ok(anomaliesSrc.includes('fact_type", "open_tonnage"'), "the pool-wide line stays scoped to open tonnage");
  assert.ok(anomaliesSrc.includes("pool-wide context"), "the old scope is a clearly-labeled second line, never the target");
});
