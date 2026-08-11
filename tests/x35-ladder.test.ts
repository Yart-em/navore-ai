/**
 * X35 — name → IMO registry growth: the backoff, the quality gate, and the
 * escalation ladder. The deterministic pieces are probed directly; the
 * worker is EXECUTED with an injected client and stubbed vendor/model.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  findBackoffDue, rewriteQuery, confirmByImo, runVesselFind,
  FIND_BACKOFF_DAYS, FIND_MERGE_CONFIDENCE,
} from "../lib/pipeline/vessel-find";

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

/* ── X35.0 — the backoff ── */

test("X35.0: a miss is a backoff, not a tombstone — 7 days, then 30", () => {
  const now = Date.now();
  const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
  assert.equal(findBackoffDue(0, null, now), true, "never attempted = due");
  assert.equal(findBackoffDue(1, ago(3), now), false, "3 days into the first backoff");
  assert.equal(findBackoffDue(1, ago(8), now), true, "the first backoff is 7 days");
  assert.equal(findBackoffDue(2, ago(20), now), false, "the second backoff is 30 days");
  assert.equal(findBackoffDue(2, ago(31), now), true, "…and the queue keeps draining as the vendor registry grows");
  assert.equal(FIND_BACKOFF_DAYS[0], 7);
  assert.equal(FIND_BACKOFF_DAYS[1], 30);
});

/* ── X35.6 rung 2 — the constrained rewrite ── */

const envelope = (content: unknown) => JSON.stringify({
  model: "deepseek/deepseek-v4-flash",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

function stubModels(handlers: Record<string, unknown>, extra?: (url: string) => Response | null) {
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (init?.body) {
      const body = JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } } };
      const name = body.response_format?.json_schema?.name ?? "";
      if (name in handlers) return new Response(envelope(handlers[name]), { status: 200 });
    }
    const canned = extra?.(u);
    if (canned) return canned;
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
}

test("X35.6 rung 2: the rewriter is CONSTRAINED to the documented params — an invented one dies at the whitelist, not as a false zero", async () => {
  stubModels({
    vessel_query_rewrite: { name: "LADY ANNA", fuzzy: "1", deadweight_min: 4000, deadweight_max: 6000, imo: 9523756, banana: "x", note: "widened band, stripped prefix" },
  });
  const r = await rewriteQuery("MV LADY ANNA", 5269, [], "registry");
  assert.deepEqual(r.params, { name: "LADY ANNA", fuzzy: "1", deadweight_min: "4000", deadweight_max: "6000" },
    "the vendor trap: vessel_find COLLAPSES TO ZERO on an undocumented param — `imo` and `banana` are validated away before the call");
  assert.match(r.note, /widened band/);
});

/* ── X35.6 rung 4 — the three layers ── */

const vesselPayload = (over: Record<string, unknown>) => JSON.stringify({
  data: { imo: 9523756, name: "LADY ANNA", type: "Cargo", type_specific: "General Cargo", country_iso: "NL", ...over },
});

test("rung 4 layer 2: a sailing vessel sharing the name is rejected FREE OF CHARGE (the yacht case)", async () => {
  stubModels({ vessel_names_agree: { agree: true, reason: "same ship" } }, (url) =>
    url.includes("/vessel?") ? new Response(vesselPayload({ type: "Pleasure Craft", type_specific: "Sailing Vessel" }), { status: 200 }) : null);
  const r = await confirmByImo("LADY ANNA", 5269, 9523756, "registry");
  assert.equal(r.confirm, false);
  assert.match(r.note, /type gate/i);
  assert.match(r.note, /not dry cargo/);
});

test("rung 4 layer 1: a name mismatch rejects the web claim outright (never string equality — model-judged)", async () => {
  stubModels({ vessel_names_agree: { agree: false, reason: "ANNA MARIA is a different ship" } }, (url) =>
    url.includes("/vessel?") ? new Response(vesselPayload({ name: "ANNA MARIA" }), { status: 200 }) : null);
  const r = await confirmByImo("LADY ANNA", 5269, 9523756, "registry");
  assert.equal(r.confirm, false);
  assert.match(r.note, /name disagreement/i);
});

test("rung 4 layer 3: an agreeing name with a disagreeing size is the wrong-hull signature — queue, never inject", async () => {
  stubModels({ vessel_names_agree: { agree: true, reason: "same ship" } }, (url) => {
    if (url.includes("/vessel?")) return new Response(vesselPayload({}), { status: 200 });
    if (url.includes("vessel_find")) {
      // the corroboration search returns a DIFFERENT general-cargo LADY ANNA
      return new Response(JSON.stringify({ data: [{ imo: 1111111, name: "LADY ANNA", deadweight: 5100, type: "Cargo", type_specific: "General Cargo" }] }), { status: 200 });
    }
    return null;
  });
  const r = await confirmByImo("LADY ANNA", 5269, 9523756, "registry");
  assert.equal(r.confirm, false);
  assert.match(r.note, /wrong-hull signature/i);
});

