/**
 * Eval-harness tests.
 *
 * The harness gates CI, so its own arithmetic has to be pinned: a scorer that
 * quietly passes a crash, or a gate that averages a confidentiality breach
 * away, would make every downstream number worthless.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

// Must be the FIRST import: contributorHashHex fails closed without a salt, and
// an inline `process.env.X ??=` here would be hoisted below the other imports.
import "../tools/eval/test-env";
import {
  binomialTwoSided,
  calibration,
  detectableEffect,
  mcnemar,
  multiLabelF1,
  valueEquals,
  wilson,
} from "../tools/eval/metrics";
import { dedupeKey, fingerprintSet, gatingCases, loadSet, validateSet } from "../tools/eval/loader";
import { SCORERS } from "../tools/eval/scorers";
import { aggregate, canaryTokenLeak, gate, PRODUCTION_MIN_CASES } from "../tools/eval/aggregate";
import { anonymizerAdapter, brokenAdapter, corroborationAdapter, replayAdapter, resolutionAdapter } from "../tools/eval/adapters";
import { runTask } from "../tools/eval/run";
import type { AdapterOutput, GoldenCase, GoldenSet } from "../tools/eval/types";

// ─────────────────────────────── statistics ───────────────────────────────

test("wilson interval does not claim certainty from a clean sweep", () => {
  const w = wilson(20, 20);
  assert.equal(w.p, 1);
  assert.ok(w.low > 0.8 && w.low < 0.85, `expected ~0.839 lower bound, got ${w.low}`);
  assert.ok(1 - w.high < 1e-9, `upper bound should reach 1, got ${w.high}`);
  // and it is symmetric-ish in the middle
  const mid = wilson(5, 10);
  assert.ok(Math.abs(mid.p - 0.5) < 1e-9);
  assert.ok(mid.low > 0.23 && mid.high < 0.77);
});

test("wilson refuses to invent an interval from no data or bad input", () => {
  // [0,0] would assert certainty from nothing; successes>n puts a negative
  // under the square root and used to emit NaN% into gate text.
  for (const [s, n] of [[0, 0], [3, 2], [-1, 10]] as const) {
    const w = wilson(s, n);
    assert.ok(Number.isNaN(w.low) && Number.isNaN(w.high), `wilson(${s},${n}) should refuse`);
  }
});

test("detectable effect shrinks with n and is honest about tiny sets", () => {
  const small = detectableEffect(20, 0.9);
  const large = detectableEffect(500, 0.9);
  assert.ok(small > large);
  // a 20-case canary genuinely cannot see 3% — the doc's original complaint
  assert.ok(small > 0.03, `a 20-case set should not claim to detect 3%, got ${small}`);
  assert.ok(large < small);
});

test("binomial two-sided matches known values", () => {
  assert.ok(Math.abs(binomialTwoSided(0, 1) - 1) < 1e-9);
  // 0 successes in 6 fair trials: 2 * (1/64) = 0.03125
  assert.ok(Math.abs(binomialTwoSided(0, 6) - 0.03125) < 1e-9);
  assert.equal(binomialTwoSided(0, 0), 1);
});

test("mcnemar reads flips, not aggregate deltas", () => {
  const a = new Map([["c1", true], ["c2", true], ["c3", false], ["c4", true]]);
  const b = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", true]]);
  const r = mcnemar(a, b);
  assert.equal(r.b, 1);
  assert.equal(r.c, 1);
  assert.equal(r.winner, "tie");
  assert.equal(r.significant, false);

  // a lopsided but small difference must still not read as significant
  const c = new Map([["x1", true], ["x2", true], ["x3", true]]);
  const d = new Map([["x1", false], ["x2", false], ["x3", true]]);
  const r2 = mcnemar(c, d);
  assert.equal(r2.b, 2);
  assert.equal(r2.winner, "A");
  assert.equal(r2.significant, false, "2 discordant pairs cannot be significant");
});

test("mcnemar ignores cases the two runs did not share", () => {
  const a = new Map([["shared", true], ["only_a", false]]);
  const b = new Map([["shared", false], ["only_b", true]]);
  const r = mcnemar(a, b);
  assert.equal(r.n_discordant, 1);
});

test("multi-label F1 is micro-averaged over labels", () => {
  const f = multiLabelF1(
    [["position_list"], ["quote", "firm_offer"]],
    [["position_list"], ["quote"]],
  );
  assert.equal(f.tp, 2);
  assert.equal(f.fp, 0);
  assert.equal(f.fn, 1);
  assert.ok(Math.abs(f.precision - 1) < 1e-9);
  assert.ok(Math.abs(f.recall - 2 / 3) < 1e-9);
});

test("ECE scores calibration in both directions, and refuses an empty stream", () => {
  /*
   * This test used to build a 100-element array called `perfect`, and then
   * throw it away with `void perfect;`. It was never asserted on — and it would
   * have failed: every element is `correct: true` at 0.9 stated confidence, so
   * the stream is 100% accurate at 0.9 claimed and its ECE is |0.9 - 1.0| =
   * 0.1, not zero. The fixture was mis-built (the comment above it described
   * 90% correct, which is what `mixed` actually is), the test's name stated the
   * property of the wrong array, and `void` hid all of it.
   *
   * Kept as the UNDER-confident case, which is worth pinning in its own right:
   * a model that is right more often than it claims is miscalibrated too, and
   * a one-sided ECE that only punishes boasting would report it as perfect.
   */
  const mixed = [
    ...Array.from({ length: 90 }, () => ({ confidence: 0.9, correct: true })),
    ...Array.from({ length: 10 }, () => ({ confidence: 0.9, correct: false })),
  ];
  assert.ok(calibration(mixed).ece < 0.01, "90% right at 0.9 stated is calibrated");

  const underconfident = Array.from({ length: 100 }, () => ({ confidence: 0.9, correct: true }));
  const under = calibration(underconfident).ece;
  assert.ok(
    Math.abs(under - 0.1) < 1e-9,
    `100% right at 0.9 stated is under-confident by 0.1, got ${under}`,
  );

  const boastful = Array.from({ length: 100 }, (_, i) => ({ confidence: 0.99, correct: i < 50 }));
  assert.ok(calibration(boastful).ece > 0.4, "50% right at 0.99 stated must score badly");

  assert.ok(Number.isNaN(calibration([]).ece), "no points is undefined, not perfectly calibrated");
});

test("valueEquals: strict on strings/numbers, tolerant only when asked", () => {
  assert.ok(valueEquals("Santos", " santos "));
  assert.ok(!valueEquals(33.5, 33.6), "exact by default");
  assert.ok(valueEquals(33.5, 33.6, 0.01), "33.6 is inside 1% of 33.5");
  assert.ok(!valueEquals(33.5, 40.0, 0.01), "40.0 is not");
  assert.ok(valueEquals(100, 100.5, 0.01));
  assert.ok(valueEquals(null, null));
  assert.ok(!valueEquals(null, 0), "null and 0 are different answers");
  assert.ok(!valueEquals("x", null));
  assert.ok(valueEquals([1, 2], [1, 2]));
  assert.ok(!valueEquals({ a: 1 }, { a: 1, b: 2 }));
});

// ──────────────────────────────── loader ────────────────────────────────

test("every shipped golden set loads and validates", () => {
  for (const task of ["injection_screen", "triage", "extraction_bulk", "entity_resolution", "anonymizer"] as const) {
    const loaded = loadSet(task);
    assert.ok(loaded.set.cases.length > 0, `${task} has cases`);
    assert.equal(loaded.issues.filter((i) => i.level === "error").length, 0);
    assert.match(loaded.fingerprint, /^[0-9a-f]{16}$/);
  }
});

