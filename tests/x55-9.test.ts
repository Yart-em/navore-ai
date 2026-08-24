/**
 * X55.9 — one willingness read path (X40.5d/X44.11 win; the disjoint copy
 * closes). The dwell quarantine, the blocked-port trio and the
 * UA_CREDIT_PORTS allowlist live in ONE shared module
 * (lib/engine/matching/willingness.ts) consumed by BOTH the x40 lane and the
 * copilot open-tonnage instrument: a lane-quarantined hull (dwell >45d, a
 * fossil Mykolaiv-class position) reads the SAME verdict in chat as on the
 * board — named, never a silent divergence. The UA-call bonus stays safe
 * from blocked-port credit by the allowlist construction, enforced in code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { willingnessRiskVerdict, isUaCreditPort, UA_CREDIT_PORTS } from "../lib/engine/matching/willingness";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";
import { getCapability } from "../lib/copilot/registry";
import { fakeSupabase } from "./fake-supabase";

const NOW = new Date("2026-08-24T12:00:00.000Z");
const dAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

/* The shared fixture: one FOSSIL (60 days at Mykolaiv, destination MYKOLAIV,
 * a fix inside the blocked bbox), one clean hull (2 days at Constanța), one
 * UA call OFF the credit list (Odesa), one ON it (Reni). */

const fossilVerdictInput = {
  daysStationary: 60,
  position: { lat: 46.95, lon: 32.0 },
  destinationText: "MYKOLAIV",
} as const;

test("the shared verdict: the lane's own order and strings (dwell → sitting → destination → open)", () => {
  const v = willingnessRiskVerdict({ ...fossilVerdictInput });
  assert.ok(v.quarantined);
  assert.ok(v.reason!.includes("laid-up"), "dwell leads, exactly as the lane ran it");
  assert.equal(v.reasons.length, 3, "every failing check is named — dwell, the blocked position, the blocked destination");
  assert.ok(v.reasons[1].includes("position is nika tera (blocked port)"));
  assert.ok(v.reasons[2].includes("destination is mykolaiv (blocked port)"));
  // no dwell evidence is NOT evidence of motion (X40.5d's own honesty rule)
  assert.equal(willingnessRiskVerdict({ daysStationary: null }).quarantined, false);
  assert.equal(willingnessRiskVerdict({ daysStationary: 45 }).quarantined, false, "the boundary itself is not past the limit");
  assert.equal(willingnessRiskVerdict({ daysStationary: 46 }).quarantined, true);
  // a clean hull clears
  assert.equal(
    willingnessRiskVerdict({ daysStationary: 2, position: { lat: -23, lon: -44 }, destinationText: "FOR ORDERS", openPortCode: "ROCND" }).quarantined,
    false,
  );
});

test("the allowlist construction is pinned: Reni/Izmail/Ust-Dunaysk ONLY — a UA port off the list earns nothing", () => {
  assert.deepEqual([...UA_CREDIT_PORTS].sort(), ["UAIZM", "UAREN", "UAUST"], "the X23.7 set, verbatim");
  assert.equal(isUaCreditPort("UAREN"), true);
  assert.equal(isUaCreditPort("uaizm"), true, "code-normalized");
  assert.equal(isUaCreditPort("UAODS"), false, "Odesa is a Ukrainian call but NOT a credit port (X23.7)");
  assert.equal(isUaCreditPort("UAMYK"), false, "Mykolaiv — blocked, never credited");
  assert.equal(isUaCreditPort("ROSUL"), false, "Sulina is Romanian territory — Danube-system evidence, never UA credit");
  assert.equal(isUaCreditPort(null), false);
});

test("wiring: BOTH read paths consume the one shared module — no disjoint copy survives", () => {
  const lane = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
  assert.ok(lane.includes('from "./willingness"'), "the lane imports the shared module");
  assert.ok(lane.includes("willingnessRiskVerdict({"), "the lane runs the shared verdict");
  const laneCode = lane.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(!laneCode.includes("dwellQuarantine("), "the lane no longer carries its own dwell-check call");

  const registry = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.ok(registry.includes('from "@/lib/engine/matching/willingness"'), "the copilot instrument imports the SAME module");
  assert.ok(registry.includes("willingnessRiskVerdict({"), "the instrument applies the same verdict to every candidate");
  assert.ok(registry.includes("isUaCreditPort("), "the allowlist is enforced in code, not only by SQL construction");
  assert.ok(!registry.includes('UA_CREDIT_PORTS } from "@/lib/discovery/rings"'), "the instrument reads the allowlist through the shared module");

  const willingness = readFileSync(new URL("../lib/engine/matching/willingness.ts", import.meta.url), "utf8");
  assert.ok(willingness.includes("export { UA_CREDIT_PORTS }"), "one allowlist, re-exported from its rings home — a local copy would drift (N6)");
});

/* ── behavioral, both directions: the fixture hull reads identically ── */

