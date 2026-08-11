/**
 * X42.35(c)+(d) — the steady-state chain. Until now vercel.json ran four
 * independent timers (extract /5, resolve /15, graph-update /15, anonymize
 * hourly) and only connect-cascade chained. The chain built here:
 *   extract —claimed>0→ graph-update —wrote links→ resolve —resolved rows→ anonymize
 * every fire work-conditioned (a zero-work run fires nothing — the crons stay
 * as the low-frequency safety nets, pinned unchanged below), every fire the
 * 5 s cascade doctrine (an awaited timeout IS the dispatch confirmation).
 * (d): the lane's price phase fires /api/workers/ais with the run's candidate
 * imos so the verifier polls EXACTLY the fleet being priced; the ais worker's
 * body schema takes the explicit set and its subject derivation splits
 * explicit vs claim-derived.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fireWorker } from "../lib/ops/dispatch";
import { subjectsForRun } from "../lib/ais/worker";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── the one fire: cascade doctrine ──────────────────────────────────── */

test("X42.35(c): fireWorker — an awaited timeout IS the confirmation; a real failure is named", async () => {
  const origFetch = globalThis.fetch;
  const calls: { url: string; body: unknown }[] = [];
  try {
    globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response("{}", { status: 202 });
    }) as typeof fetch;
    const ok = await fireWorker("https://test.invalid", "s", "/api/workers/resolve", {});
    assert.equal(ok.dispatched, true);
    assert.equal(ok.detail, "http 202");
    assert.equal(calls[0].url, "https://test.invalid/api/workers/resolve");

    globalThis.fetch = (async () => { const e = new Error("The operation was aborted"); e.name = "AbortError"; throw e; }) as typeof fetch;
    const timed = await fireWorker("https://test.invalid", "s", "/api/workers/anonymize", {});
    assert.equal(timed.dispatched, true, "a timeout means the next stage runs untethered");
    assert.ok(timed.detail.includes("timeout"), `the timeout is named: ${timed.detail}`);

    globalThis.fetch = (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch;
    const dead = await fireWorker("https://test.invalid", "s", "/api/workers/graph-update", {});
    assert.equal(dead.dispatched, false, "a REAL failure is not a confirmation");
    assert.ok(dead.detail.includes("ECONNREFUSED"), "and it is named, never swallowed");
  } finally {
    globalThis.fetch = origFetch;
  }
});

/* ── (c) the three links, work-conditioned, crons untouched ──────────── */

test("X42.35(c): extract fires graph-update when claimed>0 — POST and GET, zero-work fires nothing", () => {
  const src = read("../app/api/workers/extract/route.ts");
  const fires = src.match(/fireWorker\([^\n]*"\/api\/workers\/graph-update"/g) ?? [];
  assert.equal(fires.length, 2, "both the POST drain and the cron GET chain (one fire each)");
  const conds = src.match(/stats\.claimed > 0/g) ?? [];
  assert.ok(conds.length >= 2, "every fire is conditioned on actual claimed work");
  assert.ok(/stats\.claimed > 0[^;]*: null;/.test(src), "zero claimed → the chain value is null — nothing fired, nothing claimed");
});

test("X42.35(c): graph-update fires resolve when it wrote links — POST and GET", () => {
  const src = read("../app/api/workers/graph-update/route.ts");
  const fires = src.match(/fireWorker\([^\n]*"\/api\/workers\/resolve"/g) ?? [];
  assert.equal(fires.length, 2, "both handlers chain");
  const conds = src.match(/links_written \+ summary\.links_refreshed > 0/g) ?? [];
  assert.ok(conds.length >= 2, "conditioned on links actually written/refreshed");
});

test("X42.35(c): resolve fires anonymize when it resolved rows — POST and GET", () => {
  const src = read("../app/api/workers/resolve/route.ts");
  const fires = src.match(/fireWorker\([^\n]*"\/api\/workers\/anonymize"/g) ?? [];
  assert.equal(fires.length, 2, "both handlers chain");
  const conds = src.match(/resolved_imo \+ stats\.facets_upserted > 0/g) ?? [];
  assert.ok(conds.length >= 2, "conditioned on rows actually resolved/faceted");
});

test("X42.35(c): the four crons STAY as the safety nets (vercel.json unchanged)", () => {
  const crons = JSON.parse(read("../vercel.json")) as { crons: { path: string; schedule: string }[] };
  const at = (p: string) => crons.crons.filter((c) => c.path === p).map((c) => c.schedule);
  assert.deepEqual(at("/api/workers/extract"), ["*/5 * * * *"]);
  assert.deepEqual(at("/api/workers/resolve"), ["*/15 * * * *"]);
  assert.deepEqual(at("/api/workers/graph-update"), ["*/15 * * * *"]);
  assert.deepEqual(at("/api/workers/anonymize"), ["57 * * * *"]);
  assert.deepEqual(at("/api/workers/ais"), ["9,29,49 * * * *"], "the verifier's clock stays too — the lane's fire is additive");
});

/* ── (d) the priced fleet's verifier poll ────────────────────────────── */

test("X42.35(d): subjectsForRun — an explicit fleet is polled EXACTLY, deduped and capped", () => {
  const explicit = subjectsForRun([9600001, 9600002, 9600001, -5, 0, 9600003], [1, 2, 3], 200);
  assert.equal(explicit.mode, "explicit");
  assert.deepEqual(explicit.tracked, [9600001, 9600002, 9600003], "deduped, non-positive dropped, the derived union never widens it");
  const capped = subjectsForRun(Array.from({ length: 250 }, (_, i) => 1000000 + i), [], 200);
  assert.equal(capped.tracked.length, 200, "the batch cap holds");
  const fallback = subjectsForRun(undefined, [7, 8], 200);
  assert.equal(fallback.mode, "claim-derived");
  assert.deepEqual(fallback.tracked, [7, 8]);
  assert.equal(subjectsForRun([], [9], 200).mode, "claim-derived", "an empty explicit set is no set at all");
});

test("X42.35(d): the worker splits the modes and the route takes the body (source pins)", () => {
  const worker = read("../lib/ais/worker.ts");
  assert.ok(/subjectsForRun\(opts\.imos, derived, limitImos\)/.test(worker), "the tracked set goes through the split");
  assert.ok(/if \(!explicitMode\) \{[\s\S]*?voyages/.test(worker), "explicit mode skips the voyages/survivors/claims union");
  assert.ok(worker.includes('subjects: explicitMode ? "explicit" : "claim-derived"'), "the mode rides the stats, loud");
  const route = read("../app/api/workers/ais/route.ts");
  assert.ok(route.includes("imos: z.array(z.number().int().positive()).min(1).max(500).optional()"), "the body schema takes the explicit fleet, bounded");
  assert.ok(/runAisBatch\(undefined, 200, parsed\.data\.imos/.test(route), "and hands it to the batch");
});

test("X42.35(d): the lane's price phase fires the verifier with the run's candidate imos, after the persist (source pins)", () => {
  const src = read("../lib/engine/matching/lane-run.ts");
  const insertAt = src.indexOf("candidates insert:");
  const fireAt = src.indexOf('"/api/workers/ais"');
  assert.ok(insertAt > 0 && fireAt > insertAt, "the fire comes after the candidates persist, never before");
  assert.ok(/lane\.candidates\.map\(\(c\) => c\.imo\)/.test(src), "the imos are exactly the run's candidates");
  assert.ok(/if \(priceImos\.length\)/.test(src), "a candidate-less run fires nothing");
  assert.ok(src.includes("ais_verify: aisVerify"), "the dispatch is reported on the run — never silent");
});
