/**
 * Funnel v2 (Market-Execution-SOW X2.1/X2.2/X2.3/X2.6) — the acceptance pins:
 * null-dwt kept; open date from the extracted open/ETA date, last-heard only
 * as a flagged fallback; early arrival priced as idle days, never dropped;
 * "open Skaw–Passero" matches Rotterdam.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { runMatchingFunnel, type CargoRequirement, type TonnageCandidate } from "../lib/engine/matching/funnel";
import { toCandidate, type OpenTonnageRow } from "../lib/engine/matching/candidates";
import { matchRange, rangeMembershipOf, resolvePositionText, PORT_RANGES } from "../lib/engine/matching/ranges";
import { gazetteerIndexOf, type GazetteerRow } from "../lib/engine/matching/gazetteer";
import { ARTIFACT_PORT_BASELINE } from "../lib/engine/matching/artifact-port-baseline";
import { matchPortCode } from "../lib/engine/matching/candidates";

/** X55.10: a fake gazetteer for the range pins — Rotterdam + Le Havre stand
 *  in for the ports table (the baseline's own coordinates). */
const gazRows = (rows: GazetteerRow[]) => gazetteerIndexOf(rows);
const GAZ_SKAW = gazRows([
  { code: "NLRTM", name: "Rotterdam", lat: 51.95, lon: 4.1 },
  { code: "BEANR", name: "Antwerp", lat: 51.44, lon: 3.58 },
]);
const GAZ_ECSA = gazRows([{ code: "BRSSZ", name: "Santos", lat: -23.99, lon: -46.3 }]);

const NOW = new Date("2026-07-26T00:00:00Z");
const REQ: CargoRequirement = {
  qty_mt: 50000,
  load_port: "NLRTM",
  laycan_from: "2026-08-10",
  laycan_to: "2026-08-20",
  min_dwt: 30000,
};

const cand = (over: Partial<TonnageCandidate>): TonnageCandidate => ({
  name: "MV TEST",
  dwt: 56732,
  confidence: 0.9,
  open_port: "BRSSZ",
  open_date: "2026-07-25",
  open_date_source: "sourced",
  ...over,
});

/* ─── X2.1: unknown dwt is unverified, never zero, never spec-dropped ─── */

test("X2.1: null dwt survives min_dwt spec with a flag — the 'dwt 0 below minimum' defect is dead", () => {
  const r = runMatchingFunnel(REQ, [cand({ dwt: null })], { now: NOW });
  assert.equal(r.dropped.filter((d) => d.reason.includes("dwt")).length, 0, "no dwt drop for an unknown dwt");
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].flags.some((f) => f.includes("dwt unverified")));
});

test("X2.1: a KNOWN dwt below minimum still drops loudly", () => {
  const r = runMatchingFunnel(REQ, [cand({ dwt: 25000 })], { now: NOW });
  assert.equal(r.survivors.length, 0);
  assert.ok(r.dropped[0].reason.includes("dwt 25000 below minimum 30000"));
});

test("X2.1: toCandidate stops coercing null → 0", () => {
  const row: OpenTonnageRow = { imo: 1, vessel_name: "MV X", dwt: null, vessel_class: null, current_score: 0.5, last_seen_at: "2026-07-24T10:00:00Z" };
  assert.equal(toCandidate(row, null, null).dwt, null);
});

/* ─── X2.2: open date = extracted open/ETA date, sourced ─── */

test("X2.2: extracted laycan_from wins and is flagged sourced; last-heard fallback is flagged assumed", () => {
  const row: OpenTonnageRow = { imo: 1, vessel_name: "MV X", dwt: 50000, vessel_class: null, current_score: 0.5, last_seen_at: "2026-07-24T10:00:00Z" };
  const sourced = toCandidate(row, { load_port: "Santos", laycan_from: "2026-08-01" }, null);
  assert.equal(sourced.open_date, "2026-08-01", "the vessel opens when the evidence says it opens, not when the email arrived");
  assert.equal(sourced.open_date_source, "sourced");

  const assumed = toCandidate(row, { load_port: "Santos" }, null);
  assert.equal(assumed.open_date, "2026-07-24");
  assert.equal(assumed.open_date_source, "assumed");
});

/* ─── X2.3: both laycan edges — early arrival priced, not dropped ─── */

test("X2.3: arrival weeks before laycan_from scores idle days instead of winning (the '3 weeks early scores best' defect)", () => {
  // Vessel already alongside the load area (NLRTM→NLRTM = 0 nm + 1 d buffer),
  // opening 2026-07-25 → ETA ~2026-07-26, ~15 days BEFORE laycan_from 2026-08-10.
  const r = runMatchingFunnel(REQ, [cand({ open_port: "NLRTM" })], { now: NOW });
  assert.equal(r.dropped.length, 0, "early arrival is never dropped");
  assert.equal(r.survivors.length, 1);
  const s = r.survivors[0];
  assert.ok(s.idle_days != null && s.idle_days > 10, `expected priced idle days, got ${s.idle_days}`);
  assert.ok(s.flags.some((f) => f.includes("before laycan_from")));
});

test("X2.3: arrival past laycan_to still drops with the routing math in the reason", () => {
  const r = runMatchingFunnel(REQ, [cand({ open_date: "2026-08-19" })], { now: NOW });
  assert.equal(r.survivors.length, 0);
  assert.ok(r.dropped[0].reason.includes("past laycan"));
});

