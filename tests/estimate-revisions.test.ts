import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyEdit, diffInputs, overlappingFieldNames, teachableEdits,
} from "../lib/estimates/classify";
import { appendRevision, parseRevisionAction } from "../lib/estimates/revisions";
import { fakeSupabase } from "./fake-supabase";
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

// ---------------------------------------------------------------------------
// The taxonomy against the shape the card ACTUALLY sends (voyage-v2)
//
// Every test above this line used v1 field names. That is precisely why the
// feature could ship dead: the Estimate Card writes `EstimateInput`, whose top
// level is nine opaque keys (meta, v, m, rows, b, c, t, x, e), the diff emitted
// only those, and so every real correction classified as an unrecognised field
// — unconfident, therefore never teachable. Green tests, no learning loop.
// ---------------------------------------------------------------------------

/** A minimal but structurally real v2 blob. */
const v2 = () => ({
  meta: { name: "Santos RC", vessel: "MV ALPHA", seat: "owner", trip: "tct", dely: "dop",
          delyPort: "BRSSZ", redelPort: "CNSHA" },
  v: { dwt: 63000, draftDes: 13.3, tpc: 62, grain: 2800000, sf: 48, constants: 400, fw: 300, rob: 200 },
  flags: { v: { value: 63000, source: "sourced" } } as Record<string, unknown>,
  m: { balKnF: 12.5, balFoF: 22, ladKnF: 12, ladFoF: 26, portWorkFo: 5, portIdleFo: 2 },
  rows: [{ port: "BRSSZ", fn: "load" }, { port: "CNSHA", fn: "disch" }],
  b: { pFo: 620, pMgo: 890 },
  c: { qty: 60000, basis: "per_mt", freight: 24.5, lumpsum: 0, addcom: 3.75, brokerage: 1.25, ftax: 0 },
  t: { hire: 14500, bonus: 0, acHire: 5, cve: 1500, ilohc: 0, surveys: 0, insDay: 0, wxr: 0,
       misc: 0, opexOwner: 0, altTce: 13000, bankDays: 0, recvPct: 100 },
  x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
  e: { eua: 80, eurUsd: 1.08, uplift: 0, ghgi: 0, ghgTarget: 0, fuelEuPool: 0 },
});

const editV2 = (mutate: (b: ReturnType<typeof v2>) => void) => {
  const before = v2();
  const after = v2();
  mutate(after);
  return diffInputs(before, after);
};

test("a v2 vessel correction is recognised as one, and is teachable", () => {
  const edits = editV2((b) => { b.v.dwt = 56000; });
  assert.deepEqual(edits.map((e) => e.field), ["v.dwt"], "the diff must reach the LEAF, not stop at `v`");
  const c = edits.map((e) => classifyEdit(e));
  assert.equal(c[0].edit_class, "vessel_correction");
  assert.equal(c[0].confident, true);
  assert.equal(teachableEdits(c, true).length, 1, "a confirmed vessel correction must teach");
});

test("every v2 section classifies confidently — no section is a guess", () => {
  const cases: [(b: ReturnType<typeof v2>) => void, string, string][] = [
    [(b) => { b.b.pFo = 700; }, "b.pFo", "market_correction"],
    [(b) => { b.t.hire = 16000; }, "t.hire", "market_correction"],
    [(b) => { b.c.freight = 26; }, "c.freight", "market_correction"],
    [(b) => { b.c.qty = 55000; }, "c.qty", "source_correction"],
    [(b) => { b.c.addcom = 2.5; }, "c.addcom", "source_correction"],
    [(b) => { b.meta.delyPort = "BRIGI"; }, "meta.delyPort", "source_correction"],
    // `rows` is a whole SECTION, so it classifies but must not be trusted —
    // see "a whole section is a guess, however the diff reached it".
    [(b) => { b.c.addcom = 2.5; }, "c.addcom", "source_correction"],
    [(b) => { b.m.ladKnF = 13; }, "m.ladKnF", "vessel_correction"],
    [(b) => { b.v.sf = 45; }, "v.sf", "source_correction"],
    [(b) => { b.e.eua = 95; }, "e.eua", "market_correction"],
    [(b) => { b.x.warAp = 25000; }, "x.warAp", "market_correction"],
    [(b) => { b.x.canal = 90000; }, "x.canal", "source_correction"],
  ];
  for (const [mutate, field, want] of cases) {
    const edits = editV2(mutate);
    assert.deepEqual(edits.map((e) => e.field), [field]);
    const c = classifyEdit(edits[0]);
    assert.equal(c.edit_class, want, `${field} classified ${c.edit_class}`);
    assert.equal(c.confident, true, `${field} must not be a low-confidence guess`);
  }
});

