import { test } from "node:test";
import assert from "node:assert/strict";
import { runSieve, deterministicSplit, criteriaHash, CURE_MAP, SIEVE_BATCH, type SieveRow } from "../lib/discovery/sieve";
import { fakeSupabase } from "./fake-supabase";

/**
 * X18.2a sieve: recall recovery over deterministic drops. The sieve
 * NOMINATES, never promotes; cannot_tell names its missing fields with cure
 * plans; content-hash makes only the daily delta re-analyze.
 */

const row = (over: Partial<SieveRow>): SieveRow => ({
  source: "market", imo: 9439566, vessel_name: "MV TEST", vessel_class: "supramax",
  dwt: 56000, open_port: "ROCND", open_date: "2026-08-01", ...over,
});

const chatReturning = (verdicts: { i: number; verdict: string; failed_on?: string[]; reason?: string; missing_fields?: string[] }[]) =>
  async () => ({ data: { verdicts }, modelId: "test-model/1" });

test("deterministicSplit: contradictions AND missing fields both leave the deterministic side — missing data is not a NO", () => {
  const s = deterministicSplit([
    row({}),                                             // fits
    row({ imo: 2, vessel_class: "panamax" }),            // class contradicts
    row({ imo: 3, vessel_class: null }),                 // class unknown → sieve, not a NO
    row({ imo: 4, dwt: 80000 }),                         // dwt over
  ], { vessel_class: "supramax", dwt_max: 65000 });
  assert.equal(s.deterministic_fits.length, 1);
  assert.equal(s.to_sieve.length, 3);
  assert.match(s.drop_reasons.values().next().value as string, /class panamax/);
});

test("a fitting vessel the deterministic layer cannot judge is RECOVERED — as a nomination, never a promotion", async () => {
  const { db, writes } = fakeSupabase({});
  const stats = await runSieve(db, { vessel_class: "supramax", dwt_max: 65000 }, [
    row({ vessel_name: "MV ODD SPELLING", vessel_class: "Supramax " }), // deterministic fit after normalization
    row({ imo: 2, vessel_name: "SUPRA CARRIER", vessel_class: null }),   // unjudgeable → the sieve's input
    row({ imo: 3, vessel_class: "panamax" }),                            // contradicts → the sieve's input
  ], { chat: chatReturning([{ i: 0, verdict: "fits", reason: "name and dwt read as a supramax; class text absent" }]), model: "m" });
  assert.equal(stats.fits, 1);
  assert.equal(stats.nominations.length, 1);
  assert.match(stats.nominations[0].enrichment, /NOMINATION ONLY/);
  assert.match(stats.report_line, /deterministic: 1 fit · sieve recovered: \+1/);
  const stored = writes.find((w) => w.table === "sieve_verdicts")!.row as Record<string, unknown>;
  assert.equal(stored.verdict, "fits");
  assert.equal(stored.model_id, "test-model/1");
});

test("cannot_tell names missing fields with priced cures; the free cure runs automatically", async () => {
  const { db } = fakeSupabase({});
  const cured: number[] = [];
  const stats = await runSieve(db, { vessel_class: "supramax" }, [
    row({ imo: 7740491, vessel_class: null, dwt: null }),
  ], {
    chat: chatReturning([{ i: 0, verdict: "cannot_tell", missing_fields: ["vessel_class", "operator"], reason: "no class data, no operator" }]),
    model: "m",
    freeCure: async (imos) => { cured.push(...imos); return imos.length; },
  });
  assert.equal(stats.cannot_tell, 1);
  assert.equal(stats.cannot_tell_rows[0].missing_fields.includes("operator"), true);
  assert.equal(CURE_MAP.operator.price, "free");
  assert.deepEqual(cured, [7740491], "free cures (ownership) run automatically — priced ones wait for the ranked queue");
  assert.match(stats.report_line, /cannot_tell: 1/);
});

