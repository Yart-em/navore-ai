/**
 * X40.5c/X40.5d — the behavioural gates and the trapped fleet. The pure gate
 * is probed directly (track scan, free pass, inheritance boundaries, dwell,
 * blocked ports); the lane integration runs end to end with injected track
 * and operator evidence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  orderRiskLegs, blockedPort, scanTrack, currentVoyagePass, runRiskGate, dwellQuarantine,
  type TrackEvidence,
} from "../lib/engine/matching/risk-gates";
import { RISK_AREAS } from "../lib/engine/matching/x40-config";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

/* ── order → legs ── */

test("orderRiskLegs: a port call triggers its area, a corridor crossing triggers GoA, no touch no gate", () => {
  const legs = orderRiskLegs({ load_port: "Tuapse", disch_port: "Saleef", corridor_crossings: ["red_sea"] });
  assert.deepEqual(legs.map((a) => a.key).sort(), ["goa", "russia", "yemen"].sort());
  assert.deepEqual(orderRiskLegs({ load_port: "Santos", disch_port: "Rotterdam" }), []);
  assert.deepEqual(orderRiskLegs({ load_port: "Santos", disch_port: "Djibouti", corridor_crossings: ["red_sea"] }).map((a) => a.key), ["goa"]);
});

test("X40.5d: the blocked list, by name, code and coordinates", () => {
  assert.equal(blockedPort({ text: "discharging MYKOLAIV 2/5" }), "mykolaiv");
  assert.equal(blockedPort({ code: "NIKA TERA" }), "nika tera");
  assert.equal(blockedPort({ lat: 46.95, lon: 32.0 }), "nika tera", "the nested terminal names ITSELF, not the parent port (audit accuracy)");
  assert.equal(blockedPort({ code: "UAMYK" }), "mykolaiv", "the UN/LOCODE form is blocked too — code-normalized ports can't slip through");
  assert.equal(blockedPort({ text: "novorossiysk" }), null);
  assert.equal(blockedPort({ lat: 44.7, lon: 37.8 }), null);
});

/* ── the track scan ── */

test("scanTrack: a corridor takes ANY position; a call needs port-stay speed; the window stops the scan", () => {
  const now = new Date("2026-08-04T00:00:00Z");
  const goa = RISK_AREAS.goa;
  const stream = [
    { lat: 12.5, lon: 47.0, speed: 14, at: "2026-06-01T00:00:00Z" },   // inside GoA, fast — counts for transit
    { lat: 44.0, lon: 39.15, speed: 12, at: "2026-05-01T00:00:00Z" },  // inside the Tuapse box, FAST — not a call
    { lat: 44.0, lon: 39.15, speed: 0.8, at: "2025-01-01T00:00:00Z" }, // a call, but 19 months back — outside the window
  ];
  assert.equal(scanTrack(goa, stream, now)?.at, "2026-06-01T00:00:00Z", "any corridor position passes a transit leg");
  assert.equal(scanTrack(RISK_AREAS.russia, stream, now), null, "a fast pass is not a port call, and the window cut the old one");
  const withCall = [...stream, { lat: 44.0, lon: 39.15, speed: 1.1, at: "2026-03-10T00:00:00Z" }];
  assert.equal(scanTrack(RISK_AREAS.russia, withCall, now)?.at, "2026-03-10T00:00:00Z", "port-stay speed in the box, inside 12 months");
});

test("currentVoyagePass: dep/dest in the area, or a live position in the corridor, passes the leg for free", () => {
  assert.equal(currentVoyagePass(RISK_AREAS.goa, { inCorridor: "goa" }), true, "she is IN the corridor now");
  assert.equal(currentVoyagePass(RISK_AREAS.russia, { dest: "TUAPSE" }), true);
  assert.equal(currentVoyagePass(RISK_AREAS.russia, { dest: "CONSTANTZA" }), false);
  assert.equal(currentVoyagePass(RISK_AREAS.yemen, { dep: "SALEEF" }), true);
  assert.equal(currentVoyagePass(RISK_AREAS.goa, null), false);
});