test("a declared what-if on a NESTED path is still a scenario", () => {
  // scenarioFields was matched against the full path while the diff emitted
  // top-level keys, so declaring `b.pFo` exploratory silently missed and the
  // desk's explicit what-if was recorded as an asserted, teachable correction.
  const edits = editV2((b) => { b.b.pFo = 700; });
  const c = classifyEdit(edits[0], { scenarioFields: ["b.pFo"] });
  assert.equal(c.edit_class, "scenario");
  assert.deepEqual(teachableEdits([c], true), []);
});

test("a scenario declared by its leaf name alone is honoured", () => {
  const edits = editV2((b) => { b.b.pFo = 700; });
  assert.equal(classifyEdit(edits[0], { scenarioFields: ["pFo"] }).edit_class, "scenario");
});

test("a desk's own target TCE teaches the PROFILE, never the market", () => {
  // Raising your hurdle rate must not move a cell that prices other desks'
  // deals — and the old split turned on a `_default` suffix, so the same
  // concept taught two different planes.
  assert.equal(classifyEdit({ field: "target_tce_usd_day", from: 12000, to: 15000 }).edit_class,
    "preference");
  assert.equal(classifyEdit({ field: "commission_pct", from: 3.75, to: 2.5 }).edit_class,
    "source_correction", "commission is a term of the deal, read from the recap");
});

// ---------------------------------------------------------------------------
// Diffing — the misses that made real edits invisible
// ---------------------------------------------------------------------------

test("a date change is an edit", () => {
  // Object.keys(new Date()) is empty, so EVERY date serialised to {} and a
  // laycan moving from August to December was zero edits.
  const edits = diffInputs(
    { laycan_from: new Date("2026-08-01") },
    { laycan_from: new Date("2026-12-25") },
  );
  assert.equal(edits.length, 1);
  assert.equal(edits[0].field, "laycan_from");
});

test("removing a field is an edit, and NaN/-0 are not equal to what they replace", () => {
  assert.equal(diffInputs({ dwt: 56000 }, {}).length, 1, "a removed key is a change");
  assert.equal(diffInputs({ p: null }, { p: NaN }).length, 1, "JSON.stringify(NaN) is 'null'");
  assert.equal(diffInputs({ margin: 0 }, { margin: -0 }).length, 1);
  assert.equal(diffInputs({ x: 1 }, { x: Infinity }).length, 1);
});

test("an undefined-valued key is not a phantom edit", () => {
  // {shinc:true, cranes:undefined} vs {shinc:true} reported a change whose
  // `from` and `to` rendered identically — "terms changed" from X to X.
  assert.deepEqual(
    diffInputs({ terms: { shinc: true, cranes: undefined } }, { terms: { shinc: true } }),
    [],
  );
});

test("a pathological blob is refused, not crashed on", () => {
  // stable() recurses; 5,000 levels overflowed the stack into an opaque 500.
  let deep: Record<string, unknown> = { v: 1 };
  for (let i = 0; i < 5000; i++) deep = { n: deep };
  assert.doesNotThrow(() => diffInputs({ a: deep }, { a: { n: 1 } }));
});

test("a field named __proto__ is classified and does not vanish", () => {
  const c = classifyEdit({ field: "__proto__", from: 1, to: 2 });
  assert.equal(c.edit_class, "source_correction");
  const classes = Object.create(null) as Record<string, unknown>;
  classes[c.field] = { class: c.edit_class, confident: c.confident };
  assert.equal(Object.keys(classes).length, 1, "a normal object literal silently drops this key");
});