test("rung 4 with no stated DWT: name + type confirm with the uncorroborated-size note for the gate", async () => {
  stubModels({ vessel_names_agree: { agree: true, reason: "same ship" } }, (url) =>
    url.includes("/vessel?") ? new Response(vesselPayload({}), { status: 200 }) : null);
  const r = await confirmByImo("LADY ANNA", null, 9523756, "registry");
  assert.equal(r.confirm, true);
  assert.match(r.note, /uncorroborated/i);
});

/* ── the worker, executed end to end ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>, opts: { insertErrors?: Record<string, { message: string; code?: string }> } = {}) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [], };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "order" && m !== "limit" && m !== "select") rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () => rows.filter((r) => rec.filters.every(([m, c, v]) => {
        if (m === "eq") return String(r[c]) === String(v);
        if (m === "is") return r[c] == null;
        if (m === "contains") return JSON.stringify(r[c]).includes(JSON.stringify(v).slice(1, -1));
        return true;
      }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => {
        if (rec.op === "insert" || rec.op === "upsert") return Promise.resolve({ data: null, error: opts.insertErrors?.[table] ?? null }).then(ok, err);
        return Promise.resolve({ data: filtered(), error: null }).then(ok, err);
      };
      return b;
    },
  };
  return { client, ops };
}

test("X35.5: a gate VETO writes nothing — the alias queues with the reason and the model id, auditable", async () => {
  stubModels({
    vessel_merge_gate: { confirm: false, reason: "2008-built, but the desk called her modern" },
  }, (url) => url.includes("vessel_find")
    ? new Response(JSON.stringify({ data: [{ imo: 9523756, name: "LADY ANNA", deadweight: 5269, year_built: 2008, country_iso: "NL", type: "Cargo", type_specific: "General Cargo" }] }), { status: 200 })
    : null);
  const tables = {
    vessel_aliases: [{ id: "va-1", alias: "LADY ANNA", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null }],
    evidence: [{ id: "ev-1", payload: { subject: "LADY ANNA", dwt: 5269 } }],
    vessels: [],
  };
  const db = fakeDb(tables);
  const stats = await runVesselFind(50, db.client as never);
  assert.equal(stats.gate_vetoed, 1);
  assert.equal(stats.merged, 0, "nothing enters vessels on arithmetic alone (X35.5)");
  assert.equal(db.ops.filter((o) => o.table === "vessels" && o.op === "upsert").length, 0);
  const aliasWrite = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "update" && ((o.payload as Record<string, unknown>).find_note ?? (o.payload as Record<string, unknown>).imo))!.payload as Record<string, unknown>;
  assert.match(String(aliasWrite.find_note), /VETO/);
  assert.match(String(aliasWrite.find_note), /modern/);
  assert.equal(aliasWrite.find_verified_by, "deepseek/deepseek-v4-flash", "a bad gate is auditable");
});

test("X35.6 the full climb: rung-1 miss → rewrite finds her → gate confirms → injected + evidence backfilled", async () => {
  let findCalls = 0;
  stubModels({
    vessel_query_rewrite: { name: "LADY ANNA", fuzzy: "1", note: "strip the MV prefix" },
    vessel_merge_gate: { confirm: true, reason: "the picture coheres" },
  }, (url) => {
    if (!url.includes("vessel_find")) return null;
    findCalls++;
    // rung 1 is TWO calls (exact, then fuzzy) — both miss; the rewrite's call finds her
    if (findCalls <= 2) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response(JSON.stringify({ data: [{ imo: 9523756, name: "LADY ANNA", deadweight: 5269, year_built: 2008, country_iso: "NL", type: "Cargo", type_specific: "General Cargo" }] }), { status: 200 });
  });
  const tables = {
    vessel_aliases: [{ id: "va-1", alias: "MV LADY ANNA", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null }],
    evidence: [{ id: "ev-1", payload: { subject: "MV LADY ANNA", dwt: 5269 }, imo: null }],
    vessels: [],
  };
  const db = fakeDb(tables);
  const stats = await runVesselFind(50, db.client as never);
  assert.equal(stats.rewrites, 1);
  assert.equal(stats.merged, 1);
  const vessel = db.ops.find((o) => o.table === "vessels" && o.op === "upsert")!.payload as Record<string, unknown>;
  assert.equal(vessel.imo, 9523756);
  const aliasWrite = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "update" && ((o.payload as Record<string, unknown>).find_note ?? (o.payload as Record<string, unknown>).imo))!.payload as Record<string, unknown>;
  assert.equal(aliasWrite.imo, 9523756);
  assert.equal(aliasWrite.confidence, FIND_MERGE_CONFIDENCE);
  assert.match(String(aliasWrite.find_note), /strip the MV prefix/, "every rung is quotable");
  const backfill = db.ops.find((o) => o.table === "evidence" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(backfill.imo, 9523756, "facts already collected become IMO-keyed retroactively (X35.7.1)");
});

test("X35.6 rungs 3+4: the web asserts, the vendor confirms in layers — injected at WEB confidence, distinguishable", async () => {
  stubModels(
    {
      vessel_web_identity: { correctedName: null, claimedImo: 9523756, reason: "equasis mirror lists LADY ANNA imo 9523756" },
      vessel_names_agree: { agree: true, reason: "same ship" },
      vessel_merge_gate: { confirm: true, reason: "coherent" },
    },
    (url) => {
      if (url.includes("/vessel?")) return new Response(vesselPayload({}), { status: 200 });
      return new Response(JSON.stringify({ data: [] }), { status: 200 }); // rung 1 + rewrites all miss
    },
  );
  const tables = {
    vessel_aliases: [{ id: "va-1", alias: "LADY ANNA", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null }],
    evidence: [{ id: "ev-1", payload: { subject: "LADY ANNA" } }], // no DWT stated
    vessels: [],
  };
  const db = fakeDb(tables);
  const search = async () => [{ title: "LADY ANNA — IMO 9523756", url: "https://example.test/ship", snippet: "General cargo ship LADY ANNA, IMO 9523756", date: null }];
  const stats = await runVesselFind(50, db.client as never, { search });
  assert.equal(stats.web_resolved, 1);
  const aliasWrite = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "update" && ((o.payload as Record<string, unknown>).find_note ?? (o.payload as Record<string, unknown>).imo))!.payload as Record<string, unknown>;
  assert.equal(aliasWrite.source, "perplexity-verified", "a route that leaned on the web stays distinguishable");
  assert.ok((aliasWrite.confidence as number) < FIND_MERGE_CONFIDENCE, "web-sourced lands BELOW the vendor-registry confidence");
  const vessel = db.ops.find((o) => o.table === "vessels" && o.op === "upsert")!.payload as Record<string, unknown>;
  assert.equal(vessel.identity_confidence, "web_sourced");
});

test("X35.0 in the queue: a first-miss alias inside its 7-day backoff is NOT re-searched", async () => {
  const recent = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const tables = {
    vessel_aliases: [{ id: "va-1", alias: "MISSY", confidence: 0.5, find_attempted_at: recent, find_attempts: 1, imo: null }],
    evidence: [],
    vessels: [],
  };
  const db = fakeDb(tables);
  const stats = await runVesselFind(50, db.client as never);
  assert.equal(stats.pending, 0, "inside the backoff, the queue is empty — a miss is not re-bought next run, it is retried on the decay");
});

/* ── verify round — N1/N2 ── */

