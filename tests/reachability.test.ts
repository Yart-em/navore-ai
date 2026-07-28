import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateReachability, EU_PARIS_MOU, PARIS_MOU_ADVISORY_AGE_Y } from "../lib/reachability/rule-packs";

const v = (over = {}) => ({ imo: null, flag: null, built_year: null, vessel_class: null, bannedImos: new Set<number>(), pscDetentions: null, ...over });

test("a banned vessel is filtered with the rule named, never a silent drop", () => {
  const r = evaluateReachability(v({ imo: 8000001, bannedImos: new Set([8000001]) }), "EU");
  assert.equal(r.reachable, false);
  assert.equal(r.rule, "paris_mou_ban");
  assert.match(r.note, /never a silent drop/);
});

test("detention pattern (3+) refuses; an old ship gets the advisory, not a ban", () => {
  const det = evaluateReachability(v({ pscDetentions: 3 }), "EU");
  assert.equal(det.reachable, false);
  assert.equal(det.rule, "paris_mou_detention_pattern");
  const old = evaluateReachability(v({ built_year: new Date().getUTCFullYear() - PARIS_MOU_ADVISORY_AGE_Y - 1 }), "EU");
  assert.equal(old.reachable, true);
  assert.match(old.note, /advisory, not a ban/);
});

test("no pack for a range says so — never assumed clear", () => {
  const r = evaluateReachability(v({}), "US");
  assert.equal(r.reachable, true);
  assert.equal(r.rule, null);
  assert.match(r.note, /no rule pack/);
  assert.equal(EU_PARIS_MOU.range, "EU");
});