test("a provenance flag is not a market or vessel correction", () => {
  // `flags` is keyed by SECTION LETTER, so the leaf of `flags.b` is `b` — the
  // bunker section. Matching leaves before parents made "the desk marked the
  // bunker family user-supplied" a confident, teachable market_correction
  // carrying a provenance object as its new value, into the class that moves a
  // cell pricing other desks' deals.
  for (const [path, want] of [
    ["flags.b", "source_correction"],
    ["flags.v", "source_correction"],
    ["flags.m", "source_correction"],
  ] as const) {
    assert.equal(classifyEdit({ field: path, from: null, to: { source: "user" } }).edit_class, want,
      `${path} must not be classified by its section letter`);
  }
});

test("an explicit null and an absent key are not a change", () => {
  // v2 carries optional fields as explicit nulls, so this emitted an edit whose
  // `from` and `to` were BOTH null — confident, teachable, and written to
  // corrections as an assertion that nothing changed.
  assert.deepEqual(diffInputs({ b: { pMgo: null } }, { b: {} }), []);
  assert.deepEqual(diffInputs({ b: {} }, { b: { pMgo: null } }), []);
  assert.equal(diffInputs({ b: { pMgo: 890 } }, { b: {} }).length, 1, "a real value going away IS a change");
});

test("a what-if declared MORE specifically than the diff emits is still a scenario", () => {
  // `diffInputs` emits the container whenever a section was previously null or
  // absent, so declaring `b.pFo` exploratory while the diff emitted `b` silently
  // missed — and the desk's explicit "this is a what-if" was stored as a
  // confident, teachable market_correction, the class that moves a cell pricing
  // other desks' deals.
  const edits = diffInputs({ b: null }, { b: { pFo: 700, pMgo: 900 } });
  assert.deepEqual(edits.map((e) => e.field), ["b"], "the diff emits the container");
  const c = classifyEdit(edits[0], { scenarioFields: ["b.pFo"] });
  assert.equal(c.edit_class, "scenario");
  assert.deepEqual(teachableEdits([c], true), []);
  // The less-specific direction still works.
  assert.equal(classifyEdit({ field: "b.pFo", from: 620, to: 700 },
    { scenarioFields: ["b"] }).edit_class, "scenario");
  // And an unrelated declaration must NOT swallow a real correction.
  assert.equal(classifyEdit(edits[0], { scenarioFields: ["c.freight"] }).edit_class,
    "market_correction");
});

test("a field name belongs to exactly one class", () => {
  // The ordering comment claimed "the narrowest wins a tie" while MARKET is
  // checked before SOURCE, so the WIDEST won: `warAp` sat in both and its SOURCE
  // entry was dead. An overlap is not a tie to be resolved by ordering, it is
  // two answers to one question.
  assert.deepEqual(overlappingFieldNames(), {});
});

test("a field known only by its SECTION is classified but not trusted", () => {
  // Every v2 root is in a set and the root is always a candidate, so every real
  // path matched something — which made `confident: false` unreachable and the
  // "confirm on the card" safety net dead code, exactly where it was needed
  // most: an unlisted field was classified with full confidence off nothing but
  // the section it sits in.
  // Genuinely unlisted leaves. `t.opexOwner`, `t.acHire` and `e.uplift` used to
  // be here and were a pure OMISSION from the field sets rather than a
  // judgement — nine of thirteen hire-terms leaves fell back to their section
  // and could never teach. They are listed now; the net is for what comes next.
  for (const field of ["t.someNewTerm", "v.newSpec", "e.futureLevy", "flags.b"]) {
    const c = classifyEdit({ field, from: 1, to: 2 });
    assert.equal(c.confident, false, `${field} was trusted on a section guess`);
    assert.match(c.reason, /Confirm on the card/);
    assert.deepEqual(teachableEdits([c], true), [], `${field} must not teach`);
  }
});

test("a recognised leaf still beats its section, so the leaf lists are not dead", () => {
  // Thirty leaf entries existed only to be shadowed by the section root. They
  // are live because a one-character leaf (a section letter) is not treated as
  // a leaf, which is also what keeps `flags.b` out of the market.
  for (const [field, want] of [
    ["m.balKnF", "vessel_correction"], ["v.dwt", "vessel_correction"],
    ["x.canal", "source_correction"], ["x.warAp", "market_correction"],
    ["v.sf", "source_correction"],
  ] as const) {
    const c = classifyEdit({ field, from: 1, to: 2 });
    assert.equal(c.edit_class, want, field);
    assert.equal(c.confident, true, `${field} should be confident`);
  }
});