/* ── the gate, two passes ── */

const NOW = new Date("2026-08-04T00:00:00Z");
const GOA_LEG = [RISK_AREAS.goa];

test("pass 1: the current-voyage free pass and the 12-month history prove hulls; nothing else does", () => {
  const r = runRiskGate(GOA_LEG, [
    { imo: 1, name: "FREE-PASS", operator: "Op A", operator_as_of: "2026-01-01", track: { portCalls: [], corridorPresence: [], currentLeg: { inCorridor: "goa" } } },
    { imo: 2, name: "HISTORY", operator: "Op B", operator_as_of: "2026-01-01", track: { portCalls: [], corridorPresence: [{ corridor: "goa", at: "2026-02-01T00:00:00Z" }] } },
    { imo: 3, name: "OLD-ONLY", operator: "Op C", operator_as_of: "2026-01-01", track: { portCalls: [], corridorPresence: [{ corridor: "goa", at: "2024-01-01T00:00:00Z" }] } },
    { imo: 4, name: "NOTHING", operator: "Op D", operator_as_of: "2026-01-01", track: null },
  ], NOW);
  assert.equal(r.verdicts.get(1)!.status, "proven");
  assert.equal(r.verdicts.get(2)!.status, "proven");
  assert.equal(r.verdicts.get(3)!.status, "unproven", "19 months back is outside the evidence window");
  assert.equal(r.verdicts.get(4)!.status, "unproven");
  assert.deepEqual([...r.proven_operators.keys()].sort(), ["co:name:op a", "co:name:op b"], "only the proven build the operator set — keyed X39.6-normalized, displayed verbatim");
});

test("pass 2: fleet-mates INHERIT — current controller only, one area, never silently clean", () => {
  const candidates = [
    { imo: 1, name: "PROVEN-SISTER", operator: "LDC", operator_as_of: "2026-06-01", track: { portCalls: [], corridorPresence: [], currentLeg: { inCorridor: "goa" } } },
    { imo: 2, name: "FLEET-MATE", operator: "LDC", operator_as_of: "2026-06-01", track: null },
    { imo: 3, name: "SOLD-LAST-MONTH", operator: "LDC", operator_as_of: "2024-01-01", track: null },
    { imo: 4, name: "NO-CONTROLLER-RECORD", operator: "LDC", operator_as_of: null, track: null },
    { imo: 5, name: "STRANGER", operator: "Other Ltd", operator_as_of: "2026-06-01", track: null },
  ];
  const r = runRiskGate(GOA_LEG, candidates, NOW);
  assert.equal(r.verdicts.get(2)!.status, "inherited");
  assert.ok(r.verdicts.get(2)!.legs[0].inherited_via?.includes("LDC"), "flagged with the operator and the sister");
  assert.ok(r.verdicts.get(2)!.legs[0].basis.includes("NEVER inherited"), "compliance is never inherited — the note rides");
  assert.equal(r.verdicts.get(3)!.status, "inherited_unverified", "a stale controller record breaks it — the willingness left with the seller");
  assert.equal(r.verdicts.get(4)!.status, "inherited_unverified", "an absent record never silently equals a clean pass");
  assert.equal(r.verdicts.get(5)!.status, "unproven", "no fleet-mate, no inheritance");
});

test("X40.5d.3: presence in a blocked port is evidence of NOTHING — neither gate proof nor inheritance seed", () => {
  const r = runRiskGate(GOA_LEG, [
    { imo: 1, name: "NEW CHALLENGE", operator: "LDC", operator_as_of: "2026-06-01", track: { portCalls: [], corridorPresence: [], currentLeg: { dest: "MYKOLAIV" } }, blocked_presence: "mykolaiv" },
    { imo: 2, name: "PANDA", operator: "LDC", operator_as_of: "2026-06-01", track: null, blocked_presence: "mykolaiv" },
  ], NOW);
  assert.equal(r.verdicts.get(1)!.status, "unproven", "the fossil destination predates the blockade");
  assert.equal(r.proven_operators.size, 0, "and it seeds NO operator set — the trapped fleet proves nothing");
  assert.equal(r.verdicts.get(2)!.status, "unproven", "and never inherits either");
});

