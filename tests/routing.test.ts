import { test } from "node:test";
import assert from "node:assert/strict";
import { routeBetween } from "../lib/engine/routing";


// ---------- X13.4 river segments ----------

test("X13.4: a river port routes as sea-leg-to-gateway + fixed segment, advisory via", () => {
  const sea = routeBetween("NLRTM", "ROCND");
  const riv = routeBetween("NLRTM", "UAREN");
  assert.equal(Math.round((riv.distance_nm - sea.distance_nm) * 10) / 10, 150);
  assert.match(riv.via[riv.via.length - 1], /fixed segment 150 nm ROCND→UAREN/);
  assert.match(riv.via[riv.via.length - 1], /never gridded/);
});

test("X13.4: river-to-river on the same gateway is the segments' difference", () => {
  const r = routeBetween("UAREN", "UAIZM");
  assert.equal(r.distance_nm, 15);
  assert.match(r.via[0], /river-to-river/);
});

test("X13.4: the draft cap throws typed, and an un-baked river port still throws UnknownPort", () => {
  assert.throws(() => routeBetween("NLRTM", "UAREN", { max_draft_m: 6.0 }), /exceeds the Reni river cap 4.7/);
  assert.throws(() => routeBetween("NLRTM", "UAVLP"), /unknown port|UnknownPort/i);
});

test("X13.4: reverse direction folds the segment on the way out", () => {
  const r = routeBetween("UAREN", "BRSSZ");
  assert.ok(r.distance_nm > 150);
  assert.match(r.via[0] + r.via[r.via.length - 1], /danube-river/);
});

test("X13.4: cross-arm river-to-river routes via the junction, never the naive difference", () => {
  const sameArm = routeBetween("UAREN", "UAIZM");
  assert.equal(sameArm.distance_nm, 15); // |150 − 165|
  const crossArm = routeBetween("UAREN", "UAUST");
  assert.equal(crossArm.distance_nm, 120); // (150−80) + (130−80), never 20
  assert.match(crossArm.via[0], /via Sulina junction/);
});