test("a whole section is a guess, however the diff reached it", () => {
  // The first attempt asked "was the match on the ROOT of a dotted path", and
  // `diffInputs` emits a BARE section name constantly — always for arrays, and
  // for any section previously null or absent. So the net fired on the honest
  // deep path and not on the opaque shallow one, exactly inverted: `b` taught
  // the market cell off nothing but "the bunkers section appeared", with the
  // whole section blob as the correction's value.
  const cases = [
    // A LENGTH CHANGE is where the array is still opaque: inserting a leg
    // shifts every later one, so position stops meaning anything and the whole
    // array is emitted. An in-place correction now diffs per leg — see the next
    // test.
    diffInputs({ rows: [{ port: "NLRTM" }] }, { rows: [{ port: "NLRTM" }, { port: "NLAMS" }] }),
    diffInputs({ b: null }, { b: { pFo: 700 } }),
  ];
  for (const edits of cases) {
    for (const c of edits.map((e) => classifyEdit(e))) {
      assert.equal(c.confident, false, `${c.field} was trusted on a section guess`);
      assert.deepEqual(teachableEdits([c], true), [], `${c.field} must not teach`);
    }
  }
  // And a recognised leaf still teaches, including the v1 flat names.
  for (const field of ["v.dwt", "b.pFo", "x.canal", "bunker_price_usd"]) {
    assert.equal(classifyEdit({ field, from: 1, to: 2 }).confident, true, field);
  }
});

test("the hire-terms and emissions leaves teach again", () => {
  // Nine of thirteen HireTerms leaves and four of six Emissions leaves were
  // absent from the field sets, so they fell back to their section and could
  // never teach — a pure omission. The traded ones stay in MARKET.
  for (const [field, want] of [
    ["t.opexOwner", "source_correction"], ["t.cve", "source_correction"],
    ["t.ilohc", "source_correction"], ["t.acHire", "source_correction"],
    ["e.uplift", "source_correction"], ["e.ghgi", "source_correction"],
    ["e.eua", "market_correction"], ["e.eurUsd", "market_correction"],
    ["t.hire", "market_correction"], ["t.altTce", "market_correction"],
  ] as const) {
    const c = classifyEdit({ field, from: 1, to: 2 });
    assert.equal(c.edit_class, want, field);
    assert.equal(c.confident, true, `${field} must be able to teach`);
  }
  assert.deepEqual(overlappingFieldNames(), {}, "and the sets stay disjoint");
});

test("an itinerary correction can teach again", () => {
  // `diffInputs` compared arrays whole, so EVERY itinerary edit emitted a bare
  // `rows` — a section, therefore a guess, therefore unteachable. A desk
  // correcting a load port, the commonest correction there is, taught nothing,
  // and all fourteen ItineraryRow leaves were unreachable however many names
  // the field sets carried.
  const before = { rows: [{ port: "SANTOS", rate: 12000 }, { port: "QINGDAO", rate: 8000 }] };
  const after = { rows: [{ port: "PARANAGUA", rate: 12000 }, { port: "QINGDAO", rate: 8000 }] };

  const edits = diffInputs(before, after);
  assert.deepEqual(edits.map((e) => e.field), ["rows[0].port"], "per leg, not the whole array");
  const classified = edits.map((e) => classifyEdit(e));
  assert.equal(classified[0].edit_class, "source_correction");
  assert.equal(classified[0].confident, true);
  assert.equal(teachableEdits(classified, true).length, 1);

  // Position is only trustworthy when nothing was inserted or removed.
  const inserted = diffInputs(before, {
    rows: [{ port: "SANTOS", rate: 12000 }, { port: "X" }, { port: "QINGDAO", rate: 8000 }],
  });
  assert.deepEqual(inserted.map((e) => e.field), ["rows"], "an insertion is not a dozen edits");

  // And the one array path the docstring describes can be declared a what-if.
  assert.equal(
    classifyEdit(edits[0], { scenarioFields: ["rows[0].port"] }).edit_class, "scenario",
  );
  assert.equal(classifyEdit(edits[0], { scenarioFields: ["rows.port"] }).edit_class, "scenario");
});