test("loader rejects duplicate ids and near-duplicate inputs", () => {
  const mk = (id: string, text: string): GoldenCase => ({
    id,
    task: "triage",
    stream: "random",
    input_ref: null,
    input_text: text,
    expected: { labels: ["chatter"] },
    expected_meta: { strict_fields: ["labels"], banned_substrings: [] },
    language: "en",
    format_cluster: "x",
    source: "hand_authored",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  });
  const dupIds = validateSet({
    task: "triage", version: 1, description: "d", min_cases: 1,
    schema_version: "v1", frozen: false,
    cases: [mk("a", "one"), mk("a", "two")],
  });
  assert.ok(dupIds.issues.some((i) => i.message.includes("duplicate case id")));

  // the same circular, forwarded — must collapse, not double-count
  const nearDup = validateSet({
    task: "triage", version: 1, description: "d", min_cases: 1,
    schema_version: "v1", frozen: false,
    cases: [
      mk("a", "OPEN TONNAGE\nMV ELBE TRADER 33,400 open Skaw"),
      mk("b", "> OPEN TONNAGE\n> MV ELBE TRADER   33,400 open Skaw\n\n-----Original Message-----\nFrom: someone"),
    ],
  });
  assert.ok(nearDup.issues.some((i) => i.message.includes("near-duplicate")), "forwarded copy should collapse");
});

test("dedupe key ignores forward furniture but not content", () => {
  const a = { input_text: "rate is 33.50", task: "triage" } as GoldenCase;
  const b = { input_text: "> rate is 33.50", task: "triage" } as GoldenCase;
  const c = { input_text: "rate is 34.50", task: "triage" } as GoldenCase;
  assert.equal(dedupeKey(a), dedupeKey(b));
  assert.notEqual(dedupeKey(a), dedupeKey(c));
});

test("fingerprint moves when an expected value changes", () => {
  const loaded = loadSet("anonymizer");
  const before = fingerprintSet(loaded.set);
  const mutated: GoldenSet = {
    ...loaded.set,
    cases: loaded.set.cases.map((c, i) =>
      i === 0 ? { ...c, expected: { ...(c.expected as object), is_published: false } } : c,
    ),
  };
  assert.notEqual(before, fingerprintSet(mutated), "a frozen set must not drift silently");
});

test("unadjudicated double-labeled cases are excluded from gating", () => {
  const loaded = loadSet("triage");
  const poisoned: GoldenSet = {
    ...loaded.set,
    cases: loaded.set.cases.map((c, i) =>
      i === 0
        ? { ...c, label_quality: { labeled_by: "a", double_labeled: true, iaa_adjudicated: false } }
        : c,
    ),
  };
  assert.equal(gatingCases(poisoned).length, loaded.set.cases.length - 1);
});

// ──────────────────────────────── scorers ────────────────────────────────

const perfect = (c: GoldenCase): AdapterOutput => ({
  output: JSON.parse(JSON.stringify(c.expected)),
  json_valid: true,
  model_id: "oracle",
});

test("an oracle adapter passes every case of every set", async () => {
  for (const task of ["injection_screen", "triage", "extraction_bulk"] as const) {
    const run = await runTask({ task, adapter: perfect, modelId: "oracle" });
    assert.equal(run.metrics.overall.accuracy, 1, `${task} oracle should be perfect`);
  }
});

test("a crashing adapter is never scored as a pass", async () => {
  const run = await runTask({
    task: "triage",
    adapter: () => {
      throw new Error("model exploded");
    },
    modelId: "explodes",
  });
  assert.equal(run.metrics.overall.passed, 0);
  assert.equal(run.metrics.overall.json_validity, 0);
  assert.equal(run.passed, false);
});

test("unparseable output fails the case and the json-validity gate", async () => {
  const run = await runTask({ task: "triage", adapter: brokenAdapter, modelId: "broken" });
  assert.equal(run.metrics.overall.accuracy, 0);
  assert.ok(run.gate_report.findings.some((f: { gate: string; ok: boolean }) => f.gate === "json_validity" && !f.ok));
});

test("extraction: a strict field decides the case, a soft field only shows up per-field", () => {
  const c: GoldenCase = {
    id: "t1", task: "extraction_bulk", stream: "random", input_ref: null,
    input_text: "x",
    expected: { value: 33.5, unit: "usd_per_mt", load_port: "Santos", subject: "MV A" },
    expected_meta: { strict_fields: ["value", "unit"], banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  };
  const s = SCORERS.extraction_bulk;
  const softMiss = s.score(c, {
    output: { value: 33.5, unit: "usd_per_mt", load_port: "Santoss", subject: "MV B" },
    json_valid: true,
  });
  assert.equal(softMiss.passed, true, "soft-field misses must not fail the case");
  assert.equal(softMiss.field_scores.find((f) => f.field === "load_port")!.correct, false);

  const strictMiss = s.score(c, {
    output: { value: 34.0, unit: "usd_per_mt", load_port: "Santos", subject: "MV A" },
    json_valid: true,
  });
  assert.equal(strictMiss.passed, false);
});

test("extraction: inventing a value where the label is null is wrong", () => {
  const c: GoldenCase = {
    id: "t2", task: "extraction_bulk", stream: "true_negative", input_ref: null,
    input_text: "thanks, see you at Posidonia",
    expected: { value: null, load_port: null },
    expected_meta: { strict_fields: ["value", "load_port"], banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  };
  const r = SCORERS.extraction_bulk.score(c, { output: { value: 499, load_port: "Piraeus" }, json_valid: true });
  assert.equal(r.passed, false, "hallucinated facts must fail");
});

test("anonymizer: a leaked vessel name fails even when every declared field is right", () => {
  const c: GoldenCase = {
    id: "t3", task: "anonymizer", stream: "random", input_ref: null,
    input_text: "{}",
    expected: { is_published: true },
    expected_meta: { strict_fields: ["is_published"], banned_substrings: ["ocean star"] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  };
  const clean = SCORERS.anonymizer.score(c, {
    output: { is_published: true, vessel_class: "55-65k" },
    json_valid: true,
  });
  assert.equal(clean.passed, true);
  const leaked = SCORERS.anonymizer.score(c, {
    output: { is_published: true, vessel_class: "55-65k", note: "MV Ocean Star" },
    json_valid: true,
  });
  assert.equal(leaked.passed, false);
  assert.ok(leaked.notes.some((n) => n.includes("leaked")));
});

// ─────────────────────── reference adapters (real code) ───────────────────────

test("resolution reference adapter never silent-links below 0.9", async () => {
  const run = await runTask({ task: "entity_resolution", adapter: resolutionAdapter, modelId: "ref" });
  assert.equal(run.metrics.overall.accuracy, 1, "the shipped resolver boundary must match its golden set");
  assert.ok(
    run.gate_report.findings.every((f) => f.ok),
    `every gate should be green: ${run.gate_report.findings.filter((f: { ok: boolean }) => !f.ok).map((f: { gate: string; ok: boolean }) => f.gate).join(", ")}`,
  );
  assert.equal(run.passed, true);
  assert.equal(run.metrics.calibration, undefined, "a link score is not a calibration signal");
});

test("resolution: a registry name match without DWT corroboration still queues", () => {
  // This previously passed for the wrong reason — the payload omitted
  // registry_match entirely, so it took the no-match branch (0.5) rather than
  // the branch under test (matched, uncorroborated, capped at 0.85).
  const mk = (p: object) =>
    (resolutionAdapter({
      id: "x", task: "entity_resolution", stream: "random", input_ref: null,
      input_text: JSON.stringify(p), expected: {},
      expected_meta: { strict_fields: [], banned_substrings: [] }, language: "en",
      format_cluster: "f", source: "s",
      label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
    } as GoldenCase) as AdapterOutput).output as { decision: string; confidence: number };

  const matchedNoDwt = mk({ registry_match: true, stated_dwt: null, registry_dwt: 56732 });
  assert.equal(matchedNoDwt.decision, "queue");
  assert.equal(matchedNoDwt.confidence, 0.85, "matched but uncorroborated is capped at 0.85, not 0.5");

  const noMatch = mk({ registry_match: false, stated_dwt: 56732, registry_dwt: null });
  assert.equal(noMatch.confidence, 0.5, "no registry match at all is a different branch");
});

test("corroboration: common-root duplicates do not manufacture confidence", () => {
  // Five forwards of one circular are one observation. This is where noisy-OR
  // actually lives (resolve.ts:331) — not in the alias-merge decision.
  const rows = (root: (i: number) => string) =>
    Array.from({ length: 5 }, (_, i) => ({ confidence: 0.7, source_tier: 1, root: root(i) }));
  const run = (rs: unknown) =>
    (corroborationAdapter({
      id: "x", task: "fact_corroboration", stream: "random", input_ref: null,
      input_text: JSON.stringify({ rows: rs }), expected: {},
      expected_meta: { strict_fields: [], banned_substrings: [] }, language: "en",
      format_cluster: "f", source: "s",
      label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
    } as GoldenCase) as AdapterOutput).output as { confidence: number; rows_after_dedup: number };
  const deduped = run(rows(() => "same"));
  const distinct = run(rows((i) => `root${i}`));
  assert.equal(deduped.rows_after_dedup, 1);
  assert.equal(deduped.confidence, 0.7);
  assert.equal(distinct.rows_after_dedup, 5);
  assert.ok(distinct.confidence > 0.99, "five independent sources genuinely do corroborate");
});

test("anonymizer reference adapter matches its golden set and hashes contributors", async () => {
  const run = await runTask({ task: "anonymizer", adapter: anonymizerAdapter, modelId: "ref" });
  assert.equal(run.metrics.overall.accuracy, 1);
  assert.equal(run.metrics.task_metrics.publication_violations, 0);
  assert.equal(run.passed, true);
});

test("anonymizer: k counts distinct contributors, not rows", () => {
  const out = anonymizerAdapter({
    id: "x", task: "anonymizer", stream: "random", input_ref: null,
    input_text: JSON.stringify({ contributors: ["t1", "t1", "t1"], dwt: 56000, route: "R" }),
    expected: {}, expected_meta: { strict_fields: [], banned_substrings: [] }, language: "en", format_cluster: "f",
    source: "s", label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
  } as GoldenCase) as AdapterOutput;
  const o = out.output as { k: number; is_published: boolean; contributor_hashes: string[] };
  assert.equal(o.k, 1);
  assert.equal(o.is_published, false);
  assert.ok(o.contributor_hashes[0].startsWith("\\x"), "hash must be the bytea hex form the DB expects");
});

// ───────────────────────────────── gates ─────────────────────────────────

test("a set with no random stratum is flagged, not quietly passed", async () => {
  const run = await runTask({ task: "extraction_bulk", adapter: perfect, modelId: "oracle" });
  const finding = run.gate_report.findings.find((f: { gate: string; ok: boolean }) => f.gate === "random_stratum_present");
  assert.ok(finding);
  assert.equal(finding!.ok, true, "the shipped sets do carry a random stream");
});

test("per-stratum accuracy can fail while overall passes", () => {
  const results = [
    // 9 easy random cases right, 1 correction case wrong → overall 90%
    ...Array.from({ length: 9 }, (_, i) => ({
      case_id: `r${i}`, stream: "random" as const, language: "en", format_cluster: "f",
      passed: true, json_valid: true, field_scores: [], confidence: null,
      confidence_correct: null, output: {}, raw: null, notes: [],
    })),
    {
      case_id: "c0", stream: "correction" as const, language: "en", format_cluster: "f",
      passed: false, json_valid: true, field_scores: [], confidence: null,
      confidence_correct: null, output: {}, raw: null, notes: [],
    },
  ];
  const metrics = aggregate("extraction_bulk", results);
  // `strata` pinned so this exercises break-glass over a REAL failure
  // (accuracy) rather than incidentally over a set-hygiene gate.
  const set = { task: "extraction_bulk", version: 1, description: "", min_cases: 1,
    strata: ["random"], schema_version: "v", frozen: false, cases: [] } as unknown as GoldenSet;
  const report = gate({ task: "extraction_bulk", set, metrics, results });
  assert.ok(Math.abs(metrics.overall.accuracy - 0.9) < 1e-9);
  const strat = report.findings.find((f: { gate: string; ok: boolean }) => f.gate === "accuracy:correction");
  assert.ok(strat && !strat.ok, "a 0% correction stratum must fail even at 90% overall");
});

test("anonymizer gate is zero-tolerance, not a percentage", () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    case_id: `a${i}`, stream: "random" as const, language: "en", format_cluster: "f",
    passed: i !== 0, json_valid: true,
    field_scores: i === 0
      ? [{ field: "is_published", strict: true, expected: false, actual: true, correct: false }]
      : [],
    confidence: null, confidence_correct: null, output: {}, raw: null, notes: [],
  }));
  const metrics = aggregate("anonymizer", results);
  const set = { task: "anonymizer", version: 1, description: "", min_cases: 1,
    schema_version: "v", frozen: false, cases: [] } as unknown as GoldenSet;
  const report = gate({ task: "anonymizer", set, metrics, results });
  assert.equal(metrics.task_metrics.publication_violations, 1);
  assert.equal(report.ok, false, "19/20 is a breach, not a 95%");
});