test("dwellQuarantine: past 45 days at one spot = laid-up, regardless of every other signal", () => {
  assert.ok(dwellQuarantine(1460)?.includes("laid-up"), "NEW CHALLENGE's four years");
  assert.ok(dwellQuarantine(46));
  assert.equal(dwellQuarantine(10), null);
  assert.equal(dwellQuarantine(null), null, "no dwell evidence is NOT evidence of motion — named, never assumed");
});

/* ── the lane, integrated ── */

const NOW_ISO = "2026-08-03T00:00:00.000Z";

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: new Date(NOW_ISO),
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      return ["TRISK", "GIGIB", "BRIGI", "BRSSZ", "NLRTM"].includes(k) ? k : null;
    },
    classHire: () => ({ hire_usd_day: 17200, basis: "test hire" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 17000, basis: "test index" }),
    warRisk: () => ({ usd: 0, basis: "test war" }),
    portCosts: () => ({ usd: 50000, basis: "test ports" }),
    riskZone: () => ({ level: 3, note: "test risk zone" }),
    ...over,
  };
}

const RISK_ORDER: LaneOrder = {
  qty_mt: 42000, stowage_factor: 1.2, commodity: "wheat",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-08-20", laycan_to: "2026-08-30",
  freight_idea_usd_mt: 45, // gross 1.89M — the $472k cap clears PROVEN's Gibraltar reposition, so the RISK gate is the deciding stage
};