test("a what-if covers its own path and nothing beside it", () => {
  // Matching the declaration against every candidate name — which includes the
  // bare SECTION root — meant any what-if silenced everything next to it:
  // declaring `b.pFo` exploratory also silenced a real `b.pMgo` correction, and
  // declaring `t.recvPct` (a preference) silenced `t.hire`, which moves a cell
  // pricing other desks' deals. A desk exploring one number must not mute the
  // corrections it makes in the same breath.
  for (const [declared, field] of [
    ["t.recvPct", "t.hire"], ["t.altTce", "t.opexOwner"], ["b.pFo", "b.pMgo"],
    ["meta.name", "meta.vessel"], ["c.addcom", "c.freight"], ["e.eua", "e.ghgi"],
    ["x.warAp", "x.canal"], ["rows[0].port", "rows[3].da"],
    ["rows[0].port", "rows[1].port"],
  ] as const) {
    const base = classifyEdit({ field, from: 1, to: 2 });
    const declaredAs = classifyEdit({ field, from: 1, to: 2 }, { scenarioFields: [declared] });
    assert.notEqual(base.edit_class, "scenario", `${field} should not be a scenario on its own`);
    assert.equal(declaredAs.edit_class, base.edit_class,
      `declaring ${declared} silenced ${field}`);
  }

  // …and it still covers its own path in both directions of specificity, plus
  // the bare-leaf shorthand and the indexed/index-free array forms.
  for (const [declared, field] of [
    ["b.pFo", "b.pFo"], ["b.pFo", "b"], ["b", "b.pFo"], ["pFo", "b.pFo"],
    ["rows[0].port", "rows[0].port"], ["rows.port", "rows[2].port"],
    ["rows[0].port", "rows"],
  ] as const) {
    assert.equal(
      classifyEdit({ field, from: 1, to: 2 }, { scenarioFields: [declared] }).edit_class,
      "scenario", `declaring ${declared} did not cover ${field}`,
    );
  }
});

// ---------------------------------------------------------------------------
// PATCH action — the destructive act is asked for by name
// ---------------------------------------------------------------------------

test("an unrecognised action is refused, not treated as a retraction", () => {
  // `body.action === "confirm" ? "confirm" : "retract"` sent every near-miss to
  // the irreversible branch. Retraction 409s on a second attempt and deletes
  // the revision's corrections, so a typo on the confirm button did the exact
  // opposite of what the desk pressed, permanently.
  for (const near of ["Confirm", "CONFIRM", "confirm ", " confirm", "confirmed", "c", 1, true, {}, []]) {
    assert.equal(
      parseRevisionAction(near, "because I say so"), null,
      `${JSON.stringify(near)} must not silently retract`,
    );
  }
  // Even with a reason present — a body that names BOTH a bad action and a
  // reason is a client that is confused, not a client asking to retract.
  assert.equal(parseRevisionAction("retrct", "typo in the reason path"), null);

  assert.equal(parseRevisionAction("confirm", ""), "confirm");
  assert.equal(parseRevisionAction("retract", "wrong figure"), "retract");
});

test("a retraction_reason on its own still retracts, and nothing else is inferred", () => {
  // The documented shorthand. Naming a reason for retracting is unambiguous
  // about what is wanted; an empty body is not.
  assert.equal(parseRevisionAction(undefined, "wrong bunker price"), "retract");
  assert.equal(parseRevisionAction(null, "wrong bunker price"), "retract");
  assert.equal(parseRevisionAction(undefined, ""), null, "an empty body decides nothing");
  assert.equal(parseRevisionAction(undefined, "   "), null, "nor does a blank reason");
});

// ---------------------------------------------------------------------------
// appendRevision — the columns a write actually carries
// ---------------------------------------------------------------------------

const EST = "33333333-3333-4333-8333-333333333333";
const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const ACTOR = "44444444-4444-4444-8444-444444444444";

const seeded = () => ({
  estimates: [{ inputs: { t: { hire: 12_000 } }, outputs: { tce: 11_000 }, engine_version: "e1" }],
  estimate_revisions: [] as Record<string, unknown>[],
});