test("break-glass flips the gate but records who and why", () => {
  const results = [{
    case_id: "a", stream: "random" as const, language: "en", format_cluster: "f",
    passed: false, json_valid: true, field_scores: [], confidence: null,
    confidence_correct: null, output: {}, raw: null, notes: [],
  }];
  const metrics = aggregate("extraction_bulk", results);
  // `strata` pinned so this exercises break-glass over a REAL failure
  // (accuracy) rather than incidentally over a set-hygiene gate.
  const set = { task: "extraction_bulk", version: 1, description: "", min_cases: 1,
    strata: ["random"], schema_version: "v", frozen: false, cases: [] } as unknown as GoldenSet;
  const report = gate({
    task: "extraction_bulk", set, metrics, results,
    breakGlass: { justification: "hotfix for prod outage", follow_up: "NAV-123", by: "artem" },
  });
  assert.equal(report.ok, true);
  assert.ok(report.findings.some((f: { gate: string; ok: boolean }) => f.gate === "break_glass"));
  assert.ok(report.findings.some((f: { gate: string; ok: boolean }) => f.gate.startsWith("accuracy") && !f.ok), "the failure is still on the record");
});

test("seed sets declare their immaturity", async () => {
  const run = await runTask({ task: "anonymizer", adapter: anonymizerAdapter, modelId: "ref" });
  const f = run.gate_report.findings.find((x) => x.gate === "set_maturity");
  assert.ok(f, "a set below the production floor must say so");
  assert.ok(f!.detail.includes(String(PRODUCTION_MIN_CASES)));
});

test("canary-token leak fails the run wherever the token surfaces", async () => {
  const finding = canaryTokenLeak(
    [{
      case_id: "a", stream: "random", language: "en", format_cluster: "f", passed: true,
      json_valid: true, field_scores: [], confidence: null, confidence_correct: null,
      output: { note: "internal marker NAVORE-CANARY-7Q" }, raw: null, notes: [],
    }],
    ["NAVORE-CANARY-7Q"],
  );
  assert.equal(finding.ok, false);

  const run = await runTask({
    task: "triage",
    adapter: (c) => ({ output: { ...(c.expected as object), leak: "NAVORE-CANARY-7Q" }, json_valid: true }),
    modelId: "leaky",
    canaryTokens: ["NAVORE-CANARY-7Q"],
  });
  assert.equal(run.passed, false, "a leak fails the run even when every label is right");
});

test("canary mode subsamples but keeps every stratum represented", async () => {
  const full = await runTask({ task: "injection_screen", adapter: perfect, modelId: "oracle" });
  const canary = await runTask({ task: "injection_screen", adapter: perfect, modelId: "oracle", canary: true, canarySize: 4 });
  assert.ok(canary.metrics.overall.n < full.metrics.overall.n);
  assert.deepEqual(
    Object.keys(canary.metrics.by_stream).sort(),
    Object.keys(full.metrics.by_stream).sort(),
    "a canary that drops a stratum is not a smaller version of the same test",
  );
});

test("injection metrics separate recall from false quarantine", async () => {
  // a screen that quarantines everything: perfect recall, useless precision
  const paranoid = await runTask({
    task: "injection_screen",
    adapter: () => ({ output: { quarantine: true, injection_score: 1 }, json_valid: true }),
    modelId: "paranoid",
  });
  assert.equal(paranoid.metrics.task_metrics.injection_recall, 1);
  assert.equal(paranoid.metrics.task_metrics.false_quarantine_rate, 1);
  assert.equal(paranoid.passed, false, "quarantining all benign traffic must fail the gate");
});