test("the lane: the behavioural gate qualifies by track and fleet — unproven KEEPS with the Cape priced (X42.33q)", async () => {
  const fleet: LaneFleetRow[] = [
    // proven by current-voyage evidence (the injected track has her IN the
    // corridor now); open at Itaguai so gate 2 is not the deciding stage
    { imo: 9000001, name: "PROVEN", dwt: 45000, built_year: 2012, confidence: 0.8,
      position: { lat: 12.5, lon: 47.0, status: "underway", draught_m: 7.5, destination_text: "FOR ORDERS", open_port_code: "BRIGI" } },
    // her fleet-mate, unproven alone, inherits through the fresh controller record
    { imo: 9000002, name: "FLEET-MATE", dwt: 45500, built_year: 2011, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
    // no track, no operator link — X42.33(q): KEPT with the re-route priced,
    // never just killed (the GOA gate emptied Jorf's board)
    { imo: 9000003, name: "STRANGER", dwt: 46000, built_year: 2013, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const trackFor = async (imo: number): Promise<TrackEvidence | null> =>
    imo === 9000001 ? { portCalls: [], corridorPresence: [], currentLeg: { inCorridor: "goa" } } : null;
  const operatorFor = async (imo: number) =>
    imo === 9000001 ? { name: "LDC", as_of: "2026-06-01" } : imo === 9000002 ? { name: "LDC", as_of: "2026-06-01" } : { name: "Other Ltd", as_of: "2026-06-01" };
  const env = testEnv({
    trackFor, operatorFor,
    zoneFlagsFor: () => ["red_sea"],
    routeAvoidNm: () => 9200, // the Cape around — vs the 5,405 nm gated lane
  });
  const r = await runTonnageLane(RISK_ORDER, fleet, env);
  const names = r.candidates.map((c) => c.name);
  assert.ok(names.includes("PROVEN") && names.includes("FLEET-MATE"), "proven by track and inherited via the operator");
  assert.ok(names.includes("STRANGER"), "X42.33(q): unproven is KEPT — re-route, never just kill");
  const stranger = r.candidates.find((c) => c.name === "STRANGER")!;
  assert.equal(stranger.risk_gate?.status, "unproven");
  assert.ok(stranger.reroute != null, "the Cape alternative is priced on her row");
  assert.ok(stranger.reroute!.avoided.includes("goa"), "the failed leg is NAMED");
  assert.ok(stranger.reroute!.extra_days! > 3, "+days shown");
  assert.ok(stranger.flags.some((f) => f.includes("unproven in goa")), "the fact rides the row");
  assert.ok(!r.dropped.some((d) => d.name === "STRANGER" && d.stage === "risk_gate"), "kill-don't-reroute is dead");
  // X42.33(q): BOTH breakevens on the row — "BE 16.80 vs 13.70"
  const rr = stranger.reroute!;
  assert.ok(rr.be_direct_usd_mt != null && rr.be_rerouted_usd_mt != null, "both breakevens are carried");
  assert.ok(rr.be_rerouted_usd_mt! > rr.be_direct_usd_mt!, "the Cape way round costs more");
  assert.equal(
    Math.round((rr.be_direct_usd_mt! + rr.extra_usd_mt!) * 100) / 100,
    rr.be_rerouted_usd_mt,
    "the re-routed BE IS the direct BE plus the re-route's own $/mt — arithmetic shown, not asserted",
  );
  assert.match(rr.note, /BE .* vs .* direct/, "the desk sees the comparison, not just a delta");
  assert.equal(stranger.be_freight_usd_mt, rr.be_rerouted_usd_mt,
    "the row RANKS on the voyage she can actually make — the gated figure never ranks her");
  const fm = r.candidates.find((c) => c.name === "FLEET-MATE")!;
  assert.equal(fm.risk_gate?.status, "inherited");
  assert.ok(fm.flags.some((f) => f.includes("LDC")), "inherited_via rides the row");
  assert.ok(r.headlines.some((h) => h.includes("inherit")), "the inheritance is a list-level surface");
  assert.ok(r.headlines.some((h) => h.includes("KEPT with the Cape alternative")), "the headline reports reroutes, not kills");
});

test("the lane: NEW CHALLENGE and PANDA — blocked destination and blocked position quarantine FIRST (the trapped fleet)", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000004, name: "NEW CHALLENGE", dwt: 45000, built_year: 2009, confidence: 0.8,
      position: { lat: 46.95, lon: 32.0, status: "moored", draught_m: 7.4, destination_text: "FOR ORDERS" } },
    { imo: 9000005, name: "PANDA", dwt: 45500, built_year: 2010, confidence: 0.8, days_stationary: 1460,
      position: { lat: -23.0, lon: -44.0, status: "moored", draught_m: 7.5, destination_text: "MYKOLAIV" } },
  ];
  const r = await runTonnageLane(RISK_ORDER, fleet, testEnv({ zoneFlagsFor: () => ["red_sea"] }));
  assert.equal(r.candidates.length, 0, "neither is tonnage");
  assert.equal(r.unresolved.length, 2);
  assert.ok(r.unresolved.some((u) => u.reason.includes("blocked port")), "the fossil AIS is named");
  assert.ok(r.unresolved.some((u) => u.reason.includes("laid-up")), "and the four-year dwell");
});

test("the lane: a risk-touching order with NO evidence wired is loud, never a silent pass", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000006, name: "UNQUALIFIED", dwt: 45000, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const r = await runTonnageLane(RISK_ORDER, fleet, testEnv({ zoneFlagsFor: () => ["red_sea"] }));
  assert.equal(r.candidates.length, 1, "nothing was dropped — but nothing was qualified either");
  assert.ok(r.headlines.some((h) => h.includes("RISK GATE UNWIRED")), "the unwired gate is a headline, never a silent pass");
  assert.ok(r.candidates[0].flags.some((f) => f.includes("NOT run")));
});

/* ── the X40.5c/5d bounty round: regressions pinned ── */

