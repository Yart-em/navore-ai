/**
 * X42.19 — the five capability defects behind the revived planner seat:
 * (a) the DWT band in run_matching, (b) the assumed-DWT exclusion,
 * (c) sieve_recheck's engine class + fallback chain, (d) client_profile's
 * fired trigger + derive-on-first-read, (e) mailbox_xref's bulk shapes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runMatchingFunnel, type TonnageCandidate } from "../lib/engine/matching/funnel";
import { classTypicalDwt } from "../lib/engine/matching/intake";
import { deadweightBand } from "../lib/engine/matching/x40";
import { getCapability } from "../lib/copilot/registry";

const registrySrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
const sieveSrc = readFileSync(new URL("../lib/discovery/sieve.ts", import.meta.url), "utf8");
const poolSrc = readFileSync(new URL("../lib/engine/matching/pool.ts", import.meta.url), "utf8");
const profileLibSrc = readFileSync(new URL("../lib/pipeline/client-profile.ts", import.meta.url), "utf8");
const vercelJson = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string; schedule: string }[] };

const CAND: TonnageCandidate = {
  name: "TEST HULL", dwt: null, vessel_class: null, confidence: 0.5,
};
const REQ = { qty_mt: 40000, load_port: "NLRTM", laycan_from: "2026-08-10", laycan_to: "2026-08-20" };

/* ── (a) the band ── */

test("X42.19(a): the X40 arithmetic the capability derives — the production 38,570–46,620", () => {
  const band = deadweightBand({ qty_mt: 40000, tolerance: 0.05, option_direction: "owners" });
  // X42.33(a2): the floor unified — min-declarable + REGIONAL constants in
  // both branches on every leg (run 7cfa9676's ×1.015 floor was the old rule)
  assert.equal(Math.round(band.min_dwt), 39300, "floor = min-declarable 38,000 + regional constants 1,300 (X42.33-a2)");
  assert.equal(band.max_dwt, 46620, "cap = max-declarable × 1.11");
});

test("X42.19(a): the spec stage enforces the band — out-of-band drops loudly with stage+reason", () => {
  const r = runMatchingFunnel(
    { ...REQ, min_dwt: 38570, max_dwt: 46620 },
    [
      { ...CAND, name: "IN-BAND", dwt: 42000 },
      { ...CAND, name: "TOO-BIG", dwt: 82000 },
      { ...CAND, name: "TOO-SMALL", dwt: 12000 },
    ],
  );
  const dropped = r.dropped.filter((d) => d.stage === "spec");
  assert.equal(dropped.length, 2);
  assert.ok(dropped.some((d) => d.candidate.name === "TOO-BIG" && /above maximum 46620/.test(d.reason)));
  assert.ok(dropped.some((d) => d.candidate.name === "TOO-SMALL" && /below minimum 38570/.test(d.reason)));
  assert.ok(r.survivors.some((s) => s.name === "IN-BAND"));
});

