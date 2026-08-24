import { test } from "node:test";
import assert from "node:assert/strict";
import { nearestPort, TRI_POINT_BOUNDARY_PORTS, NEAR_NM } from "../lib/ais/port-calls";
import { __primeGazetteerCache } from "../lib/engine/matching/gazetteer";

/**
 * X23.7 — the Danube tri-point trap: Giurgiuleşti (MD) sits 6 nm from Reni,
 * Tulcea (RO) 10 from Izmail. Nearest-wins across UA AND boundary ports at
 * 5 nm — a Romanian berth must never credit as a Ukrainian call.
 *
 * X55.10: the attribution index is the gazetteer's — primed here (Constanța
 * stands in for the ports table; the tri-point sets are static doctrine).
 */
__primeGazetteerCache([{ code: "ROCND", name: "Constanta", lat: 44.15, lon: 28.7 }]);

test("the trap case: 3 nm off Galați records ROGAL, never a UA port", () => {
  const hit = nearestPort(45.44, 28.06); // ~1.5 nm off Galați
  assert.equal(hit?.code, "ROGAL");
  assert.ok(!hit!.code.startsWith("UA"), "Galați is Romania, not Ukraine — no UA credit");
});

test("a fix ON Reni's berth credits Reni (UA river ports are in the attribution set)", () => {
  const hit = nearestPort(45.476, 28.294);
  assert.equal(hit?.code, "UAREN");
});

test("Giurgiulești's own berth records MD, never Reni — the trap's home case", () => {
  const hit = nearestPort(45.48, 28.19);
  assert.equal(hit?.code, "MDGIU");
});

test("beyond the 5 nm tolerance the normal nearest-port rule stands (anchorage width 25 nm)", () => {
  // 20 nm off Constanța — a roads anchorage at anchorage width
  const hit = nearestPort(44.15, 29.06);
  assert.equal(hit?.code, "ROCND");
  assert.ok(hit!.nm <= NEAR_NM);
});

test("anchorage tolerance is 25 nm (X23.5 — waiting time is most of a call)", () => {
  assert.equal(NEAR_NM, 25);
  // 20 nm off Constanța still counts as a call (roads anchorage), 30 does not
  assert.equal(nearestPort(44.15, 29.06)?.code, "ROCND");
  assert.equal(nearestPort(44.15, 29.30), null);
});

test("the boundary set covers the confluence, each with coordinates", () => {
  const codes = TRI_POINT_BOUNDARY_PORTS.map((p) => p.code);
  for (const c of ["ROGAL", "ROTUL", "MDGIU", "ROBRA"]) assert.ok(codes.includes(c), c);
});