const ORDER: LaneOrder = {
  qty_mt: 42000, stowage_factor: 1.2, commodity: "wheat",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-09-10", laycan_to: "2026-09-20",
  freight_idea_usd_mt: 45,
};

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: NOW,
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

test("the fossil reads the SAME verdict on the board and in chat — and clean hulls diverge in neither", async () => {
  // ── the board (the x40 lane)
  const fleet: LaneFleetRow[] = [
    { imo: 9000004, name: "FOSSIL", dwt: 45000, built_year: 2009, confidence: 0.8, days_stationary: 60,
      position: { lat: 46.95, lon: 32.0, status: "moored", draught_m: 7.4, destination_text: "MYKOLAIV" } },
    { imo: 9000005, name: "CLEAN", dwt: 45500, built_year: 2011, confidence: 0.8, days_stationary: 2,
      position: { lat: -23.0, lon: -44.0, status: "anchored", draught_m: 7.6, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const lane = await runTonnageLane(ORDER, fleet, testEnv());
  const fossilOnBoard = lane.unresolved.find((u) => u.name === "FOSSIL");
  assert.ok(fossilOnBoard, "the lane quarantines the fossil");
  assert.ok(fossilOnBoard!.reason.includes("laid-up"), "dwell quarantine — X40.5d");
  assert.ok(!lane.unresolved.some((u) => u.name === "CLEAN"), "the clean hull is not quarantined on the board");

  // the lane's and the instrument's parameter mappings describe the same hull
  // → the same verdict (the instrument derives dwell from idle_hours)
  const chatSide = willingnessRiskVerdict({
    daysStationary: 1440 / 24, // idle_hours 1440 → days
    position: { lat: 46.95, lon: 32.0 },
    destinationCode: null,
    destinationText: "MYKOLAIV",
    openPortCode: "UAMYK",
  });
  assert.equal(chatSide.quarantined, true);
  assert.equal(chatSide.reason, fossilOnBoard!.reason, "the leading verdict is IDENTICAL on both planes");

  // ── chat (the copilot open-tonnage instrument)
  const { db } = fakeSupabase({
    open_tonnage_current: [],
    declared_opens: [],
    market_tonnage: [],
    evidence: [],
    port_calls: [
      { imo: 9000004, port: "UAMYK", first_seen_at: dAgo(60), last_seen_at: dAgo(0.1), departed_at: null },
      { imo: 9000005, port: "ROCND", first_seen_at: dAgo(2), last_seen_at: dAgo(0.1), departed_at: null },
      { imo: 9000006, port: "UAODS", first_seen_at: dAgo(3), last_seen_at: dAgo(0.1), departed_at: null },
      { imo: 9000007, port: "UAREN", first_seen_at: dAgo(3), last_seen_at: dAgo(0.1), departed_at: null },
    ],
    vessel_positions: [
      { imo: 9000004, draught_m: 7.4, destination_text: "MYKOLAIV", observed_at: dAgo(0.1), lat: 46.95, lon: 32.0 },
    ],
    vessels: [
      { imo: 9000004, summer_draft_m: 11.0, dwt: 45000 },
      { imo: 9000005, summer_draft_m: 11.2, dwt: 45500 },
      { imo: 9000006, summer_draft_m: 11.0, dwt: 45000 },
      { imo: 9000007, summer_draft_m: 10.6, dwt: 42000 },
    ],
    vessel_ownership: [],
  });
  const cap = getCapability("tonnage_search");
  assert.ok(cap, "the open-tonnage instrument exists");
  const res = await cap!.handler(
    {},
    { db: db as unknown as SupabaseClient, tenantId: "t1", deskId: null, now: NOW, threadIsPrivate: false },
  );
  const vessels = res.payload.vessels as Record<string, unknown>[];
  const imos = vessels.map((v) => v.imo as number);
  assert.ok(!imos.includes(9000004), "the lane-quarantined fossil never ranks in chat — before the fix she could read cohort-A here");
  const qGap = res.gaps.find((g) => g.includes("quarantined"));
  assert.ok(qGap, "the quarantine is a NAMED gap, never a silent absence");
  assert.ok(qGap!.includes("9000004"), "the hull is named");
  assert.ok(qGap!.includes(fossilOnBoard!.reason), "the board's own verdict string rides the chat read — one path (X55.9)");
  assert.ok(qGap!.includes("position is nika tera (blocked port)"), "and the blocked-port leg of the same verdict");

  // the other direction: hulls the lane does NOT quarantine rank in chat too
  assert.ok(imos.includes(9000005), "the clean hull ranks");
  assert.ok(imos.includes(9000006) && imos.includes(9000007), "the UA callers rank");

  // the allowlist construction, behaviorally: a UA port OFF the list gets no credit
  const odesa = vessels.find((v) => v.imo === 9000006)!;
  const reni = vessels.find((v) => v.imo === 9000007)!;
  assert.equal(odesa.ua_call_recency, undefined, "Odesa earns NO willingness credit — off the X23.7 list");
  assert.ok(reni.ua_call_recency != null, "Reni earns it — on the list");
});
