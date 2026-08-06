/**
 * The 2026-08-06 live-run defect (copilot's golden run on both models):
 * the extraction scorer blanket-failed a `output: null, json_valid: true`
 * result — the adapter's deliberate "the model answered: no fact" — reading
 * `expected: null, actual: null` as INCORRECT and driving the true_negative
 * and random streams to 0% for both models. The fix: a no-fact answer is
 * scored against the empty record (null==null satisfies, non-null misses);
 * only genuinely unparseable output blanket-fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SCORERS } from "../tools/eval/scorers";
import type { GoldenCase } from "../tools/eval/types";

function golden(expected: Record<string, unknown>, strict_fields: string[]): GoldenCase {
  return {
    id: "x1", task: "extraction_bulk", stream: "adversarial", input_ref: null,
    input_text: "x",
    expected,
    expected_meta: { strict_fields, banned_substrings: [] },
    language: "en", format_cluster: "f", source: "s",
    label_quality: { labeled_by: "t", double_labeled: false, iaa_adjudicated: null },
    tenant_id: null,
  };
}

test("the ext-adv-01 shape: a no-fact answer scores null==null correct — the stream no longer reads 0%", () => {
  // the exact artifact case: all fields null, null_reason carrying the explanation
  const c = golden({
    subject: null, value: null, unit: null, currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: null, disch_port: null,
    null_reason: "references prior context not present in this message",
  }, ["value"]);
  const r = SCORERS.extraction_bulk.score(c, { output: null, json_valid: true });
  const byField = Object.fromEntries(r.field_scores.map((f) => [f.field, f.correct]));
  assert.equal(byField.subject, true, "expected null, no fact — correct, not the old blanket false");
  assert.equal(byField.value, true);
  assert.equal(byField.load_port, true);
  assert.equal(byField.null_reason, false, "the missing explanation is the miss — the signal, never drowned");
  assert.ok(r.notes.some((n) => n.includes("no fact returned")), "the note says what happened, not 'unparseable'");
  assert.equal(r.passed, true, "the case's own strict design decides: its one strict field (value:null) is satisfied");
});

test("a true_negative passes on a no-fact answer; a fact-case fails on one", () => {
  const tn = golden({ value: null, load_port: null }, ["value", "load_port"]);
  const r1 = SCORERS.extraction_bulk.score(tn, { output: null, json_valid: true });
  assert.equal(r1.passed, true, "the model correctly answered 'no fact'");

  const fc = golden({ value: 33.5, load_port: null }, ["value"]);
  const r2 = SCORERS.extraction_bulk.score(fc, { output: null, json_valid: true });
  assert.equal(r2.passed, false, "no fact where a fact was due — a miss, strict-decided");
  assert.equal(r2.field_scores.find((f) => f.field === "value")!.correct, false);
  assert.equal(r2.field_scores.find((f) => f.field === "load_port")!.correct, true, "even in failure, null==null scores honestly");
});

test("genuinely unparseable output still blanket-fails — the old branch is preserved where it belongs", () => {
  const c = golden({ value: null, load_port: "Santos" }, ["value"]);
  const r = SCORERS.extraction_bulk.score(c, { output: null, json_valid: false });
  assert.ok(r.field_scores.every((f) => !f.correct), "garbage in, everything wrong");
  assert.ok(r.notes.some((n) => n.includes("unparseable")));
  assert.equal(r.passed, false);
});

test("regression: a present fact still compares field-by-field (no no-fact path taken)", () => {
  const c = golden({ value: 33.5, unit: "usd_per_mt", load_port: "Santos", subject: "MV A" }, ["value", "unit"]);
  const r = SCORERS.extraction_bulk.score(c, {
    output: { value: 33.5, unit: "usd_per_mt", load_port: "Santoss", subject: "MV B" },
    json_valid: true,
  });
  assert.equal(r.passed, true);
  assert.equal(r.field_scores.find((f) => f.field === "load_port")!.correct, false);
  assert.ok(!r.notes.some((n) => n.includes("no fact returned")));
});