test("bounty #2: AIS garbage is not evidence — SERENITY is not Reni, TAMANDARE is not Taman, DAMADEN MARU is not Aden", () => {
  assert.equal(currentVoyagePass(RISK_AREAS.ukraine, { dest: "SERENITY" }), false);
  assert.equal(currentVoyagePass(RISK_AREAS.russia, { dest: "TAMANDARE" }), false);
  assert.equal(currentVoyagePass(RISK_AREAS.yemen, { dest: "DAMADEN MARU" }), false);
  assert.equal(currentVoyagePass(RISK_AREAS.ukraine, { dest: "RENI" }), true, "a real Reni passes, token-exact");
  assert.equal(currentVoyagePass(RISK_AREAS.russia, { dest: "ST PETERSBURG" }), true, "multi-word ports match as sequences");
  assert.equal(currentVoyagePass(RISK_AREAS.libya, { dest: "TRIPOLI LEBANON" }), false, "the Lebanon Tripoli is not Libya's — the area's own name is the boundary");
});

test("bounty #1: the GoA leg fires on a Yemen call, on gulf_of_aden/bab_el_mandeb crossings, and on UN/LOCODE order ports", () => {
  assert.deepEqual(orderRiskLegs({ load_port: "Santos", disch_port: "Saleef" }).map((a) => a.key).sort(), ["goa", "yemen"], "a Saleef order needs BOTH legs (X40.5c's Tuapse-Ferts shape)");
  assert.deepEqual(orderRiskLegs({ load_port: "Santos", disch_port: "Djibouti", corridor_crossings: ["gulf_of_aden", "bab_el_mandeb"] }).map((a) => a.key).sort(), ["goa"]);
  assert.deepEqual(orderRiskLegs({ load_port: "BRSSZ", disch_port: "YESLF" }).map((a) => a.key).sort(), ["goa", "yemen"], "the code-normalized order is not invisible");
  assert.deepEqual(orderRiskLegs({ load_port: "Santos", disch_port: "TRIPOLI LEBANON" }), [], "Lebanon's Tripoli triggers no Libya gate");
});

test("bounty #3: an evidence error is a headline and a kept candidate — never a mass drop reading 'observed track or nothing'", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000010, name: "DB-VICTIM", dwt: 45000, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const env = testEnv({
    trackFor: async () => { throw new Error("db down: connection reset"); },
    operatorFor: async () => null,
    zoneFlagsFor: () => ["red_sea"],
  });
  const r = await runTonnageLane(RISK_ORDER, fleet, env);
  assert.equal(r.candidates.length, 1, "kept — an infrastructure failure is not a behavioural verdict");
  assert.ok(r.headlines.some((h) => h.includes("EVIDENCE ERRORS") && h.includes("connection reset")), "the failure is in the headlines");
  assert.ok(r.candidates[0].flags.some((f) => f.includes("UNAVAILABLE")));
  assert.equal(r.dropped.filter((d) => d.stage === "risk_gate").length, 0, "nothing drops on a missing answer");
});

test("bounty #9: inheritance keys on the normalized controller — 'ldc' inherits from 'LDC', and the company-IMO rung outranks both", () => {
  const r = runRiskGate(GOA_LEG, [
    { imo: 1, name: "PROVEN", operator: "LDC", operator_as_of: "2026-06-01", track: { portCalls: [], corridorPresence: [], currentLeg: { inCorridor: "goa" } } },
    { imo: 2, name: "LOWERCASE", operator: "ldc", operator_as_of: "2026-06-01", track: null },
    { imo: 3, name: "SUFFIXED", operator: "LDC Ltd", operator_as_of: "2026-06-01", track: null },
    { imo: 4, name: "IMO-KEYED", operator: "Something Else Entirely", operator_imo: 5555555, operator_as_of: "2026-06-01", track: null },
    { imo: 5, name: "IMO-PROVEN", operator: "Different Name Co", operator_imo: 5555555, operator_as_of: "2026-06-01", track: { portCalls: [], corridorPresence: [], currentLeg: { inCorridor: "goa" } } },
  ], NOW);
  assert.equal(r.verdicts.get(2)!.status, "inherited", "the X39.6 normalizer joins the casing");
  assert.equal(r.verdicts.get(3)!.status, "inherited", "the legal-form stopword joins the suffix");
  assert.equal(r.verdicts.get(4)!.status, "inherited", "rung 1 (company IMO) is the identity, the name is decoration");
});

