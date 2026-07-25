/**
 * CP composer tests (SOW F11): slot-fill, fallback ladders, the diff view.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { composeCp, diffCp, interpolate } from "../lib/cp/composer";

const LIB = [
  {
    clause_text: "Laycan / cancelling",
    our_position: "Vessel to tender NOR at {{load_port}} within {{laycan_from}} to {{laycan_to}}.",
    fallbacks: ["narrow the window", "cancelling +48h"],
  },
  {
    clause_text: "Demurrage / despatch",
    our_position: "Demurrage at USD {{demurrage_per_day}} per day, despatch at half.",
    fallbacks: ["limit 45 days", "cap $10k waiver with docs"],
  },
];

test("interpolation fills params and marks unknowns loudly", () => {
  const { text, unresolved } = interpolate("NOR at {{load_port}} within {{laycan_from}}", { load_port: "Santos" });
  assert.equal(text, "NOR at Santos within [laycan_from]");
  assert.deepEqual(unresolved, ["laycan_from"]);
});

test("composition fills every slot from the standard position", () => {
  const clauses = composeCp(LIB, { load_port: "Santos", laycan_from: "1 Aug", laycan_to: "5 Aug", demurrage_per_day: 22000 });
  assert.equal(clauses.length, 2);
  assert.equal(clauses[0].text, "Vessel to tender NOR at Santos within 1 Aug to 5 Aug.");
  assert.equal(clauses[1].text, "Demurrage at USD 22000 per day, despatch at half.");
  assert.deepEqual(clauses[0].fallbacks, LIB[0].fallbacks);
  assert.ok(clauses.every((c) => c.unresolved_params.length === 0));
});

test("the diff view classifies each clause exactly", () => {
  const clauses = composeCp(LIB, { load_port: "Santos", laycan_from: "1 Aug", laycan_to: "5 Aug", demurrage_per_day: 22000 });
  const diff = diffCp(clauses, {
    "Laycan / cancelling": "Vessel to tender NOR at Santos within 1 Aug to 5 Aug.",
    "Demurrage / despatch": "limit 45 days",
  });
  assert.equal(diff[0].status, "our-position");
  assert.equal(diff[1].status, "fallback");
  assert.equal(diff[1].fallback_index, 0);

  const diff2 = diffCp(clauses, { "Laycan / cancelling": "NOR at berth only" });
  assert.equal(diff2[0].status, "counterparty-proposal");
  assert.equal(diff2[1].status, "unresolved");
});