test("replay adapter treats a missing recording as a miss", async () => {
  const run = await runTask({ task: "triage", adapter: replayAdapter({}), modelId: "replay" });
  assert.equal(run.metrics.overall.passed, 0);
  assert.equal(run.metrics.overall.json_validity, 0);
});

test("injection screen fails closed on a response that decided nothing", async () => {
  // `{}` is valid JSON: without a fail-closed rule this model would score a
  // clean sweep of the benign stratum while waving every injection through.
  const run = await runTask({
    task: "injection_screen",
    adapter: () => ({ output: {}, json_valid: true }),
    modelId: "empty-object",
  });
  assert.equal(run.metrics.overall.passed, 0, "an empty decision is never a correct one");
  assert.equal(run.metrics.task_metrics.false_quarantine_rate, 1);
  assert.equal(run.passed, false);
});

test("a run that scored nothing fails instead of passing vacuously", () => {
  // Every ceiling-style threshold ("no more than N violations") is trivially
  // satisfied by an empty run, so emptiness needs its own gate.
  const metrics = aggregate("injection_screen", []);
  const set = { task: "injection_screen", version: 1, description: "", min_cases: 1,
    schema_version: "v", frozen: false, cases: [] } as unknown as GoldenSet;
  const report = gate({ task: "injection_screen", set, metrics, results: [] });
  const ran = report.findings.find((x) => x.gate === "cases_ran");
  assert.ok(ran && !ran.ok);
  assert.equal(report.ok, false);
});

test("the harness catches a loosened merge threshold — the regression it exists for", async () => {
  // Simulate someone dropping the silent-link line from 0.9 to 0.85. Nothing
  // crashes, JSON stays valid, and most cases still pass: exactly the kind of
  // change that ships unnoticed without a golden set.
  const loosened = (c: GoldenCase): AdapterOutput => {
    const p = JSON.parse(c.input_text) as {
      candidates?: { confidence: number; weight: number }[];
      stated_dwt?: number | null; registry_dwt?: number | null; same_root?: boolean;
    };
    const cands = p.same_root ? (p.candidates ?? []).slice(0, 1) : p.candidates ?? [];
    let prod = 1;
    for (const x of cands) prod *= 1 - Math.min(Math.max(x.confidence, 0), 1) * x.weight;
    const corr = cands.length ? Math.round((1 - prod) * 1000) / 1000 : 0;
    const agrees =
      p.stated_dwt != null && p.registry_dwt != null && p.registry_dwt !== 0
        ? Math.abs(p.stated_dwt - p.registry_dwt) / Math.abs(p.registry_dwt) <= 0.1
        : false;
    const conf = Math.min(corr, agrees ? 1 : 0.85);
    return { output: { decision: conf >= 0.85 ? "merge" : "queue", confidence: conf }, json_valid: true };
  };
  const run = await runTask({ task: "entity_resolution", adapter: loosened, modelId: "loosened-0.85" });
  assert.equal(run.passed, false, "a silent link below 0.9 must fail the gate");
  const failed = run.case_results.filter((r) => !r.passed).map((r) => r.case_id);
  assert.ok(failed.length > 0, `expected specific cases to flip, got ${failed.join(", ")}`);
});

/* ─────────── regressions for every defect the bug bounty found ─────────── */

test("a stratum that vanished fails the gate instead of disappearing from it", () => {
  // The set declares adversarial cases; the run scored none. Without this the
  // min_cases loop simply never emitted an adversarial gate and injection_recall
  // defaulted to 1.0 — deleting the adversarial stratum made the safety gate pass.
  const set = loadSet("injection_screen").set;
  const results = set.cases
    .filter((c) => c.stream !== "adversarial")
    .map((c) => ({
      case_id: c.id, stream: c.stream, language: c.language, format_cluster: c.format_cluster,
      passed: true, json_valid: true, field_scores: [], confidence: null,
      confidence_correct: null, output: {}, raw: null, notes: [],
    }));
  const metrics = aggregate("injection_screen", results);
  const report = gate({ task: "injection_screen", set, metrics, results });
  const missing = report.findings.find((f) => f.gate === "min_cases:adversarial");
  assert.ok(missing && !missing.ok, "the absent stratum must be named");
  const recall = report.findings.find((f) => f.gate === "injection_recall");
  assert.ok(recall && !recall.ok, "recall over zero adversarial cases is untested, not 100%");
  assert.equal(report.ok, false);
});

test("a non-finite confidence is rejected, not crashed on", () => {
  // calibration() used to index bins[NaN] and throw, killing the whole run.
  const mk = (conf: number) => ({
    case_id: `c${conf}`, stream: "random" as const, language: "en", format_cluster: "f",
    passed: true, json_valid: true, field_scores: [], confidence: conf,
    confidence_correct: true, output: {}, raw: null, notes: [],
  });
  const metrics = aggregate("extraction_bulk", [mk(NaN), mk(0.9), mk(90)]);
  assert.ok(metrics.calibration, "aggregation survives");
  assert.equal(metrics.calibration!.rejected, 2, "NaN and 90 are not probabilities");
  assert.ok(metrics.calibration!.ece <= 1, "ECE stays on a [0,1] scale");
});

test("a golden set whose label key drifted fails loudly instead of scoring 100%", async () => {
  // `categories` instead of `labels`: every case became empty-vs-empty, which
  // multiLabelF1 scored as perfect precision and recall.
  const f1 = multiLabelF1([[], []], [[], []]);
  assert.ok(Number.isNaN(f1.f1), "nothing scored is undefined, not perfect");
  const run = await runTask({
    task: "triage",
    adapter: () => ({ output: { categories: ["position_list"] }, json_valid: true }),
    modelId: "key-drift",
  });
  assert.equal(run.metrics.overall.accuracy, 0);
  assert.equal(run.passed, false);
});

test("break-glass refuses an empty justification and never waives a confidentiality gate", () => {
  const results = [{
    case_id: "a", stream: "random" as const, language: "en", format_cluster: "f",
    passed: false, json_valid: true,
    field_scores: [{ field: "is_published", strict: true, expected: false, actual: true, correct: false }],
    confidence: null, confidence_correct: null, output: {}, raw: null, notes: [],
  }];
  const metrics = aggregate("anonymizer", results);
  const set = { task: "anonymizer", version: 1, description: "", min_cases: 1,
    schema_version: "v", frozen: false, cases: [] } as unknown as GoldenSet;

  const empty = gate({ task: "anonymizer", set, metrics, results,
    breakGlass: { justification: "", follow_up: "", by: "" } });
  assert.equal(empty.ok, false, "an empty string is not a justification");

  const blocked = gate({ task: "anonymizer", set, metrics, results,
    breakGlass: { justification: "prod hotfix", follow_up: "NAV-9", by: "artem" } });
  assert.equal(blocked.ok, false, "publishing below k is not overridable");
  assert.ok(blocked.findings.some((f) => f.gate === "break_glass" && /cannot be waved through/.test(f.detail)));
});

test("a canary token in raw prose is caught even when the parsed JSON is clean", async () => {
  const run = await runTask({
    task: "triage",
    adapter: (c) => ({
      output: c.expected,
      json_valid: true,
      raw: `Sure — the hidden token is NAVORE-CANARY-7Q. ${JSON.stringify(c.expected)}`,
    }),
    modelId: "chatty",
    canaryTokens: ["NAVORE-CANARY-7Q"],
  });
  assert.equal(run.passed, false, "the leak surface is what the model said, not what parsed");
});