test("a revision posted as confirmed records WHO confirmed it", async () => {
  // `confirmed_by` was never written on the append path, and the CHECK only
  // ties `confirmed` to `confirmed_at`, so the insert passed with a confirmed
  // revision that names no confirmer. It could not be filled afterwards: the
  // immutability trigger's confirm branch requires `old.confirmed = false`, so
  // no UPDATE reaches the column, and PATCH short-circuits on
  // `already_confirmed` without touching the row. The id was in scope on the
  // same call and simply not passed.
  const fake = fakeSupabase(seeded());
  await appendRevision(fake.db, {
    tenant_id: TENANT_ID,
    estimate_id: EST,
    inputs: { t: { hire: 13_500 } },
    outputs: { tce: 12_000 },
    created_by: ACTOR,
    confirmed: true,
    based_on_revision_no: 0,
  });

  const inserts = fake.to("estimate_revisions");
  assert.equal(inserts.length, 2, "revision 0 is seeded from the estimate, then the desk's edit");

  const seed = inserts[0].row as Record<string, unknown>;
  assert.equal(seed.revision_no, 0);
  assert.equal(seed.confirmed, false);
  assert.equal(seed.confirmed_at, null);
  assert.equal(seed.created_by, null, "revision 0 is what the engine produced, not what a desk typed");

  const edit = inserts[1].row as Record<string, unknown>;
  assert.equal(edit.confirmed, true);
  assert.equal(edit.created_by, ACTOR);
  assert.equal(edit.confirmed_by, ACTOR, "the poster of a confirmed revision IS the confirmer");
  assert.ok(typeof edit.confirmed_at === "string", "and the stamp travels with the flag");
});

test("an unconfirmed revision names no confirmer and carries no stamp", async () => {
  // The CHECK is `confirmed = (confirmed_at is not null)`, so writing either
  // half alone is a hard 500 on every POST. And a `confirmed_by` on a row that
  // is not confirmed would be a confirmation that never happened.
  const fake = fakeSupabase(seeded());
  await appendRevision(fake.db, {
    tenant_id: TENANT_ID,
    estimate_id: EST,
    inputs: { t: { hire: 13_500 } },
    outputs: { tce: 12_000 },
    created_by: ACTOR,
    based_on_revision_no: 0,
  });

  const edit = fake.to("estimate_revisions")[1].row as Record<string, unknown>;
  assert.equal(edit.confirmed, false);
  assert.equal(edit.confirmed_at, null);
  assert.equal(edit.confirmed_by, null);
  assert.equal(edit.created_by, ACTOR, "who made the edit is still recorded");
});

test("the seed reads only columns `estimates` has", async () => {
  // A PostgREST select naming a column the table lacks rejects the WHOLE query,
  // so `graph_version` in this list would have 500'd the first POST for every
  // estimate — the feature dead on arrival. Nothing but running it catches that
  // shape, which is why this assertion is on the write rather than the read.
  const fake = fakeSupabase(seeded());
  await appendRevision(fake.db, {
    tenant_id: TENANT_ID,
    estimate_id: EST,
    inputs: { t: { hire: 13_500 } },
    outputs: { tce: 12_000 },
    based_on_revision_no: 0,
  });

  const seed = fake.to("estimate_revisions")[0].row as Record<string, unknown>;
  assert.equal(seed.engine_version, "e1", "carried from the estimate");
  assert.equal(seed.graph_version, null, "the estimate row does not record one");
  assert.deepEqual(seed.inputs, { t: { hire: 12_000 } }, "the AI's original, not the desk's edit");
});