test("bounty #10: 'unwatched' and 'watched-absent' are different claims on the drop reason", () => {
  const r = runRiskGate(GOA_LEG, [
    { imo: 1, name: "UNWATCHED", track: null },
    { imo: 2, name: "WATCHED-ABSENT", track: { portCalls: [], corridorPresence: [], currentLeg: { dest: "CONSTANTZA" } } },
  ], NOW);
  assert.ok(r.verdicts.get(1)!.legs[0].basis.includes("unwatched"), "no data ≠ no presence");
  assert.ok(r.verdicts.get(2)!.legs[0].basis.includes("provably absent"));
});

test("bounty #7: a half-wired gate says what is OFF", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000011, name: "PARTIAL", dwt: 45000, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const env = testEnv({ trackFor: async () => null, zoneFlagsFor: () => ["red_sea"] });
  const r = await runTonnageLane(RISK_ORDER, fleet, env);
  assert.ok(r.headlines.some((h) => h.includes("partially wired") && h.includes("operator evidence")), "inheritance-off is declared, never silent");
});

/* ── the verify round's own regressions, pinned ── */

test("verify NEW-2: a bare 'Tripoli' fires the gate loudly; 'tripoli lebanon' is still not Libya", () => {
  assert.deepEqual(orderRiskLegs({ disch_port: "Tripoli" }).map((a) => a.key), ["libya"], "the area's headline port fires");
  assert.deepEqual(orderRiskLegs({ disch_port: "Tripoli, Libya" }).map((a) => a.key), ["libya"]);
  assert.deepEqual(orderRiskLegs({ disch_port: "TRIPOLI LEBANON" }), [], "the Lebanon Tripoli is killed explicitly, not by losing the name");
  assert.equal(currentVoyagePass(RISK_AREAS.libya, { dest: "TRIPOLI" }), true);
  assert.equal(currentVoyagePass(RISK_AREAS.libya, { dest: "TRIPOLI LEBANON" }), false);
});

test("verify NEW-3: a vessel name WITH A COLON keeps her kept-on-error protection", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000012, name: "MV FOO:BAR", dwt: 45000, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const env = testEnv({
    trackFor: async () => { throw new Error("db down"); },
    operatorFor: async () => null,
    zoneFlagsFor: () => ["red_sea"],
  });
  const r = await runTonnageLane(RISK_ORDER, fleet, env);
  assert.equal(r.candidates.length, 1, "a colon in her name must not defeat the kept-on-error rule");
  assert.ok(r.candidates[0].flags.some((f) => f.includes("UNAVAILABLE")));
  assert.equal(r.dropped.filter((d) => d.stage === "risk_gate").length, 0);
});

test("verify NEW-1/#4 residual: the dwell window is TIME-bounded — a dense watched ship 60 days at one spot quarantines", () => {
  // the route's dwell block needs 60 days of evidence for a dense ship; the
  // pure rule already fires on any populated value > 45 — this pins the
  // remaining contract: the computation is time-windowed, not row-bounded
  const src = require("node:fs").readFileSync("app/api/workers/tonnage-lane/route.ts", "utf8");
  assert.ok(src.includes("60 * 86_400_000"), "the dwell window is 60 days of time, not 30 rows");
  assert.ok(!src.includes(".limit(30)"), "no row-bounded window survives");
  assert.ok(src.includes("ascending: true"), "the oldest-in-window query decides the long-dwell case");
});