test("the daily delta: already-judged rows are never re-analyzed", async () => {
  const r = row({});
  const cHash = criteriaHash({ vessel_class: "panamax" });
  const { db } = fakeSupabase({});
  let calls = 0;
  const chat = async () => { calls++; return { data: { verdicts: [] }, modelId: "m" }; };
  const { rowHash } = await import("../lib/discovery/sieve");
  const judged = new Set([`${rowHash(r)}:${cHash}`]);
  const stats = await runSieve(db, { vessel_class: "panamax" }, [r], { chat, model: "m", judgedHashes: judged });
  assert.equal(calls, 0, "a row judged under the same criteria is not re-billed");
  assert.equal(stats.already_judged, 1);
});

test("batching: >SIEVE_BATCH rows fan out in 40-row calls; a bad verdict index is dropped, never guessed", async () => {
  const { db } = fakeSupabase({});
  const rows = Array.from({ length: SIEVE_BATCH + 5 }, (_, i) => row({ imo: 1000 + i, vessel_class: null }));
  let calls = 0;
  const chat = async () => { calls++; return { data: { verdicts: [{ i: 999, verdict: "fits", reason: "phantom" }] }, modelId: "m" }; };
  const stats = await runSieve(db, { vessel_class: "supramax" }, rows, { chat, model: "m" });
  assert.equal(calls, 2);
  assert.equal(stats.fits, 0);
  assert.ok(stats.errors.some((e) => /out of batch/.test(e)));
});

test("a chat failure is a named error; the deterministic count still reports", async () => {
  const { db } = fakeSupabase({});
  const stats = await runSieve(db, { vessel_class: "supramax" }, [row({ vessel_class: null })], {
    chat: async () => { throw new Error("OpenRouter 429"); },
    model: "m",
  });
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0], /429/);
  assert.match(stats.report_line, /deterministic: 0 fit/);
});

test("a partial batch is counted, not padded; duplicate indices collapse; fields normalize", async () => {
  const { db, writes } = fakeSupabase({});
  const rows = [row({ imo: 1, vessel_class: null }), row({ imo: 2, vessel_class: null }), row({ imo: 3, vessel_class: null })];
  const stats = await runSieve(db, { vessel_class: "supramax" }, rows, {
    chat: chatReturning([
      { i: 0, verdict: "cannot_tell", missing_fields: ["Owner", " draft "] },
      { i: 0, verdict: "fits", reason: "duplicate — must not count" },
    ]),
    model: "m",
  });
  assert.equal(stats.judged_this_run, 1, "2 of 3 unjudged — named in errors");
  assert.ok(stats.errors.some((e) => /1\/3 rows/.test(e)));
  assert.ok(stats.errors.some((e) => /twice/.test(e)));
  assert.equal(stats.fits, 0, "the duplicate index never double-counts");
  const cures = stats.cannot_tell_rows[0].cures.map((c) => c.field);
  assert.deepEqual(cures.sort(), ["draught_max", "operator"], "free-text fields normalize to the cure vocabulary");
  const stored = writes.find((w) => w.table === "sieve_verdicts")!.row as Record<string, unknown>;
  assert.deepEqual(stored.missing_fields, ["operator", "draught_max"]);
});

test("own-ledger verdicts carry the tenant id (RLS); market rows stay shared", async () => {
  const { db, writes } = fakeSupabase({});
  await runSieve(db, { vessel_class: "supramax" }, [
    row({ source: "own", vessel_class: null }),
    row({ source: "market", imo: 2, vessel_class: null }),
  ], {
    chat: chatReturning([{ i: 0, verdict: "fails" }, { i: 1, verdict: "fails" }]),
    model: "m",
    tenantId: "tenant-1",
  });
  const rows = writes.filter((w) => w.table === "sieve_verdicts").map((w) => w.row as Record<string, unknown>);
  assert.equal(rows[0].tenant_id, "tenant-1");
  assert.equal(rows[1].tenant_id, null);
});