test("a change nested past the depth cap is an edit, not silence", () => {
  // The cap is a crash guard — a 5,000-deep blob overflowed the stack into an
  // opaque 500 — but it returned a CONSTANT, so every subtree past it compared
  // equal to every other one and `walk` skipped it. A desk's correction twelve
  // levels down produced zero edits: not an unconfident guess, nothing at all,
  // which is the silent loss the module exists to rule out.
  const nest = (depth: number, leaf: unknown): unknown => {
    let v: unknown = leaf;
    for (let i = 0; i < depth; i++) v = { k: v };
    return v;
  };
  for (const depth of [6, 11, 12, 13, 20]) {
    const edits = diffInputs({ rows: nest(depth, 620) }, { rows: nest(depth, 700) });
    assert.equal(edits.length, 1, `depth ${depth}: the change is reported`);
  }
  // Identical deep blobs are still not an edit — the fallback must be a
  // rendering, not a nonce.
  assert.deepEqual(diffInputs({ rows: nest(20, 620) }, { rows: nest(20, 620) }), []);

  // And the crash guard still guards. A circular blob cannot be stringified;
  // the fallback swallows it rather than throwing a 500 at the desk.
  const circ: Record<string, unknown> = {};
  circ.self = circ;
  assert.doesNotThrow(() => diffInputs({ rows: nest(14, circ) }, { rows: nest(14, { o: 1 }) }));
});

test("null and undefined at the same array index is not an edit", () => {
  // The top level has this guard and says why: both mean "no value", and
  // reporting the transition emits a confident, teachable edit whose `from` and
  // `to` are BOTH null, written into `corrections`. The positional-array branch
  // was added afterwards without it.
  const before = { rows: [{ port: "EGALY" }, { port: undefined }] };
  const after = { rows: [{ port: "EGALY" }, { port: null }] };
  assert.deepEqual(diffInputs(before, after), []);

  // A real change at the same index is still reported.
  assert.deepEqual(
    diffInputs(before, { rows: [{ port: "EGALY" }, { port: "USNYC" }] }),
    [{ field: "rows[1].port", from: null, to: "USNYC" }],
  );
});

test("a what-if declared INSIDE a section silences it, but not confidently", () => {
  // `diffInputs` emits a bare section name whenever the section was previously
  // null, absent, or an array of a different length. So a desk that declares one
  // leaf exploratory can find the diff reporting the whole section around it.
  //
  // It still classifies as a scenario, and that direction is deliberate:
  // recording a declared what-if as truth is the one mistake this file calls
  // unrecoverable, while over-silencing merely under-teaches. What was wrong is
  // that it did so CONFIDENTLY — silently muting a real correction that may be
  // sitting in the same section, with nothing for the card to ask about.
  const partial = (declared: string, field: string) =>
    classifyEdit({ field, from: 1, to: 2 }, { scenarioFields: [declared] });

  for (const [declared, field] of [
    ["v.sf", "v"], ["b.pFo", "b"], ["rows[0].port", "rows"],
  ] as const) {
    const r = partial(declared, field);
    assert.equal(r.edit_class, "scenario", `${declared} vs ${field}`);
    assert.equal(r.confident, false, `${declared} vs ${field}: the card must ask`);
    assert.match(r.reason, /declared a what-if inside/);
  }

  // A declaration that IS the field, or CONTAINS it, is confident — nothing
  // beside it is being silenced.
  for (const [declared, field] of [
    ["v.sf", "v.sf"], ["v", "v.sf"], ["pFo", "b.pFo"], ["rows[0].port", "rows[0].port"],
  ] as const) {
    const r = partial(declared, field);
    assert.equal(r.edit_class, "scenario", `${declared} vs ${field}`);
    assert.equal(r.confident, true, `${declared} vs ${field}: the desk said exactly this`);
  }

  // And a sibling is still untouched — the over-match this replaced.
  assert.equal(partial("b.pFo", "b.pMgo").edit_class, "market_correction");
  assert.equal(partial("t.recvPct", "t.hire").edit_class, "market_correction");
  assert.equal(partial("rows[0].port", "rows[1].port").edit_class, "source_correction");

  // Whole-revision scenarios stay confident: the desk said the entire branch is
  // a what-if, so there is nothing partial about it.
  const whole = classifyEdit({ field: "v", from: 1, to: 2 }, {
    scenarioFields: ["v.sf"], wholeRevisionIsScenario: true,
  });
  assert.equal(whole.confident, true);
});

