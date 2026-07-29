import { test } from "node:test";
import assert from "node:assert/strict";
import { matchOpenMarker, OPEN_MARKERS } from "../lib/discovery/open-markers";
import { inferOpeningStates } from "../lib/engine/matching/ais-openings";
import { assignRing } from "../lib/discovery/rings";

/**
 * X14.2b destination-text open markers: "TO ORDER"-class broadcasts are
 * self-declared open signals — classified in the ladder regardless of
 * corridor evidence, lifted out of the cold bucket in the rings.
 */

const NOW = new Date("2026-07-28T12:00:00Z");

test("the dictionary: phrases match, port names never do, every entry cites its origin", () => {
  assert.equal(matchOpenMarker("TOORDER"), "TO ORDER");
  assert.equal(matchOpenMarker("TO ORDER"), "TO ORDER");
  assert.equal(matchOpenMarker("for orders"), "FOR ORDERS");
  assert.equal(matchOpenMarker("AWAITING ORDERS"), "AWAITING ORDERS");
  assert.equal(matchOpenMarker("CONSTANZA"), null);
  assert.equal(matchOpenMarker("ORDERLY POINT"), null, "a bare ORDER substring must not misfire");
  assert.equal(matchOpenMarker(null), null);
  assert.equal(matchOpenMarker(""), null);
  for (const m of OPEN_MARKERS) assert.ok(m.learnedFrom.length > 10, `${m.label} has no provenance — every addition cites the vessel/date`);
});

test("the PHRYGIA case: departed in ballast broadcasting TOORDER → open_signal with NO port (the absence is the signal)", () => {
  const openings = inferOpeningStates(
    [{ imo: 9633447, port: "ROSUL", first_seen_at: "2026-07-20T00:00:00Z", last_seen_at: "2026-07-24T00:00:00Z", departed_at: "2026-07-25T08:00:00Z" }],
    {
      ballastByImo: () => ({ state: "ballast" }),
      destinationByImo: () => null, // TOORDER resolves to no destination — by design
      openMarkerByImo: () => "TO ORDER",
      now: NOW,
    } as never,
  );
  assert.equal(openings.length, 1);
  assert.equal(openings[0].state, "open_signal");
  assert.equal(openings[0].open_port, null, "no readable open port exists — never the port she left");
  assert.equal(openings[0].open_marker, "TO ORDER");
  assert.match(openings[0].basis, /self-declared open/);
});

test("at a port below every threshold, the broadcast alone surfaces her; above the dwell threshold it rides the open basis", () => {
  const fresh = inferOpeningStates(
    [{ imo: 1, port: "ROCND", first_seen_at: "2026-07-28T06:00:00Z", last_seen_at: "2026-07-28T10:00:00Z", departed_at: null }],
    { openMarkerByImo: () => "FOR ORDERS", now: NOW } as never,
  );
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].state, "open_signal");
  assert.equal(fresh[0].open_port, "ROCND", "AT a port — her position is known");

  const dwelt = inferOpeningStates(
    [{ imo: 1, port: "ROCND", first_seen_at: "2026-07-26T06:00:00Z", last_seen_at: "2026-07-28T10:00:00Z", departed_at: null }],
    { openMarkerByImo: () => "FOR ORDERS", now: NOW } as never,
  );
  assert.equal(dwelt[0].state, "open");
  assert.match(dwelt[0].basis, /ALSO broadcasting "FOR ORDERS"/);
});

test("no marker, below threshold: the ladder emits nothing (unchanged pre-X14.2b behavior)", () => {
  const none = inferOpeningStates(
    [{ imo: 1, port: "ROCND", first_seen_at: "2026-07-28T06:00:00Z", last_seen_at: "2026-07-28T10:00:00Z", departed_at: null }],
    { openMarkerByImo: () => null, now: NOW } as never,
  );
  assert.equal(none.length, 0);
});

test("the rings: open_signal never lands cold — lifted to willingness-unknown-but-open, basin named when known", () => {
  const v = (over: object) => ({
    currentPort: null, currentBasin: null, state: "open_signal" as const, destination: null,
    ballastNm: null, lastRiskCallAt: null, now: NOW, ...over,
  });
  const cold = assignRing(v({}));
  assert.equal(cold.ring, 2);
  assert.match(cold.reason, /self-declared open/);
  const based = assignRing(v({ currentPort: "ROCND", currentBasin: "Black Sea" }));
  assert.equal(based.ring, 2);
  assert.match(based.reason, /Black Sea/, "the basin rides the reason — the shortlist shows both facts");
  // a stronger ring still wins: Danube-bound open_signal is Ring 1
  const inbound = assignRing(v({ destination: "UAIZM", state: "open_signal" as const }));
  assert.equal(inbound.ring, 1);
});

test("dictionary singulars and the dwelt-open ring lift (more evidence must never rank colder)", () => {
  assert.equal(matchOpenMarker("FOR ORDER"), "FOR ORDERS");
  assert.equal(matchOpenMarker("AWAIT ORDER"), "AWAITING ORDERS");
  // dwelt-open at a non-cascade port broadcasting a marker: the lift reads
  // the marker on ANY state — before the fix she ranked Ring 4 "cold",
  // contradicting her own basis
  const dwelt = assignRing({ currentPort: "USGPT", currentBasin: null, state: "open", open_marker: "TO ORDER", destination: null, ballastNm: null, lastRiskCallAt: null, now: NOW });
  assert.equal(dwelt.ring, 2);
  assert.equal(dwelt.via_open_marker, true);
  const disch = assignRing({ currentPort: "USGPT", currentBasin: null, state: "discharging", open_marker: "FOR ORDERS", destination: null, ballastNm: null, lastRiskCallAt: null, now: NOW });
  assert.equal(disch.ring, 2);
  // without the marker, the same state is honestly cold
  const cold = assignRing({ currentPort: "USGPT", currentBasin: null, state: "open", open_marker: null, destination: null, ballastNm: null, lastRiskCallAt: null, now: NOW });
  assert.equal(cold.ring, 4);
});