test("X42.19(a): run_matching exposes the band inputs and derives through deadweightBand", () => {
  const cap = getCapability("run_matching")!;
  const parsed = cap.input.parse({ qty_mt: 40000, load_port: "Rotterdam", laycan_from: "2026-08-10", laycan_to: "2026-08-20", tolerance: 0.05, option_direction: "owners", dwt_min: 38000, dwt_max: 45000, stowage_factor: 1.2 }) as { tolerance?: number | null; dwt_max?: number | null };
  assert.equal(parsed.tolerance, 0.05);
  assert.equal(parsed.dwt_max, 45000);
  assert.ok(registrySrc.includes("deadweightBand({"), "the capability derives through the X40 rule — the SAME arithmetic as the worker lane");
  // X43.1: the band no longer reaches a bare-funnel requirement literal — the
  // handler runs the FULL lane, which derives and enforces the band itself off
  // the order row. The derivation is what this pin protects; the consumer moved.
  // X44 phases: the chat capability no longer EXECUTES the lane in-process
  // (the start phase's inline sweep exceeds the 45 s capability budget —
  // measured in the first valid-args turn-trace). It DISPATCHES the phase
  // chain and reads the persisted board; the band derivation runs inside the
  // worker lane, same arithmetic, same file the grep above pins.
  assert.ok(registrySrc.includes('fetch(`${origin}/api/workers/tonnage-lane`'), "the chat path STARTS the real X40 lane (phases), not the bare funnel");
  assert.ok(!/const funnel = runMatchingFunnel\(\s*\{\s*qty_mt: a\.qty_mt/.test(registrySrc),
    "the bare-funnel shortcut is retired from run_matching");
});

/* ── (b) the assumed-DWT exclusion ── */

test("X42.19(b): classTypicalDwt — the presets pricing assumes, supramax default included", () => {
  assert.equal(classTypicalDwt("supramax"), 56732);
  assert.equal(classTypicalDwt(null), 56732, "unknown class prices as supramax — the assumption is checked against THAT");
  assert.equal(classTypicalDwt("handysize"), 33400);
  assert.equal(classTypicalDwt("ultramax"), 63500);
});

test("X42.19(b): an assumption that violates the band excludes-with-flag — never ranks first", () => {
  const r = runMatchingFunnel(
    { ...REQ, min_dwt: 38570, max_dwt: 46620 },
    [
      { ...CAND, name: "UNVERIFIED-SUPRA", dwt: null, vessel_class: "supramax" },   // 56,732 > 46,620
      { ...CAND, name: "UNVERIFIED-HANDY", dwt: null, vessel_class: "handysize" },  // 33,400 < 38,570
      { ...CAND, name: "STATED-42K", dwt: 42000 },                                   // a REAL dwt — the stated_dwt path
    ],
  );
  const spec = r.dropped.filter((d) => d.stage === "spec");
  assert.equal(spec.length, 2);
  const supra = spec.find((d) => d.candidate.name === "UNVERIFIED-SUPRA")!;
  assert.match(supra.reason, /class-typical 56,732 sits above the order's band/);
  assert.match(supra.reason, /excluded, not ranked on an assumption/);
  assert.match(spec.find((d) => d.candidate.name === "UNVERIFIED-HANDY")!.reason, /below the order's band/);
  assert.ok(r.survivors.some((s) => s.name === "STATED-42K"), "a stated/registry dwt is how the hull earns its way back in");
});

test("X42.19(b): an assumption INSIDE the band still survives spec (unverified is flagged, not dropped)", () => {
  const r = runMatchingFunnel(
    { ...REQ, qty_mt: 55000, min_dwt: 50000, max_dwt: 70000 },
    [{ ...CAND, name: "UNVERIFIED-ULTRA", dwt: null, vessel_class: "ultramax" }], // 63,500 ∈ 50–70k
  );
  assert.equal(r.dropped.filter((d) => d.stage === "spec").length, 0);
  assert.equal(r.survivors.length, 1);
});

test("X42.19(b): no band, no exclusion — an unbanded ask keeps unverified hulls (X2.1 intact)", () => {
  const r = runMatchingFunnel(REQ, [{ ...CAND, name: "UNVERIFIED", dwt: null, vessel_class: "supramax" }]);
  assert.equal(r.dropped.filter((d) => d.stage === "spec").length, 0);
});

test("X42.19(b): the pool reads stated_dwt — name-keyed AND imo-keyed, vessel-find's order", () => {
  assert.ok(poolSrc.includes('select("alias, stated_dwt")'), "the alias query carries the hint");
  assert.ok(poolSrc.includes("statedDwtByImo") && poolSrc.includes("statedDwtByName"), "both identity shapes");
  assert.ok(poolSrc.includes("statedDwtByName.get(nameKey)"), "applied at own-candidate assembly");
});

/* ── (c) sieve ── */

test("X42.19(c): sieve_recheck is engine class (its own 240s hop under the chain) with the extraction ladder", () => {
  const cap = getCapability("sieve_recheck")!;
  assert.equal(cap.class, "engine", "the chain's hop split keys on this — the 45s shared-wrapper death is over");
  assert.ok(registrySrc.includes("fallbackModels: [MODELS.extractionFallback]"), "Luna → v4-flash chain, never single-shot");
  assert.ok(registrySrc.includes("timeBudgetMs: 200_000"), "the hop's headroom passed down — rows DEFER named");
  assert.ok(sieveSrc.includes("opts.timeBudgetMs ?? SIEVE_TIME_BUDGET_MS"), "the budget is the caller's, default unchanged");
});

/* ── (d) client_profile ── */

test("X42.19(d): the profile worker has a fired trigger (cron) AND the derive-on-first-read fallback", () => {
  const cron = vercelJson.crons.find((c) => c.path === "/api/workers/client-profile");
  assert.ok(cron, "the cron exists — X42.8: an unfired trigger counts as not shipped");
  assert.match(cron!.schedule, /^47 3 \* \* \*$/, "nightly, off the round marks");
  assert.ok(profileLibSrc.includes("opts?: { onlyDeskId?: string }"), "the derivation scopes to one desk");
  assert.ok(registrySrc.includes("runClientProfileDerivation(ctx.db, { onlyDeskId: ctx.deskId })"), "a missing profile computes now and caches");
});

/* ── (e) mailbox_xref ── */

test("X42.19(e): mailbox_xref accepts the planner's bulk shapes — the catalog and the zod agree by construction", () => {
  const cap = getCapability("mailbox_xref")!;
  const bulk = cap.input.parse({ imos: [9334567, 9111222], names: ["YALISSA"], limit: 5 }) as { imos?: number[] | null };
  assert.deepEqual(bulk.imos, [9334567, 9111222]);
  assert.equal(cap.input.safeParse({ imos: Array.from({ length: 11 }, (_, i) => 9000000 + i) }).success, false, "the 10-vessel cap");
  assert.ok(registrySrc.includes("a bulk-shape miss degrades to slower, never") , "the fan-out doctrine is named in code");
});