test("a recognised leaf deep inside a blob is a coincidence, not a field", () => {
  // `stable()`'s depth cap makes the diff report a whole subtree as one edit,
  // and the last segment of that path can be any word — including a recognised
  // one. `v.…k.dwt` matched `dwt`, classified vessel_correction with
  // `confident: true`, and reached calibration as a teachable fact whose
  // old_value/new_value were OBJECTS. The comment on `stable()` asserted this
  // could not happen because a deep field "is not in any field set"; the sets
  // are matched on the LEAF NAME, so depth never entered into it.
  // The RECOGNISED leaf has to land at the cap, which is the whole point: the
  // path stops being walked there and whatever segment is last decides the
  // class. `dwt` is a vessel field.
  const at = (leaf: unknown): unknown => {
    const path = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "dwt"];
    let v: unknown = leaf;
    for (const seg of [...path].reverse()) v = { [seg]: v };
    return v;
  };
  // BOTH VALUE SHAPES. The first guard for this tested whether the VALUE was an
  // object, which is a different question — the same path with a SCALAR at the
  // cap was confident again — and the test that shipped with it used only the
  // shape the guard could see.
  for (const [label, from, to] of [
    ["object at the cap", { x: 1 }, { x: 2 }],
    ["scalar at the cap", 56_800, 58_000],
  ] as [string, unknown, unknown][]) {
    const deep = diffInputs({ v: at(from) }, { v: at(to) }).map((e) => classifyEdit(e, {}));
    assert.equal(deep.length, 1, `${label}: the change is still reported, not dropped`);
    assert.match(deep[0].field, /\.dwt$/, `${label}: the path ends at the recognised leaf`);
    assert.equal(deep[0].confident, false, `${label}: at that depth the match is a coincidence`);
    assert.deepEqual(teachableEdits(deep, true), [], `${label}: so it cannot teach`);
    assert.match(deep[0].reason, /levels deep/);
  }

  // AND THE OTHER DIRECTION. The value-type guard switched off first-time fills
  // of legitimately object-valued leaves — two segments, perfectly narrow —
  // which is a real slice of the learning loop, not an exotic case.
  for (const [before, after] of [
    [{ v: { rob: null } }, { v: { rob: { fo: 300, mgo: 60 } } }],
    [{ v: { constants: null } }, { v: { constants: { a: 1 } } }],
    [{ rows: [{ terms: null }] }, { rows: [{ terms: ["shinc"] }] }],
  ] as [Record<string, unknown>, Record<string, unknown>][]) {
    const filled = diffInputs(before, after).map((e) => classifyEdit(e, {}));
    assert.equal(filled.length, 1);
    assert.equal(filled[0].confident, true, `${filled[0].field}: a narrow first fill still teaches`);
    assert.equal(teachableEdits(filled, true).length, 1);
  }

  // An ordinary scalar leaf is unaffected and still teaches.
  const scalar = diffInputs({ t: { hire: 12_000 } }, { t: { hire: 13_500 } })
    .map((e) => classifyEdit(e, {}));
  assert.equal(scalar[0].confident, true);
  assert.equal(teachableEdits(scalar, true).length, 1);
});

test("the bare-leaf what-if shorthand covers its container too", () => {
  // classify.ts says "A BARE LEAF is a legitimate shorthand — a desk writes
  // `pFo`, not `b.pFo`". The partial-coverage fix was applied to the dotted
  // form and not to the shorthand, so when the diff emitted the container —
  // which the file says is the ordinary case for a previously-null section —
  // the shorthand fell through and the desk's declared what-if was shown as a
  // correction awaiting confirmation.
  const c = (declared: string, field: string) =>
    classifyEdit({ field, from: 1, to: 2 }, { scenarioFields: [declared] });

  assert.equal(c("pFo", "b").edit_class, "scenario", "the same as `b.pFo` against `b`");
  assert.equal(c("pFo", "b").confident, false, "and partial for the same reason");
  assert.equal(c("name", "meta").edit_class, "scenario");

  // Only where the leaf is a KNOWN member of that section. `pFo` covering a
  // bare `v` would be a bunker what-if silencing a vessel correction, which is
  // the over-match the coverage rule exists to remove.
  assert.equal(c("pFo", "v").edit_class, "vessel_correction");
  // And a sibling leaf is still untouched.
  assert.equal(c("pFo", "b.pMgo").edit_class, "market_correction");
  assert.equal(c("pFo", "b.pFo").confident, true, "the declaration IS the field");
});