test("N1: a nameless rewrite can never become a registry-wide band slice — the name always rides", async () => {
  const urls: string[] = [];
  stubModels({ vessel_query_rewrite: { note: "no better idea" } }, (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  });
  const tables = {
    vessel_aliases: [{ id: "va-1", alias: "MISSY", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null }],
    evidence: [{ id: "ev-1", payload: { subject: "MISSY", dwt: 5200 } }],
    vessels: [],
  };
  await runVesselFind(50, fakeDb(tables).client as never);
  const rewriteCalls = urls.filter((u) => u.includes("vessel_find"));
  assert.ok(rewriteCalls.every((u) => u.includes("name=MISSY")), `every call carries the name — a band-only search bills per vessel found and merges without a name check: ${rewriteCalls.join(" | ")}`);
});

test("N2: a garbage claimedImo is the web declining, not an error — a clean note, no ZodError", async () => {
  const { webIdentity } = await import("../lib/pipeline/vessel-find");
  stubModels({ vessel_web_identity: { correctedName: null, claimedImo: 952375, reason: "a page printed a number" } });
  const out = await webIdentity("MISSY", null, "registry", { search: async () => [{ title: "t", url: "u", snippet: "s", date: null }] });
  assert.equal(out?.claimedImo, null);
  assert.match(out?.reason ?? "", /declined/);
});

test("no lane touches api.perplexity.ai directly — web evidence rides sonar via OpenRouter (Artem 2026-08-11)", async () => {
  const { readFileSync } = await import("node:fs");
  const { readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { if (!["node_modules", ".next", ".git"].includes(f)) walk(p); continue; }
      if (!p.endsWith(".ts")) continue;
      const src = readFileSync(p, "utf8");
      if (src.includes("api.perplexity.ai") && !src.includes("RETIRED") && !src.includes("no lane touches api.perplexity.ai")) offenders.push(p);
    }
  };
  walk("lib");
  walk("app");
  assert.deepEqual(offenders, [], "every web-evidence call rides sonar via OpenRouter — the direct endpoint is dead everywhere");
  const src = readFileSync(new URL("../lib/discovery/operator-resolve.ts", import.meta.url), "utf8");
  assert.ok(src.includes("openrouter.ai/api/v1/chat/completions"), "the OpenRouter sonar path");
  assert.ok(!src.includes('fetch("https://api.perplexity.ai'), "no direct fetch remains");
  assert.ok(src.includes("perplexity/sonar"), "the sonar model via OpenRouter with built-in fetch");
});
