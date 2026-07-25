import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectRiskEvents, detectPortContextChanges, detectCellMove,
  CONGESTION_MIN_DELTA_DAYS, type PortContextRow, type IndexSnapshotRow, type WatchEvent,
} from "../lib/watcher/detect";
import {
  parseProfile, relevance, severity, throttle, inQuietHours,
  DEFAULT_PREFS, SEND_THRESHOLD, type ProfileFootprint,
} from "../lib/watcher/score";
import { firstOrderImpact, DEFAULT_STEM_MT } from "../lib/watcher/impact";
import { localHourFor } from "../lib/watcher/run";

// ---------- detectors ----------

const pc = (over: Partial<PortContextRow>): PortContextRow => ({
  id: 1, port_unlocode: "EGALY", as_of: "2026-07-01T00:00:00Z",
  war_risk_level: 1, congestion_days: 4, da_estimate_usd: 40_000, da_source: "baseline", ...over,
});

test("congestion: fires on doubled days, silent on small drift", () => {
  const fired = detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 8, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(fired.length, 1);
  assert.equal(fired[0].topic, "port_congestion");
  assert.equal(fired[0].facts.delta_days, 4);
  // +1 day: below both the absolute and ratio thresholds
  const quiet = detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 5, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(quiet.filter((e) => e.topic === "port_congestion").length, 0);
  // +3 days but only +33% (9→12): absolute yes, ratio no → silent (both required)
  const ratioQuiet = detectPortContextChanges(pc({ congestion_days: 9 }), pc({ id: 2, congestion_days: 12, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(ratioQuiet.filter((e) => e.topic === "port_congestion").length, 0);
  assert.ok(CONGESTION_MIN_DELTA_DAYS >= 2);
});

test("port context: first-ever snapshot is baseline, not news; port mismatch is ignored", () => {
  assert.deepEqual(detectPortContextChanges(null, pc({})), []);
  assert.deepEqual(detectPortContextChanges(pc({ port_unlocode: "BRSSZ" }), pc({})), []);
});

test("DA change: ±15% fires with signed delta; war-risk change fires as restriction", () => {
  const up = detectPortContextChanges(pc({}), pc({ id: 2, da_estimate_usd: 48_200, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(up.filter((e) => e.topic === "port_da").length, 1);
  assert.equal(up.find((e) => e.topic === "port_da")!.facts.delta_usd, 8_200);
  const wr = detectPortContextChanges(pc({}), pc({ id: 2, war_risk_level: 3, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(wr.filter((e) => e.topic === "port_restriction").length, 1);
});

test("risk events map severity to magnitude and are single-source", () => {
  const [e] = detectRiskEvents([{ id: 7, route_id: 3, event_type: "war", severity: 3, source: "jwc", effective_at: "2026-07-01", expires_at: null }]);
  assert.equal(e.magnitude, 1);
  assert.equal(e.corroboration.singleSource, true);
  assert.deepEqual(e.routeIds, [3]);
});

const snap = (id: number, level: number, extra: Partial<IndexSnapshotRow> = {}): IndexSnapshotRow =>
  ({ id, market_cell_id: 42, computed_at: `2026-07-${String(id).padStart(2, "0")}T00:00:00Z`, level, n_contributors: 4, is_published: true, ...extra });

test("cell move: >1σ fires, within 1σ is silent, short history is silent", () => {
  const trail = [snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1)]; // mean≈10.03, sd≈0.15
  const fired = detectCellMove(trail, snap(5, 11));
  assert.ok(fired && fired.topic === "cell_move");
  assert.equal(fired!.facts.direction, "up");
  assert.equal(detectCellMove(trail, snap(5, 10.05)), null);
  assert.equal(detectCellMove(trail.slice(0, 3), snap(5, 15)), null); // 3 priors < min history
});

test("cell move: flat series (σ=0) reports a first move without a fake z-score", () => {
  const flat = [snap(1, 10), snap(2, 10), snap(3, 10), snap(4, 10)];
  const fired = detectCellMove(flat, snap(5, 12));
  assert.ok(fired);
  assert.equal(fired!.facts.z_score, null);
  assert.equal(detectCellMove(flat, snap(5, 10)), null); // still flat → nothing
});

test("cell move: unpublished or sub-k snapshots stay out / are labeled single-source", () => {
  const trail = [snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1)];
  assert.equal(detectCellMove(trail, snap(5, 15, { is_published: false })), null);
  const thin = detectCellMove(trail, snap(5, 12, { n_contributors: 2 }));
  assert.equal(thin!.corroboration.singleSource, true);
});

// ---------- scoring (the SOW 0.93-vs-0.04 contract) ----------

const fp = (over: Partial<ProfileFootprint>): ProfileFootprint => ({
  deskId: "d1", tenantId: "t1", lanes: [], watchedPorts: [], watchedCells: [], activeInquiries: [], ...over,
});
const alexEvent: WatchEvent = {
  topic: "port_congestion", eventKey: "k", ports: ["Alexandria"], cellIds: [], routeIds: [],
  magnitude: 0.8, corroboration: { nSources: 2, singleSource: false },
  facts: {}, sourceRefs: {},
};

test("same event: high for the desk with an active Alexandria stem, floor for a USG-only desk", () => {
  const alexDesk = fp({ activeInquiries: [{ loadPort: "Odesa", dischPort: "Alexandria" }] });
  const usgDesk = fp({ lanes: [{ load: "USG", disch: "Far East" }], watchedPorts: ["Houston"] });
  const hot = relevance(alexEvent, alexDesk);
  const cold = relevance(alexEvent, usgDesk);
  assert.ok(hot >= 0.8, `expected ≥0.8, got ${hot}`);
  assert.ok(cold <= 0.06, `expected ≤0.06, got ${cold}`);
  assert.ok(hot >= SEND_THRESHOLD && cold < SEND_THRESHOLD);
});

test("relevance tiers: inquiry > watched cell > watched port > lane region", () => {
  const cellEvent: WatchEvent = { ...alexEvent, ports: [], cellIds: [42] };
  assert.ok(relevance(cellEvent, fp({ watchedCells: [42] })) > relevance(alexEvent, fp({ watchedPorts: ["Alexandria"] })));
  const medDesk = fp({ lanes: [{ load: "Black Sea", disch: "Med" }] });
  const laneScore = relevance(alexEvent, medDesk); // Alexandria resolves to Med
  assert.ok(laneScore > 0.3 && laneScore < SEND_THRESHOLD, `lane touch stays sub-threshold at this magnitude: ${laneScore}`);
});

test("severity: urgent requires corroboration — single source caps at 2", () => {
  const big: WatchEvent = { ...alexEvent, magnitude: 0.9, corroboration: { nSources: 1, singleSource: true } };
  assert.equal(severity(big).level, 2);
  assert.match(severity(big).label, /single source/);
  assert.equal(severity({ ...big, corroboration: { nSources: 3, singleSource: false } }).level, 3);
});

// ---------- throttling ----------

test("throttle: mute, cap, cooldown, quiet hours — in that order of precedence", () => {
  const base = { prefs: { ...DEFAULT_PREFS }, lastSameTopicAt: null, sentToday: 0, now: new Date("2026-07-10T12:00:00Z"), localHour: 12 };
  assert.deepEqual(throttle(base), { send: true });
  assert.equal(throttle({ ...base, prefs: { ...base.prefs, muted: true } }).send, false);
  assert.deepEqual(throttle({ ...base, sentToday: 10 }), { send: false, reason: "daily_cap" });
  assert.deepEqual(throttle({ ...base, lastSameTopicAt: new Date("2026-07-10T08:00:00Z") }), { send: false, reason: "cooldown" });
  assert.deepEqual(throttle({ ...base, lastSameTopicAt: new Date("2026-07-10T05:00:00Z") }), { send: true }); // 7h > 6h cooldown
  assert.deepEqual(throttle({ ...base, localHour: 23 }), { send: false, reason: "quiet_hours" });
});

test("quiet hours wrap midnight and disable cleanly", () => {
  assert.equal(inQuietHours(23, 22, 7), true);
  assert.equal(inQuietHours(3, 22, 7), true);
  assert.equal(inQuietHours(12, 22, 7), false);
  assert.equal(inQuietHours(10, 9, 17), true);   // non-wrapping window
  assert.equal(inQuietHours(3, null, null), false);
  assert.equal(inQuietHours(3, 5, 5), false);     // degenerate window = off
});

test("localHourFor: real tz resolves, garbage tz falls back to UTC without throwing", () => {
  const noonUtc = new Date("2026-07-10T12:00:00Z");
  assert.equal(localHourFor(noonUtc, "Etc/GMT-4"), 16); // UTC+4
  assert.equal(localHourFor(noonUtc, "not/a-zone"), 12);
});

// ---------- impact honesty ----------

test("impact: DA delta divides by the stem and names the default as assumed", () => {
  const daEvent: WatchEvent = { ...alexEvent, topic: "port_da", facts: { delta_usd: 8_200 } };
  const i = firstOrderImpact(daEvent, null);
  assert.ok(i);
  assert.equal(i!.method, "first-order");
  assert.equal(i!.delta_usd_per_mt, Math.round((8200 / DEFAULT_STEM_MT) * 100) / 100);
  assert.equal(i!.direction, "cost_up");
  assert.ok(i!.assumed.some((a) => a.includes("30,000")));
  const withStem = firstOrderImpact(daEvent, 45_000);
  assert.equal(withStem!.assumed.length, 0);
});

test("impact: no defensible number → null, never a fabricated Δ$/mt", () => {
  assert.equal(firstOrderImpact(alexEvent, 30_000), null);            // congestion has no daily cost basis yet
  const cellEvent: WatchEvent = { ...alexEvent, topic: "cell_move", facts: {} };
  assert.equal(firstOrderImpact(cellEvent, 30_000), null);
});

// ---------- profile parsing tolerance ----------

test("parseProfile survives null/garbage jsonb without throwing", () => {
  const p = parseProfile({ desk_id: "d", tenant_id: "t", lanes: null, watched_ports: "oops", watched_cells: [1, "x", 2], active_inquiries: [{ load_port: 5 }, null, { disch_port: "Santos" }] });
  assert.deepEqual(p.watchedCells, [1, 2]);
  assert.deepEqual(p.watchedPorts, []);
  assert.equal(p.activeInquiries.length, 2);
  assert.equal(p.activeInquiries[1].dischPort, "Santos");
});
