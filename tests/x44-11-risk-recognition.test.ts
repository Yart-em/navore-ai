import { test } from "node:test";
import assert from "node:assert/strict";
import { orderRiskLegs, loadRiskAreas } from "../lib/engine/matching/risk-gates";
import { RISK_AREAS } from "../lib/engine/matching/x40-config";

// ═══ X44.11 layer 1 — GEOMETRIC recognition, tokens demoted to a hint ═══

test("the SOW's live miss is dead: UAORL load + SYLTK discharge fires BOTH legs from country prefixes alone", () => {
  // neither code appears in any token list requirement — the LOCODE country
  // prefix is the match (UA → ukraine, SY → syria)
  const legs = orderRiskLegs({ load_port: "UAORL", disch_port: "SYLTK" });
  const keys = legs.map((l) => l.key).sort();
  assert.ok(keys.includes("ukraine"), `ukraine must fire on UAORL (got ${keys.join(",")})`);
  assert.ok(keys.includes("syria"), `syria must fire on SYLTK (got ${keys.join(",")})`);
});

test("gate_mode split: ua-danube is flag_premium (never a kill), syria discharge GATES, venezuela is a sanctions flag", () => {
  const ua = RISK_AREAS.ukraine;
  const sy = RISK_AREAS.syria;
  const ve = RISK_AREAS.venezuela;
  assert.equal(ua.gate_mode, "flag_premium");
  assert.equal(sy.gate_mode, "gate");
  assert.deepEqual(sy.kinds?.slice().sort(), ["sanctions", "war"], "syria is war + sanctions (X44.11 data-now)");
  assert.equal(ve.gate_mode, "flag_sanctions");
  assert.deepEqual(ve.kinds, ["sanctions"], "sanctions are COMPLIANCE — never behavioral, never inherited");
  // the lane's gate filter: only war/piracy GATE areas qualify behaviorally
  const gateable = (a: typeof ua) => (a.gate_mode ?? "gate") === "gate" && (a.kinds ?? ["war"]).some((k) => k === "war" || k === "piracy");
  assert.equal(gateable(ua), false, "ukraine must never behavioral-gate the desk's own corridor");
  assert.equal(gateable(sy), true);
  assert.equal(gateable(ve), false);
});

test("coordinates match where names cannot: a load at Novorossiysk's box fires russia with a useless port string", () => {
  const legs = orderRiskLegs({ load_port: "the terminal", load_lat: 44.7, load_lon: 37.8 });
  assert.ok(legs.some((l) => l.key === "russia"), "the port box decides, not the string");
});

test("tokens survive as a hint for free-text ports, and excludes still kill the wrong Tripoli", () => {
  assert.ok(orderRiskLegs({ load_port: "novorossiysk anch" }).some((l) => l.key === "russia"));
  assert.ok(!orderRiskLegs({ disch_port: "tripoli lebanon" }).some((l) => l.key === "libya"), "order_excludes checked first");
  assert.ok(orderRiskLegs({ disch_port: "tripoli" }).some((l) => l.key === "libya"), "a bare Tripoli still fires loudly");
});

test("free text never country-matches by accident; an untouched order fires nothing", () => {
  assert.equal(orderRiskLegs({ load_port: "SANTOS BRAZIL", disch_port: "ROTTERDAM" }).length, 0);
  // "SYDNEY" is not a LOCODE — its first two letters must NOT read as Syria
  assert.equal(orderRiskLegs({ disch_port: "SYDNEY" }).some((l) => l.key === "syria"), false);
});

// ═══ loadRiskAreas — the table is the authority, the const the LOUD fallback ═══

const fakeDb = (rows: unknown, error: { message: string } | null = null) => ({
  from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: rows, error }) }) }),
});

test("loadRiskAreas maps table rows to RiskArea (kinds from kind+sanctions, corridor bbox, boxes)", async () => {
  const { areas, note } = await loadRiskAreas(fakeDb([
    { key: "syria", kind: "war", area_type: "call", gate_mode: "gate", countries: ["SY"], codes: ["SYLTK"], excludes: [], sanctions: true, boxes: { latakia: [35.4, 35.6, 35.7, 35.9] }, corridor_bbox: null, port_tokens: ["latakia"], status: "confirmed" },
    { key: "goa", kind: "piracy", area_type: "transit", gate_mode: "gate", countries: [], codes: [], excludes: [], sanctions: false, boxes: {}, corridor_bbox: [11.0, 15.5, 41.5, 52.5], port_tokens: [], status: "confirmed" },
  ]) as never);
  assert.equal(note, null);
  const sy = areas.find((a) => a.key === "syria")!;
  assert.deepEqual(sy.kinds?.slice().sort(), ["sanctions", "war"]);
  assert.ok(sy.port_boxes?.latakia);
  const goa = areas.find((a) => a.key === "goa")!;
  assert.equal(goa.type, "transit");
  assert.deepEqual(goa.bbox, [11.0, 15.5, 41.5, 52.5]);
});

test("a failed or empty table degrades LOUDLY to the const — never to zero gates", async () => {
  const failed = await loadRiskAreas(fakeDb(null, { message: "boom" }) as never);
  assert.ok(failed.areas.length >= 7, "fallback carries the full const");
  assert.match(failed.note!, /FAILED/);
  const empty = await loadRiskAreas(fakeDb([]) as never);
  assert.ok(empty.areas.length >= 7);
  assert.match(empty.note!, /EMPTY/);
});

test("proposed rows load and carry their status — the gate labels, never silently promotes", async () => {
  const { areas } = await loadRiskAreas(fakeDb([
    { key: "somewhere", kind: "war", area_type: "call", gate_mode: "gate", countries: ["XX"], codes: [], excludes: [], sanctions: false, boxes: {}, corridor_bbox: null, port_tokens: [], status: "proposed" },
  ]) as never);
  assert.equal(areas[0].status, "proposed");
});
