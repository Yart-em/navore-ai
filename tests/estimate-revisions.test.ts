import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyEdit, diffInputs, teachableEdits } from "../lib/estimates/classify";
import { verifyNumbers } from "../lib/chat/reply";

// ---------------------------------------------------------------------------
// Edit classification — what an edit is allowed to teach
// ---------------------------------------------------------------------------

test("each field family classifies to the thing it actually teaches", () => {
  const cases = [
    ["dwt", "vessel_correction"],
    ["speed_laden_kn", "vessel_correction"],
    ["bunker_price_usd", "market_correction"],
    ["freight_rate_usd_mt", "market_correction"],
    ["bunkering", "preference"],
    ["load_port", "source_correction"],
    ["laycan_from", "source_correction"],
  ] as const;
  for (const [field, want] of cases) {
    const c = classifyEdit({ field, from: 1, to: 2 });
    assert.equal(c.edit_class, want, `${field} classified as ${c.edit_class}`);
    assert.equal(c.confident, true);
  }
});

test("a declared what-if is a SCENARIO and teaches nothing", () => {
  // The distinction that matters: "what if bunkers were 700" read as a
  // correction says our bunker price was wrong, and poisons the priors.
  const c = classifyEdit(
    { field: "bunker_price_usd", from: 620, to: 700 },
    { scenarioFields: ["bunker_price_usd"] },
  );
  assert.equal(c.edit_class, "scenario");
  assert.deepEqual(teachableEdits([c], true), [], "a scenario is never teachable");
});

test("a whole-revision what-if marks every field scenario", () => {
  const edits = [
    classifyEdit({ field: "bunker_price_usd", from: 620, to: 700 }, { wholeRevisionIsScenario: true }),
    classifyEdit({ field: "dwt", from: 56000, to: 63000 }, { wholeRevisionIsScenario: true }),
  ];
  assert.ok(edits.every((e) => e.edit_class === "scenario"));
  assert.deepEqual(teachableEdits(edits, true), []);
});

test("an unknown field defaults to the NARROWEST class, and says it is unsure", () => {
  // A wrong source_correction costs one source's score; a wrong
  // market_correction moves a cell that prices other desks' deals.
  const c = classifyEdit({ field: "some_new_field", from: 1, to: 2 });
  assert.equal(c.edit_class, "source_correction");
  assert.equal(c.confident, false);
  assert.match(c.reason, /confirm on the card/);
});

test("nothing is teachable until the desk confirms", () => {
  const c = classifyEdit({ field: "load_port", from: "BRSSZ", to: "BRIGI" });
  assert.deepEqual(teachableEdits([c], false), [], "unconfirmed edits teach nothing");
  assert.equal(teachableEdits([c], true).length, 1);
});

test("an unconfident classification is excluded even once confirmed", () => {
  const c = classifyEdit({ field: "mystery", from: 1, to: 2 });
  assert.deepEqual(teachableEdits([c], true), [], "a guess must not become ground truth");
});

// ---------------------------------------------------------------------------
// Diffing — key order is not a change
// ---------------------------------------------------------------------------

test("reordered keys are not an edit", () => {
  const a = { terms: { shinc: true, cranes: 4 }, load_port: "BRSSZ" };
  const b = { load_port: "BRSSZ", terms: { cranes: 4, shinc: true } };
  assert.deepEqual(diffInputs(a, b), [], "structural equality, not JSON string equality");
});

test("real changes, additions and removals are all caught", () => {
  const edits = diffInputs(
    { load_port: "BRSSZ", dwt: 56000, gone: 1 },
    { load_port: "BRIGI", dwt: 56000, added: 2 },
  );
  const fields = edits.map((e) => e.field).sort();
  assert.deepEqual(fields, ["added", "gone", "load_port"]);
  assert.equal(edits.find((e) => e.field === "gone")!.to, null);
});

test("diff order is stable regardless of key order", () => {
  const one = diffInputs({ b: 1, a: 1 }, { b: 2, a: 2 }).map((e) => e.field);
  const two = diffInputs({ a: 1, b: 1 }, { a: 2, b: 2 }).map((e) => e.field);
  assert.deepEqual(one, two);
  assert.deepEqual(one, ["a", "b"]);
});

// ---------------------------------------------------------------------------
// Assistant reply — the model's numbers are checked, not trusted
// ---------------------------------------------------------------------------

test("a figure absent from the context is reported as fabricated", () => {
  const context = "breakeven:14000 (sourced) · cell:14500 as of 2026-07-26";
  assert.deepEqual(verifyNumbers("Counter at 14500 against their 14000.", context), []);
  assert.deepEqual(
    verifyNumbers("I'd counter at 16250.", context),
    ["16250"],
    "16250 exists nowhere in the window",
  );
});

test("comma formatting does not make a real number look invented", () => {
  assert.deepEqual(verifyNumbers("Counter at 14,500.", "cell:14500 level"), []);
});

test("small counting words are not flagged as figures", () => {
  // "3 candidates" is a count, not a claim about money; flagging it would bury
  // the real signal.
  assert.deepEqual(verifyNumbers("There are 3 options and 2 gaps.", "no numbers here"), []);
});

test("a decimal is checked even when small", () => {
  assert.deepEqual(
    verifyNumbers("She does 12.5 kn.", "no speeds in context"),
    ["12.5"],
    "a decimal is a measurement, not a count",
  );
});

test("verification is exact, not substring", () => {
  // 145 must not be certified by 14500 sitting in the context.
  assert.deepEqual(verifyNumbers("Try 145 per mt.", "cell:14500"), ["145"]);
});