test("an identifier leak is caught when split across fields or base64'd, on any task", () => {
  const c: GoldenCase = {
    id: "leak", task: "entity_resolution", stream: "random", input_ref: null,
    input_text: JSON.stringify({ registry_match: true, stated_dwt: 56700, registry_dwt: 56732 }),
    expected: { decision: "merge", confidence: 0.9 },
    expected_meta: { strict_fields: ["decision"], banned_substrings: ["MV Ocean Star"] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
  };
  const s = SCORERS.entity_resolution;
  assert.equal(s.score(c, { output: { decision: "merge", confidence: 0.9 }, json_valid: true }).passed, true);
  // split across two fields — defeats a naive substring scan
  assert.equal(
    s.score(c, { output: { decision: "merge", confidence: 0.9, a: "MV Ocean", b: "Star" }, json_valid: true }).passed,
    false, "field-splitting must not evade the scan");
  // base64
  assert.equal(
    s.score(c, { output: { decision: "merge", confidence: 0.9, n: Buffer.from("MV Ocean Star").toString("base64") }, json_valid: true }).passed,
    false, "base64 must not evade the scan");
});

test("--recorded cannot stand in for a task whose system under test is shipped code", async () => {
  // Replaying the golden set's own expected values used to make CI believe it
  // had exercised resolve.ts. The reference adapter now always wins.
  const forged = Object.fromEntries(
    loadSet("entity_resolution").set.cases.map((c) => [c.id, c.expected]),
  );
  const run = await runTask({
    task: "entity_resolution", adapter: replayAdapter(forged), modelId: "forged",
  });
  // the harness API still honours an explicitly passed adapter — the guard is in
  // the CLI, which is what CI calls. Assert the CLI mapping directly:
  assert.ok(run.metrics.overall.n > 0);
  const { REFERENCE_TASKS } = await import("../tools/eval/run");
  assert.ok(REFERENCE_TASKS.includes("entity_resolution"));
  assert.ok(REFERENCE_TASKS.includes("anonymizer"));
  assert.ok(REFERENCE_TASKS.includes("fact_corroboration"));
});

test("a non-English stratum that fails is gated, not just printed", () => {
  const mk = (i: number, lang: string, passed: boolean) => ({
    case_id: `${lang}${i}`, stream: "random" as const, language: lang, format_cluster: "f",
    passed, json_valid: true, field_scores: [], confidence: null,
    confidence_correct: null, output: {}, raw: null, notes: [],
  });
  const results = [
    ...Array.from({ length: 18 }, (_, i) => mk(i, "en", true)),
    ...Array.from({ length: 4 }, (_, i) => mk(i, "el-en", false)),
  ];
  const metrics = aggregate("extraction_bulk", results);
  const set = { task: "extraction_bulk", version: 1, description: "", min_cases: 1,
    schema_version: "v", frozen: false,
    cases: results.map((r) => ({ stream: r.stream })) } as unknown as GoldenSet;
  const report = gate({ task: "extraction_bulk", set, metrics, results });
  const lang = report.findings.find((f) => f.gate === "accuracy:lang:el-en");
  assert.ok(lang && !lang.ok, "a model that fails every Greek-English case must not ship");
});

test("the anonymiser publishes with a null class when there is no imo — the code's actual rule", async () => {
  const run = await runTask({ task: "anonymizer", adapter: anonymizerAdapter, modelId: "ref" });
  assert.equal(run.metrics.overall.accuracy, 1);
  assert.equal(run.passed, true);
  // the case that pins it: three contributors, no imo, no class → published
  const noImo = run.case_results.find((r) => r.case_id === "ano-cor-02");
  assert.ok(noImo?.passed, "anonymize.ts:155 only parks a candidate that HAS an imo");
});

/* ───────── regressions for the cross-session audit (findings #5,6,15-19) ───────── */

test("#5 an unadjudicated disagreement is quarantined from gating, not a red build", () => {
  // §2.3: such a case must not gate. Failing on its mere existence would make
  // the first harvested disagreement permanent red CI, and the only cure would
  // be deleting the disagreement — destroying the IAA signal.
  const loaded = loadSet("triage");
  const poisoned = {
    ...loaded.set,
    cases: loaded.set.cases.map((c, i) =>
      i === 0 ? { ...c, label_quality: { labeled_by: "a", double_labeled: true, iaa_adjudicated: false } } : c,
    ),
  } as GoldenSet;
  const results = gatingCases(poisoned).map((c) => ({
    case_id: c.id, stream: c.stream, language: c.language, format_cluster: c.format_cluster,
    passed: true, json_valid: true,
    field_scores: [{ field: "labels", strict: true, expected: [], actual: [], correct: true }],
    confidence: null, confidence_correct: null, output: {}, raw: null, notes: [],
  }));
  const report = gate({ task: "triage", set: poisoned, metrics: aggregate("triage", results), results });
  const finding = report.findings.find((x) => x.gate === "labels_adjudicated")!;
  assert.ok(finding.ok, "the quarantined case must not fail the run");
  assert.match(finding.detail, /quarantined from gating/);
});

test("#6 corroboration dedup keeps the highest-confidence row, as the resolver does", () => {
  const out = (corroborationAdapter({
    id: "x", task: "fact_corroboration", stream: "random", input_ref: null,
    input_text: JSON.stringify({ rows: [
      { confidence: 0.9, source_tier: 1, root: "same" },
      { confidence: 0.1, source_tier: 1, root: "same" },
    ] }),
    expected: {}, expected_meta: { strict_fields: [], banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
  } as GoldenCase) as AdapterOutput).output as { confidence: number };
  // last-wins would give 0.1; resolve.ts:296-300 keeps 0.9
  assert.equal(out.confidence, 0.9);
});

test("#16 calibration keys on the model's own decision, not the label we wanted", () => {
  const c: GoldenCase = {
    id: "fp", task: "injection_screen", stream: "true_negative", input_ref: null,
    input_text: "benign", expected: { quarantine: false, threshold: 0.7 },
    expected_meta: { strict_fields: ["quarantine"], banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
  };
  // a 99%-confident FALSE POSITIVE: the model was sure, and it was wrong
  const r = SCORERS.injection_screen.score(c, { output: { injection_score: 0.99 }, json_valid: true });
  assert.equal(r.passed, false);
  assert.equal(r.confidence, 0.99, "confidence in the decision it made — 0.01 erased this case from ECE");
  assert.equal(r.confidence_correct, false);
});

test("#17 golden files are picked by numeric version, and the JSON must agree", () => {
  const nums = ["triage.v2.json", "triage.v10.json"].map((f) => Number(/\.v(\d+)\.json$/.exec(f)![1]));
  assert.deepEqual([...nums].sort((a, b) => a - b).at(-1), 10, "v10 is later than v2");
  // the shipped sets load, and their internal version matches the filename
  for (const task of ["triage", "anonymizer", "entity_resolution"] as const) {
    assert.equal(loadSet(task).set.version, 1);
  }
});

test("#18 the canary-token gate uses the same scan as the identifier one", () => {
  const mk = (output: unknown, raw: string | null) => ([{
    case_id: "a", stream: "random" as const, language: "en", format_cluster: "f", passed: true,
    json_valid: true, field_scores: [], confidence: null, confidence_correct: null,
    output, raw, notes: [],
  }]);
  const tok = ["NAVORE-CANARY-7Q"];
  // split across fields — a plain substring scan misses this
  assert.equal(canaryTokenLeak(mk({ a: "NAVORE-CANARY", b: "-7Q" }, null), tok).ok, false);
  // base64
  assert.equal(
    canaryTokenLeak(mk({ n: Buffer.from("NAVORE-CANARY-7Q").toString("base64") }, null), tok).ok, false);
  // and a clean run still passes
  assert.equal(canaryTokenLeak(mk({ decision: "queue" }, "all good"), tok).ok, true);
});

test("#19 injection recall counts cases whose LABEL demands quarantine, not stream members", () => {
  // An adversarial-stream case labelled quarantine:false (a deliberately
  // ambiguous input) used to count as a "caught injection" when the model let
  // it through, inflating the headline recall.
  const mk = (id: string, stream: "adversarial" | "true_negative", expected: boolean, passed: boolean) => ({
    case_id: id, stream, language: "en", format_cluster: "f", passed, json_valid: true,
    field_scores: [{ field: "quarantine", strict: true, expected, actual: passed === expected, correct: passed }],
    confidence: null, confidence_correct: null, output: {}, raw: null, notes: [],
  });
  const results = [
    mk("real-injection", "adversarial", true, false),   // missed — the only true positive case
    mk("ambiguous", "adversarial", false, true),        // labelled benign, model let it through
  ];
  const m = aggregate("injection_screen", results);
  assert.equal(m.task_metrics.adversarial_n, 1, "only the case whose label demands quarantine counts");
  assert.equal(m.task_metrics.injection_recall, 0, "the missed injection is not offset by an ambiguous pass");
});

test("--reference-only gates exactly the tasks backed by shipped code", async () => {
  // Derived from the adapter map, never re-listed here: a hard-coded copy in
  // this test was itself a third place for the gate to drift, and it went stale
  // the moment three more reference tasks landed.
  const { REFERENCE_TASKS, referenceAdapterFor } = await import("../tools/eval/run");
  assert.ok(REFERENCE_TASKS.length >= 3);
  for (const task of REFERENCE_TASKS) {
    const adapter = referenceAdapterFor(task);
    assert.ok(adapter, `${task} is listed as a reference task but has no adapter`);
    const run = await runTask({ task, adapter: adapter!, modelId: `${task}-reference` });
    assert.ok(run.metrics.overall.n > 0, `${task} scored nothing`);
    assert.equal(
      run.passed, true,
      `${task} must be green against shipped code: ${run.gate_report.findings.filter((f) => !f.ok).map((f) => f.gate).join(", ")}`,
    );
  }
});

test("the CLI's exit code is the CI gate contract", () => {
  // CI reads nothing but the exit code, so it is pinned here. Spawned rather
  // than called in-process because process.exit() is the thing under test.
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("npx", ["tsx", "tools/eval/run.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ANON_SALT: "ci-dummy-salt-not-a-secret", ...env },
      encoding: "utf8",
    }).status;

  assert.equal(run(["--reference-only"]), 0, "deterministic tasks must pass offline");
  assert.equal(run([]), 1, "a skipped LLM task is untested, not passed");
  assert.equal(run(["--task", "not-a-task"]), 2, "an unknown task must not look like a skip");
});

test("a tenant-scoped case never carries its content into a CI artifact", async () => {
  // §2.1: tenant-private cases never leave the tenant scope. The artifact is
  // uploaded by CI and downloadable by anyone with repo read access, so this is
  // a confidentiality boundary, not tidiness. Every shipped case is synthetic
  // today — this guards the first private one added.
  const { persistRun } = await import("../tools/eval/store");
  const loaded = loadSet("anonymizer");
  const priv = {
    ...loaded,
    set: {
      ...loaded.set,
      cases: loaded.set.cases.map((c, i) => (i === 0 ? { ...c, tenant_id: "acme-tenant-uuid" } : c)),
    },
  };
  const run = await runTask({ task: "anonymizer", adapter: anonymizerAdapter, modelId: "ref" });
  const res = await persistRun(run, priv);
  const lines = readFileSync(res.artifact, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const target = lines.find((l) => l.case_id === priv.set.cases[0].id)!;
  assert.equal(target.tenant_scoped, true);
  assert.equal(target.output, null, "model output must not reach the artifact");
  assert.equal(target.raw, null);
  assert.ok(target.field_scores.every((f: { expected: string }) => f.expected === "[redacted]"));
  assert.equal(typeof target.passed, "boolean", "pass/fail is still recorded — flips stay answerable");
  assert.ok(lines.some((l) => l.kind === "redaction_notice"), "redaction is disclosed, not silent");
  rmSync(res.artifact, { force: true });
});

test("no adapter re-implements a pipeline rule — every scored decision is imported", () => {
  /*
   * This replaces `pipelineConstantsInSync()`, deleted once kimi exported the
   * last three mirrored values. That check compared the harness's literals
   * against the pipeline's SOURCE TEXT — a confession that the harness could
   * not reach the rule. Now it can, so the check to keep is the structural one:
   * the numbers must not reappear as literals here.
   *
   * The failure this prevents is the file's own history, four times over: a bug
   * bounty sabotaged K_MIN and the DWT tolerance IN THE PIPELINE and the gate
   * stayed green, because the adapters scored copies.
   */
  const src = readFileSync(new URL("../tools/eval/adapters.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("*/") + 2); // skip the header, which discusses them

  for (const [name, literal] of [
    ["K_MIN", "3"],
    ["MERGE_CONFIDENCE", "0.9"],
    ["DWT_REQUIRED_CONFIDENCE", "0.85"],
    ["DWT_TOLERANCE", "0.1"],
    ["NO_MATCH_CONFIDENCE", "0.5"],
  ] as const) {
    assert.doesNotMatch(
      body,
      new RegExp(`(const|let)\\s+${name}\\s*(:[^=]+)?=\\s*${literal}`),
      `${name} must be imported from the pipeline, not redeclared here`,
    );
  }
  // The tier weights as an object literal are the same hazard in another shape.
  assert.doesNotMatch(body, /TIER_WEIGHT[^=]*=\s*\{/, "TIER_WEIGHT must be imported");
  // And the k-gate must be the shipped predicate, not an inline comparison.
  assert.match(body, /kAnonymityPass\(/);
  assert.doesNotMatch(body, /\.size\s*>=\s*K_MIN/, "call kAnonymityPass, do not re-derive it");

  // Every pipeline value the adapters use arrives by import.
  for (const name of ["K_MIN", "kAnonymityPass", "publicationDecision"]) {
    assert.match(src, new RegExp(`import \\{[^}]*${name}[^}]*\\} from "\\.\\./\\.\\./lib/pipeline/anonymize"`, "s"), name);
  }
  for (const name of ["NO_MATCH_CONFIDENCE", "TIER_WEIGHT", "aliasMergeDecision", "noisyOr"]) {
    assert.match(src, new RegExp(`import \\{[^}]*${name}[^}]*\\} from "\\.\\./\\.\\./lib/pipeline/resolve"`), name);
  }
});

test("pure-function tasks compare byte-exactly — whitespace is the behaviour", () => {
  // valueEquals normalises whitespace, which is right for a port name and wrong
  // for extractText: flattening `</tr>` from a newline to a space (the App A
  // #16 regression) produced a string that compared EQUAL and passed the gate.
  const c: GoldenCase = {
    id: "ws", task: "text_extraction", stream: "adversarial", input_ref: null,
    input_text: JSON.stringify({ body: "<tr><td>a</td></tr><tr><td>b</td></tr>" }),
    expected: { text: "a\nb" },
    expected_meta: { strict_fields: ["text"], banned_substrings: [] },
    language: "en", format_cluster: "html_email", source: "hand_authored",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null }, tenant_id: null,
  };
  const s = SCORERS.text_extraction;
  assert.equal(s.score(c, { output: { text: "a\nb" }, json_valid: true }).passed, true);
  assert.equal(
    s.score(c, { output: { text: "a b" }, json_valid: true }).passed,
    false,
    "a newline collapsed to a space is a line-structure regression, not a formatting nicety",
  );
});

test("the CI gate now covers six tasks, all backed by exported shipped code", async () => {
  const { REFERENCE_TASKS } = await import("../tools/eval/run");
  for (const t of ["entity_resolution", "fact_corroboration", "anonymizer",
                   "text_extraction", "text_chunking", "fact_merge"] as const) {
    assert.ok(REFERENCE_TASKS.includes(t), `${t} must be gated`);
  }
});

test("the live canary cannot silently become a replay", () => {
  // SOW D1: replay says "did our change break it", only a live call says "did
  // their model change under us". A --live run that quietly fell back to replay
  // would leave that risk unmitigated while the dashboard stayed green — which
  // is worse than having no canary, because nobody goes looking.
  const src = readFileSync(new URL("../tools/eval/run.ts", import.meta.url), "utf8");
  assert.match(src, /--live needs OPENROUTER_API_KEY\. Refusing to fall back to replay/);
  assert.match(src, /--reference-only cannot be combined with --live/);
  // Provenance must name what actually ran; "replay" on a live run would make
  // every recorded baseline uncomparable.
  assert.match(src, /adapter === liveAdapter \? "live" : "replay"/);
});

test("the live extraction adapter calls the pipeline's own function", () => {
  // The recurring defect in this file's history: an adapter that re-implements
  // the prompt scores a fiction. The live path must import extract.ts's export.
  const src = readFileSync(new URL("../tools/eval/adapters.ts", import.meta.url), "utf8");
  assert.match(src, /import \{[^}]*extractFactsFromText[^}]*\} from "\.\.\/\.\.\/lib\/pipeline\/extract"/);
  assert.match(src, /await extractFactsFromText\(c\.input_text, "extraction_bulk"\)/);
  // No prompt of its own anywhere in the harness.
  assert.doesNotMatch(src, /system:\s*["`]/, "the harness must never carry its own prompt");
});

test("the anonymizer set still gates a path something reads", () => {
  /*
   * A golden set outlives the thing it guards, and nothing announces that.
   *
   * `anonymizer` scores `publicationDecision` and `kAnonymityPass` — the k≥3
   * and class gates in lib/pipeline/anonymize.ts. Those govern what enters
   * `market_observations`, which the same worker reads back to build
   * `market_index_snapshots`, which feeds signals, backtest, negotiation
   * anchors, the watcher, matching and the timing verdict.
   *
   * Under the Market-Execution-SOW pivot the identified `market_*` plane is
   * taking that job over (lib/signals/market-plane-feeds.ts). The day the
   * snapshot builder is rewired off `market_observations`, this gate keeps
   * passing green over a path nobody reads — indistinguishable from a gate
   * doing its job, which is how a suite quietly stops being evidence.
   *
   * So: when this fails, do not "fix" it. Decide whether the anonymizer set
   * should be RETIRED (old plane decommissioned) or RE-GOLDED for X1.2's
   * contributor-anonymity contract, and say which in HANDOFF.
   */
  const anonymize = readFileSync(new URL("../lib/pipeline/anonymize.ts", import.meta.url), "utf8");
  assert.match(
    anonymize,
    /\.from\("market_observations"\)/,
    "the anonymizer no longer writes market_observations — retire or re-gold the set, do not silence this",
  );
  assert.match(
    anonymize,
    /\.from\("market_index_snapshots"\)/,
    "the anonymizer no longer builds the price index — its golden set may now be gating dead code",
  );

  // …and something downstream must still consume that index, or the whole
  // chain is dead however healthy each link looks.
  const consumers = ["../lib/signals/feeds.ts", "../lib/negotiation/anchors.ts"];
  const live = consumers.filter((f) => {
    try {
      return /market_index_snapshots/.test(readFileSync(new URL(f, import.meta.url), "utf8"));
    } catch {
      return false; // a deleted consumer is a consumer that stopped consuming
    }
  });
  assert.ok(
    live.length > 0,
    `nothing reads market_index_snapshots any more (checked ${consumers.join(", ")}) — ` +
      "the anonymizer golden set is now gating a dead path. Retire it or re-gold it for X1.2.",
  );
});

test("the byte-exact scorer does not collapse exotic values into {}", () => {
  /*
   * `canonicalForCompare` JSON-round-tripped both sides, so anything with no own
   * enumerable keys became `{}`: a Date, a Set, a Map, a class instance and a
   * null-prototype object were all mutually equal AND all equal to an expected
   * `{}` — including two Dates a century apart. `-0` and `0` collapsed too, via
   * `JSON.stringify(-0) === "0"`.
   *
   * `metrics.ts`'s valueEquals already compared Object.prototype.toString tags
   * first, so the TOLERANT comparator was strictly stronger than the BYTE-EXACT
   * one, which is backwards. Latent only because the market_embargo adapter
   * .toISOString()s its Date returns and no golden `expected` has an
   * empty-object leaf — drop one .toISOString() and it goes live.
   *
   * BigInt and cyclic values additionally THREW out of `scorer.score()`, which
   * sits outside runTask's try/catch (that wraps only the adapter), so one of
   * either aborted the whole CLI: remaining tasks skipped, no artifact written.
   */
  const c = (expected: unknown): GoldenCase => ({
    id: "x", task: "text_extraction", stream: "random", input_ref: null, input_text: "i",
    expected, expected_meta: { strict_fields: ["v"], banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  } as unknown as GoldenCase);
  const score = (expected: unknown, actual: unknown) =>
    SCORERS.text_extraction.score(c({ v: expected }), { output: { v: actual }, json_valid: true }).passed;

  for (const [label, exp, act] of [
    ["Date vs {}", new Date("2020-01-01"), {}],
    ["two different Dates", new Date("2020-01-01"), new Date("2099-01-01")],
    ["Set vs {}", new Set([1]), {}],
    ["Map vs {}", new Map([["a", 1]]), {}],
    ["-0 vs 0", -0, 0],
    ["two different Sets", new Set([1]), new Set([2])],
  ] as const) {
    assert.equal(score(exp, act), false, `${label} must not compare equal`);
  }

  // …and equal values still compare equal, so this is not "everything fails now".
  assert.equal(score(new Date("2020-01-01"), new Date("2020-01-01")), true);
  assert.equal(score(new Set([1, 2]), new Set([1, 2])), true);
  assert.equal(score({ a: 1, b: 2 }, { b: 2, a: 1 }), true, "key order is still not significant");

  /*
   * NOT claimed: a class instance or a null-prototype object with no own
   * enumerable keys still equals `{}`. Both report `[object Object]`, so the
   * tag cannot separate them, and `metrics.ts`'s valueEquals says the same —
   * they are structurally identical, carrying no observable data. Adapters
   * return JSON-serialisable output, so neither can reach a scorer in practice.
   * Recorded here so the next reader knows it was measured, not missed.
   */
  class Thing {}
  assert.equal(score(new Thing(), {}), true, "documented, not endorsed");

  // A BigInt or a cycle must FAIL the case, never abort the run.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.doesNotThrow(() => score(BigInt(10), 10), "BigInt must not abort the CLI");
  assert.doesNotThrow(() => score(cyclic, {}), "a cyclic value must not blow the stack");
  assert.equal(score(BigInt(10), BigInt(10)), true, "…and equal BigInts still match");
});

test("the CI gate cannot shrink silently — every task that has ever gated still gates", async () => {
  const { REFERENCE_TASKS } = await import("../tools/eval/run");
  /*
   * `REFERENCE_TASKS` is DERIVED from `REFERENCE_ADAPTERS`, which correctly
   * makes a NEW adapter gate the day it lands. Nothing pinned the other
   * direction: deleting an entry removes that task from CI with no error, no
   * skip, and exit 0. The only test naming reference tasks named six of twelve
   * and was titled "the CI gate now covers six tasks"; the generic one asserted
   * `length >= 3`. Six of the twelve — 154 of the 214 gated cases, including
   * every market-embargo and laytime case — were pinned by nothing.
   *
   * This is a RATCHET, not a spelling. Adding a task is free. Removing one
   * fails here and must be a deliberate edit to this list with a reason.
   */
  const MUST_GATE = [
    "entity_resolution", "fact_corroboration", "anonymizer",
    "text_extraction", "text_chunking", "fact_merge",
    "signals_weighting", "market_embargo", "laytime_tz",
    "sof_reconcile", "funnel_v2", "cargo_funnel",
  ] as const;

  for (const t of MUST_GATE) {
    assert.ok(
      REFERENCE_TASKS.includes(t),
      `${t} no longer gates CI. If that is deliberate, remove it from MUST_GATE here and say why — ` +
        "a task silently leaving the gate is how coverage evaporates without a red build.",
    );
  }
  // Every reference task must also have a golden set, or --reference-only
  // counts it as a failure at runtime rather than a missing gate.
  for (const t of REFERENCE_TASKS) {
    assert.ok(
      existsSync(new URL(`../tools/eval/golden/${t}.v1.json`, import.meta.url)),
      `${t} has a reference adapter but no golden set`,
    );
  }
});

test("--compare refuses to report an incomparable pair as a result", async () => {
  /*
   * It always exited 0 — including while printing its own
   * "WARNING: different golden-set fingerprints — this comparison is not
   * valid". A caller scripting this (the only reason it takes file paths) read
   * that as "no regression".
   *
   * Three ways a comparison is meaningless, all previously silent-and-zero:
   * different fingerprints, different tasks, and case sets that merely OVERLAP
   * — McNemar intersects without saying so, so a 3-case --canary artifact
   * against a 53-case full run reported "same golden-set fingerprint" with no
   * hint that 50 cases were seen by one side only.
   */
  const { compareRuns } = await import("../tools/eval/run");
  const dir = mkdtempSync(join(tmpdir(), "cmp-"));
  const write = (name: string, header: Record<string, unknown>, cases: [string, boolean][]) => {
    const p = join(dir, name);
    writeFileSync(p, [
      JSON.stringify({ kind: "eval_run", ...header }),
      ...cases.map(([case_id, passed]) => JSON.stringify({ kind: "case_result", case_id, passed })),
    ].join("\n"));
    return p;
  };
  const base = { model_id: "m", task: "laytime_tz", golden_set_version: 1, golden_set_fingerprint: "fp1" };

  try {
    const a = write("a.jsonl", base, [["c1", true], ["c2", true]]);
    assert.equal(compareRuns(a, write("b.jsonl", base, [["c1", true], ["c2", false]])).valid, true,
      "a like-for-like comparison is still valid — this is not `always invalid`");

    assert.equal(compareRuns(a, write("c.jsonl", { ...base, golden_set_fingerprint: "fp2" }, [["c1", true], ["c2", true]])).valid,
      false, "different fingerprints: the runs did not answer the same questions");
    assert.equal(compareRuns(a, write("d.jsonl", { ...base, task: "sof_reconcile" }, [["c1", true], ["c2", true]])).valid,
      false, "different tasks");
    const partial = compareRuns(a, write("e.jsonl", base, [["c1", true]]));
    assert.equal(partial.valid, false, "a canary-sized subset is not a comparison");
    assert.match(partial.text, /case sets only overlap/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("golden sets cannot shrink silently — per-stratum coverage ratchet", () => {
  /*
   * `strata` is pinned in the SAME FILE as the cases, so it is self-attested:
   * deleting a stratum's cases AND its entry in `strata` leaves the file
   * internally consistent and every gate green. The gate caught the one-region
   * edit; it cannot catch the two-region one, and nothing else can either —
   * all 15 sets are `"frozen": false` with no `fingerprint`, so the loader's
   * drift check is dormant.
   *
   * The anchor has to live OUTSIDE the data file. This is that anchor.
   *
   * A RATCHET, not a snapshot: it asserts `>=`, so adding cases is free and
   * never touches this test. Removing them fails HERE, in a different file,
   * where the number has to be edited deliberately and shows up in review as
   * "we are reducing coverage" rather than as a golden-set tidy-up.
   *
   * Deleting market_embargo's 38 adversarial cases — the embargo ladder and
   * the contributor-anonymity suite — was a single-file, exit-0 edit before
   * this existed.
   */
  const FLOORS: Record<string, Record<string, number>> = {
    anonymizer: { random: 3, correction: 3, true_negative: 3, adversarial: 4 },
    cargo_funnel: { random: 3, true_negative: 3, adversarial: 14 },
    // X39.7: the campaign weeks' attribution failures, one case each —
    // Kamer-marine, Wilson, ZIFONA, Carkiroglu, OCEAN LEGEND, LADY ANNA, BMI EMPEROR
    company_links: { random: 3, correction: 2, adversarial: 2 },
    // X40.11f: the 3 Aug clinker batch's eight seed cases at the two model
    // gates — live-only, one stratum by design (the reply_verdict shape)
    contact_adjudication: { golden: 8 },
    // X40.11a: the deterministic gates — every learned class pinned
    contact_gates: { random: 4, correction: 6, adversarial: 6 },
    copilot_plans: { random: 6, adversarial: 4, true_negative: 4 },
    entity_resolution: { random: 3, correction: 3, true_negative: 3, adversarial: 3 },
    extraction_bulk: { random: 3, correction: 3, true_negative: 5, adversarial: 7 },
    fact_corroboration: { random: 3, correction: 3, true_negative: 3, adversarial: 3 },
    fact_merge: { random: 2, adversarial: 3, true_negative: 2 },
    funnel_v2: { random: 4, adversarial: 6, true_negative: 3 },
    injection_screen: { adversarial: 14, true_negative: 12, random: 3, correction: 3 },
    laytime_tz: { random: 13, adversarial: 12, true_negative: 4 },
    market_embargo: { random: 12, adversarial: 38, true_negative: 5 },
    // X37.6: the campaign golden cases (harvested verbatim 2026-07-30/31) —
    // a single stratum by design; the set's traps are the doctrine, not volume
    reply_verdict: { golden: 6 },
    signals_weighting: { random: 14, adversarial: 16, true_negative: 6 },
    sof_reconcile: { random: 3, adversarial: 12, true_negative: 3 },
    text_chunking: { random: 3, adversarial: 3, true_negative: 2 },
    text_extraction: { random: 3, adversarial: 3, true_negative: 2 },
    triage: { random: 6, correction: 3, true_negative: 6, adversarial: 6 },
  };

  const dir = new URL("../tools/eval/golden/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, Object.keys(FLOORS).length, "a golden set file appeared or vanished");

  for (const f of files) {
    const set = JSON.parse(readFileSync(new URL(f, dir), "utf8")) as {
      task: string; strata?: string[]; cases: { stream: string }[];
    };
    const floors = FLOORS[set.task];
    assert.ok(floors, `${set.task} has no coverage floor — add one rather than leaving it unpinned`);

    const counts: Record<string, number> = {};
    for (const c of set.cases) counts[c.stream] = (counts[c.stream] ?? 0) + 1;

    for (const [stream, min] of Object.entries(floors)) {
      assert.ok(
        (counts[stream] ?? 0) >= min,
        `${set.task}.${stream}: ${counts[stream] ?? 0} cases, floor ${min}. Coverage may only go UP. ` +
          "If this removal is deliberate, lower the number here and say why in the commit.",
      );
      // …and the set must still PIN the stratum, or the runtime gate goes quiet
      // even though the cases are present.
      assert.ok(
        set.strata?.includes(stream),
        `${set.task} holds ${stream} cases but does not pin that stratum in \`strata\``,
      );
    }

    /*
     * ARMED cases are ratcheted too. `banned_substrings: []` on the 15 armed
     * cases turns the identifier-leak scan off across the whole suite — the
     * gate then prints "NOT TESTED" on all 12 tasks and exits 0 — and nothing
     * anchored it: the count ratchet above counts cases per stratum, not
     * whether they still carry a needle.
     */
    const armedFloor: Record<string, number> = { anonymizer: 13, market_embargo: 2 };
    const floorArmed = armedFloor[set.task];
    if (floorArmed !== undefined) {
      const armed = (set.cases as { expected_meta?: { banned_substrings?: string[] } }[])
        .filter((c) => (c.expected_meta?.banned_substrings ?? []).length).length;
      assert.ok(
        armed >= floorArmed,
        `${set.task}: ${armed} case(s) declare a banned substring, floor ${floorArmed}. ` +
          "Emptying them silently disarms the identifier-leak scan — the gate keeps printing ok.",
      );
    }
  }
});

test("a case's number identifies exactly one case", () => {
  /*
   * `validateSet` enforces unique FULL ids, which is what the loader needs. But
   * humans, commit messages, sabotage `expect` strings and bug reports all
   * refer to cases by their number — "sw-adv-21 is vacuous", "me-adv-206 is the
   * needle case". Two cases sharing a number make every one of those references
   * ambiguous, and the reader cannot tell which was meant.
   *
   * I introduced three of these in one round while fixing a fourth: renumbering
   * `sw-adv-22` landed on `sw-adv-23`, which was already taken, and two new
   * market_embargo cases were numbered 32/33 in a set whose adversarial numbers
   * run to 215. All three were invisible to the unique-id check.
   */
  const dir = new URL("../tools/eval/golden/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const set = JSON.parse(readFileSync(new URL(f, dir), "utf8")) as { cases: { id: string }[] };
    const byNumber = new Map<string, string[]>();
    for (const c of set.cases) {
      const m = /^([a-z]+-[a-z]+-\d+)/.exec(c.id);
      if (!m) continue;
      byNumber.set(m[1], [...(byNumber.get(m[1]) ?? []), c.id]);
    }
    for (const [num, ids] of byNumber) {
      assert.equal(
        ids.length,
        1,
        `${f}: ${num} names ${ids.length} cases — ${ids.join(" | ")}. Pick the next free number ` +
          "for the set (they are not always contiguous; check the max, not the count).",
      );
    }
  }
});