test("laycan_to is END-OF-DAY: an ETA ON the cancelling date survives (the self-contradictory drop is dead)", () => {
  // Vessel at the load port itself: ETA = open + 1 d buffer = 2026-08-20,
  // which IS laycan_to. Date-only input must read end-of-day, not 00:00.
  const r = runMatchingFunnel(
    { ...REQ, laycan_from: "2026-08-10", laycan_to: "2026-08-20" },
    [cand({ open_port: "NLRTM", open_date: "2026-08-19" })],
    { now: NOW },
  );
  assert.equal(r.dropped.length, 0, r.dropped.map((d) => d.reason).join("; "));
  assert.equal(r.survivors.length, 1);
  // and the day AFTER the cancelling date still drops loudly
  const late = runMatchingFunnel(REQ, [cand({ open_port: "NLRTM", open_date: "2026-08-21" })], { now: NOW });
  assert.equal(late.survivors.length, 0);
});

/* ─── X2.6: range/area grammar ─── */

test("X2.6: 'Skaw-Passero' resolves as a RANGE containing Rotterdam (the acceptance pin)", () => {
  const range = matchRange("open Skaw–Passero".replace(/^open /, "")) ?? matchRange("Skaw-Passero");
  assert.ok(range, "alias must resolve");
  // X55.10: membership is the gazetteer's — the members carry coordinates
  const m = rangeMembershipOf(range, GAZ_SKAW);
  assert.ok(m.codes.includes("NLRTM"), "Rotterdam is in Skaw–Passero");
  assert.ok(m.memberCoords["NLRTM"], "the member's coordinates ride (the coordinate-snap prices her)");
});

test("X2.6/X55.10: the curated ranges each classify baseline members (a curation bug is loud)", () => {
  // the baseline AS the gazetteer: every baked member is known under its own
  // code — the anti-shrink audit must come back clean and non-empty
  const baselineAsGaz = gazetteerIndexOf(ARTIFACT_PORT_BASELINE.map((p) => ({ code: p.code, name: p.name, lat: p.lat, lon: p.lon })));
  for (const r of PORT_RANGES) {
    const m = rangeMembershipOf(r, baselineAsGaz);
    assert.ok(m.codes.length > 0, `${r.key} matches zero ports — curate or delete`);
    assert.equal(m.unknown.length, 0, `${r.key}: no unknowns when the gazetteer knows every baseline member`);
  }
});

test("X2.6: a range position is priced from the nearest member and flagged, never guessed to a point", () => {
  const resolved = resolvePositionText("Skaw-Passero", matchPortCode, GAZ_SKAW);
  assert.ok(resolved && resolved.kind === "range");
  const r = runMatchingFunnel(
    REQ,
    [cand({ open_port: undefined, open_ports: resolved.codes, open_member_coords: resolved.memberCoords, open_position_kind: "range", open_date: "2026-08-05" })],
    { now: NOW },
  );
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].flags.some((f) => f.includes("range position")));
  assert.ok(r.survivors[0].ballast_nm != null);
});

test("X2.6: toCandidate routes area text to open_ports, port text to open_port, junk to neither", () => {
  const row: OpenTonnageRow = { imo: 1, vessel_name: "MV X", dwt: 50000, vessel_class: null, current_score: 0.5, last_seen_at: "2026-07-24T10:00:00Z" };
  const ranged = toCandidate(row, { load_port: "ECSA", laycan_from: "2026-08-01" }, null, GAZ_ECSA);
  assert.equal(ranged.open_position_kind, "range");
  assert.ok((ranged.open_ports ?? []).includes("BRSSZ"), "ECSA contains Santos");
  assert.ok(ranged.open_member_coords?.["BRSSZ"], "the gazetteer member's coordinates ride the candidate (X55.10)");

  const ported = toCandidate(row, { load_port: "Santos" }, null);
  assert.equal(ported.open_position_kind, "port");
  assert.equal(ported.open_port, "BRSSZ");

  const junk = toCandidate(row, { load_port: "somewhere warm" }, null, GAZ_ECSA);
  assert.equal(junk.open_port, undefined);
  assert.equal(junk.open_ports, undefined);
});

test("X13.5: a barge pusher spec-drops as analysis-only, in every class-string convention", () => {
  const req = { qty_mt: 40000, load_port: "NLRTM", laycan_from: "2026-08-01", laycan_to: "2026-08-10" };
  for (const cls of ["barge_pusher", "Barge Pusher", "barge-pusher", "BARGE_PUSHER"]) {
    const r = runMatchingFunnel(req, [{ name: "PUSHER 1", dwt: 55000, vessel_class: cls, open_port: "NLRTM", open_date: "2026-07-28", confidence: 0.8 }], { now: NOW });
    assert.equal(r.survivors.length, 0, cls);
    assert.equal(r.dropped.length, 1, cls);
    assert.match(r.dropped[0].reason, /analysis-only/, cls);
  }
  // a normal supramax with the same shape is NOT caught by the guard
  const ok = runMatchingFunnel(req, [{ name: "MV NORMAL", dwt: 55000, vessel_class: "supramax", open_port: "NLRTM", open_date: "2026-07-28", confidence: 0.8 }], { now: NOW });
  assert.equal(ok.dropped.filter((d) => /analysis-only/.test(d.reason)).length, 0);
});
