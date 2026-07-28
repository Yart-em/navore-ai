import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assignRing, riskDestinationGate, uaCallRecencyTier,
  DANUBE_SYSTEM_PORTS, RISK_DESTINATION_CLASSES,
  type RingInput,
} from "../lib/discovery/rings";

/**
 * X16.5 ring cascade + X16.6a willingness gate. The cascade is deterministic
 * ring assignment; the gate is keyed to the named risk list by construction
 * and must never generalize.
 */

const NOW = new Date("2026-07-28T12:00:00Z");
const v = (over: Partial<RingInput>): RingInput => ({
  currentPort: null, currentBasin: null, state: "unknown", destination: null,
  ballastNm: null, lastRiskCallAt: null, now: NOW, ...over,
});

test("Ring 1 outranks Ring 0: inbound to the Danube beats sitting in it", () => {
  const inbound = assignRing(v({ destination: "UAREN", state: "departed_ballast" }));
  assert.equal(inbound.ring, 1);
  assert.match(inbound.reason, /proven by the voyage/);
  const sitting = assignRing(v({ currentPort: "UAREN", state: "open" }));
  assert.equal(sitting.ring, 0);
  assert.match(sitting.reason, /loadable in days/);
});

test("Ring 2: Black Sea / Marmara idle or ballasting, recency named", () => {
  const r = assignRing(v({ currentPort: "ROCND", state: "departed_ballast", lastRiskCallAt: "2026-07-11T00:00:00Z" }));
  assert.equal(r.ring, 2);
  assert.match(r.reason, /last UA call 18 d ago/);
  const azov = assignRing(v({ currentBasin: "Azov", state: "open" }));
  assert.equal(azov.ring, 2);
  assert.match(azov.reason, /no UA call on record/);
});

test("Ring 3: East Med states ride history; underway never lands here", () => {
  assert.equal(assignRing(v({ currentBasin: "East Med", state: "discharging" })).ring, 3);
  assert.equal(assignRing(v({ currentBasin: "East Med", state: "open" })).ring, 3);
  assert.notEqual(assignRing(v({ currentBasin: "East Med", state: "underway", destination: "BRSSZ" })).ring, 3);
});

test("Ring 4: cold list for everything else", () => {
  assert.equal(assignRing(v({ currentBasin: "USG", state: "open" })).ring, 4);
});

test("DANUBE_SYSTEM includes the X13.4 river ports", () => {
  for (const c of ["UAREN", "UAIZM", "UAUST"]) assert.ok(DANUBE_SYSTEM_PORTS.has(c), c);
});

test("free-text Danube ports earn their rings — the artifact carries no river codes", () => {
  assert.equal(assignRing(v({ currentPort: "Izmail", state: "open" })).ring, 0);
  assert.equal(assignRing(v({ currentPort: "reni", state: "departed_ballast" })).ring, 0);
  assert.equal(assignRing(v({ destination: "Sulina roads", state: "underway" })).ring, 1);
  assert.equal(assignRing(v({ currentPort: "Ust-Dunaysk", state: "discharging" })).ring, 0);
});

test("ring-2 recency tiers: ≤30 > ≤60 > older > never", () => {
  assert.equal(uaCallRecencyTier("2026-07-10T00:00:00Z", NOW), "recent_30");
  assert.equal(uaCallRecencyTier("2026-06-10T00:00:00Z", NOW), "recent_60");
  assert.equal(uaCallRecencyTier("2026-01-01T00:00:00Z", NOW), "older");
  assert.equal(uaCallRecencyTier(null, NOW), "never");
});

test("X16.6a: a proven caller passes; no-history is flagged not excluded; no record converts", () => {
  assert.equal(riskDestinationGate("UA", "2026-05-01T00:00:00Z", 90).verdict, "pass");
  const noData = riskDestinationGate("UA", null, null);
  assert.equal(noData.verdict, "no_data");
  assert.match(noData.reason, /no data ≠ never called/);
  const conv = riskDestinationGate("UA", null, 90);
  assert.equal(conv.verdict, "would_need_converting");
  assert.match(conv.reason, /never silently dropped/);
});

test("X16.6a NEVER generalizes: ordinary ports pass by construction", () => {
  for (const cls of ["TR", "EG", "BR"]) {
    const r = riskDestinationGate(cls, null, 90);
    assert.equal(r.verdict, "pass", cls);
    assert.match(r.reason, /never generalizes/);
  }
  assert.ok(RISK_DESTINATION_CLASSES.has("UA") && RISK_DESTINATION_CLASSES.has("RU"));
  assert.equal(RISK_DESTINATION_CLASSES.size, 2, "the risk list is a code decision, not a config drift");
});
