import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectRiskEvents, detectPortContextChanges, detectCellMove,
  CONGESTION_MIN_DELTA_DAYS, CONGESTION_ABS_ESCALATION,
  type PortContextRow, type IndexSnapshotRow, type WatchEvent,
} from "../lib/watcher/detect";
import {
  parseProfile, relevance, severity, throttle, inQuietHours,
  DEFAULT_PREFS, SEND_THRESHOLD, type ProfileFootprint,
} from "../lib/watcher/score";
import { enrichEvent, enrichProfile, type EnrichMaps } from "../lib/watcher/enrich";
import { firstOrderImpact, DEFAULT_STEM_MT } from "../lib/watcher/impact";
import { localHourFor, localDayStart } from "../lib/watcher/run";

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
  const quiet = detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 5, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(quiet.filter((e) => e.topic === "port_congestion").length, 0);
  assert.ok(CONGESTION_MIN_DELTA_DAYS >= 2);
});

test("congestion: large absolute jump at high base fires even below the ratio gate", () => {
  // 20 → 29 is +9 days but only +45% — ratio gate alone would miss it (the sim finding)
  const fired = detectPortContextChanges(pc({ congestion_days: 20 }), pc({ id: 2, congestion_days: 29, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(fired.filter((e) => e.topic === "port_congestion").length, 1);
  // +3 days at high base (still < abs escalation, < ratio) stays silent
  const silent = detectPortContextChanges(pc({ congestion_days: 20 }), pc({ id: 2, congestion_days: 23, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(silent.filter((e) => e.topic === "port_congestion").length, 0);
  assert.ok(CONGESTION_ABS_ESCALATION >= 5);
});

test("port context: first-ever snapshot is baseline; port mismatch ignored", () => {
  assert.deepEqual(detectPortContextChanges(null, pc({})), []);
  assert.deepEqual(detectPortContextChanges(pc({ port_unlocode: "BRSSZ" }), pc({})), []);
});

test("DA ±15% fires with signed delta; war-risk change fires as restriction", () => {
  const up = detectPortContextChanges(pc({}), pc({ id: 2, da_estimate_usd: 48_200, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(up.find((e) => e.topic === "port_da")!.facts.delta_usd, 8_200);
  const wr = detectPortContextChanges(pc({}), pc({ id: 2, war_risk_level: 3, as_of: "2026-07-02T00:00:00Z" }));
  assert.equal(wr.filter((e) => e.topic === "port_restriction").length, 1);
});

test("risk events carry route ids and are single-source", () => {
  const [e] = detectRiskEvents([{ id: 7, route_id: 3, event_type: "war", severity: 3, source: "jwc", effective_at: "2026-07-01", expires_at: null }]);
  assert.equal(e.magnitude, 1);
  assert.equal(e.corroboration.singleSource, true);
  assert.deepEqual(e.routeIds, [3]);
  assert.deepEqual(e.ports, []);
});

const snap = (id: number, level: number, extra: Partial<IndexSnapshotRow> = {}): IndexSnapshotRow =>
  ({ id, market_cell_id: 42, computed_at: `2026-07-${String(id).padStart(2, "0")}T00:00:00Z`, level, n_contributors: 4, is_published: true, grain: "cell", ...extra });

test("cell move: >1σ fires, within 1σ silent, short history silent", () => {
  const trail = [snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1)];
  assert.ok(detectCellMove(trail, snap(5, 11)));
  assert.equal(detectCellMove(trail, snap(5, 10.05)), null);
  assert.equal(detectCellMove(trail.slice(0, 3), snap(5, 15)), null);
});

test("cell move: mixed-grain priors are excluded from the σ window", () => {
  // a lone basin-grain row at a wildly different magnitude must not pollute the
  // cell-grain series (the review's H1)
  const trail = [snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1), snap(9, 47, { grain: "basin" })];
  const fired = detectCellMove(trail, snap(5, 11)); // 11 vs cell mean ~10.0, sd small → fires
  assert.ok(fired, "cell-grain move should fire despite the basin outlier");
  // if the basin row were pooled, sd would balloon and 11 would read < 1σ → null
});

test("cell move: flat series reports a first move without a fake z-score", () => {
  const flat = [snap(1, 10), snap(2, 10), snap(3, 10), snap(4, 10)];
  const fired = detectCellMove(flat, snap(5, 12));
  assert.ok(fired && fired.facts.z_score === null);
  assert.equal(detectCellMove(flat, snap(5, 10)), null);
});

// ---------- enrichment (the unlocode→name/region seam) ----------

const MAPS: EnrichMaps = {
  ports: new Map([["EGALY", { name: "Alexandria", region: "Med" }], ["BRSSZ", { name: "Santos", region: "ECSA" }]]),
  routes: new Map([[3, { loadRegion: "ECSA", dischRegion: "Med" }], [7, { loadRegion: "MEG", dischRegion: "WCI" }]]),
  cellRoute: new Map([[42, 3]]),
};

test("enrichEvent fills port names and basins from the lookup maps", () => {
  const raw = detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 9, as_of: "2026-07-02T00:00:00Z" }))[0];
  assert.deepEqual(raw.portNames, []); // detector leaves them empty
  const e = enrichEvent(raw, MAPS);
  assert.deepEqual(e.portNames, ["Alexandria"]);
  assert.deepEqual(e.regions, ["Med"]);
});

test("enrichEvent gives risk events their route's two basins", () => {
  const raw = detectRiskEvents([{ id: 1, route_id: 3, event_type: "war", severity: 3, source: "x", effective_at: "a", expires_at: null }])[0];
  const e = enrichEvent(raw, MAPS);
  assert.deepEqual(e.regions.sort(), ["ECSA", "Med"]);
});

test("enrichEvent gives cell moves their cell's lane basins", () => {
  const raw = detectCellMove([snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1)], snap(5, 11))!;
  const e = enrichEvent(raw, MAPS);
  assert.deepEqual(e.regions.sort(), ["ECSA", "Med"]); // cell 42 → route 3 → ECSA/Med
});

// ---------- scoring, on ENRICHED events (the real seam) ----------

const fp = (over: Partial<ProfileFootprint>): ProfileFootprint => ({
  deskId: "d1", tenantId: "t1", lanes: [], watchedPorts: [], watchedCells: [], activeInquiries: [], inquiryRegions: [], ...over,
});
const alexCongestion = enrichEvent(
  detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 12, as_of: "2026-07-02T00:00:00Z" }))[0],
  MAPS,
); // Alexandria, delta +8 → magnitude 0.8, region Med

test("SEAM: an EGALY-keyed event reaches an 'Alexandria'-stem desk (the C3 bug)", () => {
  const alexDesk = fp({ activeInquiries: [{ loadPort: "Odesa", dischPort: "Alexandria" }] });
  const usgDesk = fp({ lanes: [{ load: "USG", disch: "Far East" }], watchedPorts: ["Houston"] });
  const hot = relevance(alexCongestion, alexDesk);
  const cold = relevance(alexCongestion, usgDesk);
  assert.ok(hot >= SEND_THRESHOLD, `stem desk must be notified, got ${hot}`);
  assert.ok(cold < SEND_THRESHOLD && cold <= 0.06, `USG desk must not, got ${cold}`);
});

test("C1: a route-risk event reaches a desk that trades the lane", () => {
  const riskECSAMed = enrichEvent(
    detectRiskEvents([{ id: 1, route_id: 3, event_type: "war", severity: 3, source: "jwc", effective_at: "a", expires_at: null }])[0],
    MAPS,
  );
  const ecsaMedDesk = fp({ lanes: [{ load: "ECSA", disch: "Med" }] });
  const usgDesk = fp({ lanes: [{ load: "USG", disch: "Far East" }] });
  assert.ok(relevance(riskECSAMed, ecsaMedDesk) >= SEND_THRESHOLD, "lane-trading desk must get the route risk");
  assert.equal(relevance(riskECSAMed, usgDesk), 0.05); // unrelated lane → floor, never sent
});

test("watched-cell and watched-port exact tiers deliver a minimal event (no dead band)", () => {
  const cellMove = enrichEvent(detectCellMove([snap(1, 10), snap(2, 10.2), snap(3, 9.8), snap(4, 10.1)], snap(5, 10.5))!, MAPS);
  assert.ok(relevance(cellMove, fp({ watchedCells: [42] })) >= SEND_THRESHOLD);
  // a just-material congestion (delta 2) at a WATCHED port must still send
  const small = enrichEvent(detectPortContextChanges(pc({}), pc({ id: 2, congestion_days: 6.5, as_of: "2026-07-02T00:00:00Z" }))[0], MAPS);
  assert.ok(relevance(small, fp({ watchedPorts: ["Alexandria"] })) >= SEND_THRESHOLD, "watched-port dead band closed");
});

test("same-basin-different-port does NOT inflate to the exact-port tier (M2)", () => {
  // desk has a Santos (ECSA) inquiry; event is at Alexandria (Med) — different basin, no hit
  const santosDesk = fp({ activeInquiries: [{ loadPort: "Santos", dischPort: "Qingdao" }] });
  assert.ok(relevance(alexCongestion, santosDesk) <= 0.06); // floor tier, scaled by magnitude
  // Piraeus event (Med) vs an Alexandria (Med) inquiry: same basin → 0.65 tier, not 0.9
  const piraeus: WatchEvent = { ...alexCongestion, ports: ["GRPIR"], portNames: ["Piraeus"], regions: ["Med"], eventKey: "port_congestion:GRPIR:9" };
  const alexDesk = fp({ activeInquiries: [{ loadPort: "Odesa", dischPort: "Alexandria" }] });
  const s = relevance(piraeus, alexDesk);
  assert.ok(s >= SEND_THRESHOLD && s < 0.8, `same-basin is the 0.65 tier (sends, but below exact-port), got ${s}`);
});

test("severity: urgent requires corroboration — single source caps at 2", () => {
  const big: WatchEvent = { ...alexCongestion, magnitude: 0.9, corroboration: { nSources: 1, singleSource: true } };
  assert.equal(severity(big).level, 2);
  assert.equal(severity({ ...big, corroboration: { nSources: 3, singleSource: false } }).level, 3);
});

test("corroboration: own_paid DA provenance does NOT bleed into congestion/war-risk (#9)", () => {
  // one own_paid port_context row: DA gets 2 sources, congestion & war-risk stay single
  const evs = detectPortContextChanges(
    pc({ congestion_days: 4, da_estimate_usd: 40_000, war_risk_level: 1 }),
    pc({ id: 2, congestion_days: 9, da_estimate_usd: 48_200, war_risk_level: 3, da_source: "own_paid", as_of: "2026-07-02T00:00:00Z" }),
  );
  const byTopic = Object.fromEntries(evs.map((e) => [e.topic, e.corroboration]));
  assert.equal(byTopic.port_da.singleSource, false);        // DA is own_paid → 2 sources
  assert.equal(byTopic.port_congestion.singleSource, true); // congestion rides the same row → still single
  assert.equal(byTopic.port_restriction.singleSource, true);
});

// ---------- throttling ----------

test("throttle precedence: muted > cap > cooldown > quiet", () => {
  const base = { prefs: { ...DEFAULT_PREFS }, lastSameTopicAt: null, sentToday: 0, now: new Date("2026-07-10T12:00:00Z"), localHour: 12 };
  assert.deepEqual(throttle(base), { send: true });
  assert.equal(throttle({ ...base, prefs: { ...base.prefs, muted: true } }).send, false);
  assert.deepEqual(throttle({ ...base, sentToday: 10 }), { send: false, reason: "daily_cap" });
  assert.deepEqual(throttle({ ...base, lastSameTopicAt: new Date("2026-07-10T08:00:00Z") }), { send: false, reason: "cooldown" });
  assert.deepEqual(throttle({ ...base, lastSameTopicAt: new Date("2026-07-10T05:00:00Z") }), { send: true });
  assert.deepEqual(throttle({ ...base, localHour: 23 }), { send: false, reason: "quiet_hours" });
});

test("quiet hours wrap midnight and disable cleanly", () => {
  assert.equal(inQuietHours(23, 22, 7), true);
  assert.equal(inQuietHours(3, 22, 7), true);
  assert.equal(inQuietHours(12, 22, 7), false);
  assert.equal(inQuietHours(10, 9, 17), true);
  assert.equal(inQuietHours(3, null, null), false);
  assert.equal(inQuietHours(3, 5, 5), false);
});

test("localHourFor + localDayStart: real tz resolves, garbage falls back to UTC", () => {
  const noonUtc = new Date("2026-07-10T12:00:00Z");
  assert.equal(localHourFor(noonUtc, "Etc/GMT-4"), 16);
  assert.equal(localHourFor(noonUtc, "not/a-zone"), 12);
  // local day start for UTC+4 at 12:00Z (16:00 local) is 16h earlier → 2026-07-09T20:00Z
  const ds = localDayStart(noonUtc, "Etc/GMT-4");
  assert.equal(ds.toISOString(), "2026-07-09T20:00:00.000Z");
  const dsUtc = localDayStart(noonUtc, "UTC");
  assert.equal(dsUtc.toISOString(), "2026-07-10T00:00:00.000Z");
});

// ---------- impact honesty ----------

test("impact: DA delta divides by the stem and names the default as assumed", () => {
  const daEvent = enrichEvent(detectPortContextChanges(pc({}), pc({ id: 2, da_estimate_usd: 48_200, as_of: "2026-07-02T00:00:00Z" }))[0], MAPS);
  const i = firstOrderImpact(daEvent, null);
  assert.equal(i!.delta_usd_per_mt, Math.round((8200 / DEFAULT_STEM_MT) * 100) / 100);
  assert.equal(i!.direction, "cost_up");
  assert.ok(i!.assumed.some((a) => a.includes("30,000")));
  assert.equal(firstOrderImpact(daEvent, 45_000)!.assumed.length, 0);
});

test("impact: sub-cent per-mt returns null, not \"$0/mt\"", () => {
  const tiny: WatchEvent = { ...alexCongestion, topic: "port_da", facts: { delta_usd: 1 } };
  assert.equal(firstOrderImpact(tiny, 30_000), null);
});

test("impact: non-DA topics and stem<=0 return null, never a fabricated dollar", () => {
  assert.equal(firstOrderImpact(alexCongestion, 30_000), null);
  const daEvent: WatchEvent = { ...alexCongestion, topic: "port_da", facts: { delta_usd: 8_200 } };
  assert.equal(firstOrderImpact(daEvent, -5), null);
});

// ---------- profile parsing tolerance ----------

test("parseProfile survives garbage jsonb and drops non-integer cells", () => {
  const p = parseProfile({ desk_id: "d", tenant_id: "t", lanes: null, watched_ports: "oops", watched_cells: [1, "x", 2, 3.5, NaN], active_inquiries: [{ load_port: 5 }, null, { disch_port: "Santos" }] });
  assert.deepEqual(p.watchedCells, [1, 2]); // 3.5 and NaN dropped
  assert.deepEqual(p.watchedPorts, []);
  // {load_port:5} has no valid port and no label → yields nothing (not a null inquiry)
  assert.equal(p.activeInquiries.length, 1);
  assert.equal(p.activeInquiries[0].dischPort, "Santos");
});

test("parseProfile reads F9's real shape (lane strings + inquiry labels + code ports)", () => {
  const p = parseProfile({
    desk_id: "d", tenant_id: "t",
    lanes: [{ lane: "EGALY→USNYC", n: 4 }],
    active_inquiries: [{ id: "q1", label: "EGALY→USNYC 50000mt laycan 07-12" }],
    watched_ports: ["EGALY", "USNYC"],
    watched_cells: [7],
  });
  assert.deepEqual(p.lanes, [{ load: "EGALY", disch: "USNYC" }]);
  assert.deepEqual(p.activeInquiries, [{ loadPort: "EGALY", dischPort: "USNYC" }]);
  assert.deepEqual(p.watchedPorts, ["EGALY", "USNYC"]);
});

test("SEAM #2: F9 code-shaped profile reaches events after enrichProfile", () => {
  // the real integration bug — a code-keyed desk profile vs name/region events
  const raw = parseProfile({
    desk_id: "d", tenant_id: "t",
    lanes: [{ lane: "EGALY→USNYC", n: 4 }],
    active_inquiries: [{ id: "q1", label: "EGALY→USNYC 50000mt" }],
    watched_ports: ["EGALY"],
    watched_cells: [],
  });
  const portsMap = new Map([
    ["EGALY", { name: "Alexandria", region: "Med" }],
    ["USNYC", { name: "New York", region: "USEC" }],
  ]);
  const enriched = enrichProfile(raw, portsMap);
  assert.deepEqual(enriched.lanes, [{ load: "Med", disch: "USEC" }]);
  assert.deepEqual(enriched.watchedPorts, ["Alexandria"]);
  assert.equal(enriched.activeInquiries[0].loadPort, "Alexandria");
  // the Alexandria congestion event (enriched to name/Med) now scores as a hit
  assert.ok(relevance(alexCongestion, enriched) >= SEND_THRESHOLD, "code profile must reach the event post-enrich");
});

test("parseProfile reads F9's pre-resolved inquiry regions (load_region/disch_region)", () => {
  const p = parseProfile({
    desk_id: "d", tenant_id: "t",
    lanes: [], watched_ports: [], watched_cells: [],
    active_inquiries: [
      { id: "q1", label: "BRSSZ→EGALY 50000mt", load_region: "ECSA", disch_region: "Med" },
      { id: "q2", label: "no regions on this one" },
      { id: "q3", load_region: "  ", disch_region: null }, // blank/null → nothing
    ],
  });
  assert.deepEqual(p.inquiryRegions.sort(), ["ECSA", "Med"]);
});

test("pre-resolved inquiry basin alone reaches the 0.65 tier (no label parse needed)", () => {
  // F9 row where ports never made it into structured form — only the regions.
  // A Santos (ECSA) event must still reach this desk at the basin tier.
  const santosCongestion = enrichEvent(
    detectPortContextChanges(
      pc({ port_unlocode: "BRSSZ" }),
      pc({ id: 2, port_unlocode: "BRSSZ", congestion_days: 12, as_of: "2026-07-02T00:00:00Z" }),
    )[0],
    MAPS,
  ); // Santos, region ECSA, magnitude 0.8
  const desk = fp({ inquiryRegions: ["ECSA"] });
  const s = relevance(santosCongestion, desk);
  assert.ok(s >= SEND_THRESHOLD && s < 0.8, `basin tier must send (0.65 base), got ${s}`);
});

test("enrichProfile preserves inquiryRegions (the strip regression)", () => {
  const raw = parseProfile({
    desk_id: "d", tenant_id: "t", lanes: [], watched_ports: [], watched_cells: [],
    active_inquiries: [{ id: "q1", load_region: "ECSA", disch_region: "Med" }],
  });
  const enriched = enrichProfile(raw, new Map());
  assert.deepEqual(enriched.inquiryRegions.sort(), ["ECSA", "Med"]);
});

// ---------- X44.13 chain resurrection ----------

import {
  laneChainsDue, sweepResurrectionDue,
  CHAIN_STALL_MS, CHAIN_LOOKBACK_MS, CHAIN_MAX_RESURRECTIONS, CHAIN_NEVER_FIRED_MS, SWEEP_ENTRY_CEILING,
  type ChainIntentRow,
} from "../lib/watcher/run";

const NOW = new Date("2026-08-10T12:00:00Z");
const agoIso = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const intent = (over: Partial<ChainIntentRow>): ChainIntentRow => ({
  id: "i1", tenant_id: "t", cargo_order_id: "o",
  next_phase: "enrich", next_depth: 3,
  last_phase_at: agoIso(CHAIN_STALL_MS + 60_000), resurrections: 0, ...over,
});

test("lane resurrection: a stalled handoff is due; a live phase is NOT", () => {
  // the Orlivka death: handoff recorded, successor never ran, minutes pass
  assert.equal(laneChainsDue([intent({})], NOW).length, 1);
  // X46.1(d): the unconfirmed hop IS the never-fired one — it refires at 2
  // min. A CONFIRMED hop inside the stall window is presumed alive (the
  // phase can hold 800 s + dispatch lag) — resurrection would fork it
  assert.equal(laneChainsDue([intent({ last_phase_at: agoIso(CHAIN_NEVER_FIRED_MS - 30_000) })], NOW).length, 0, "even unconfirmed hops wait out the 2-min fast window");
  const confirmedLive = intent({ last_phase_at: agoIso(CHAIN_STALL_MS - 30_000), dispatch_confirmed_at: agoIso(CHAIN_STALL_MS - 30_000) });
  assert.equal(laneChainsDue([confirmedLive], NOW).length, 0, "a confirmed hop mid-phase is presumed ALIVE");
  assert.ok(CHAIN_STALL_MS >= 800_000 + 2 * 60_000, "stall threshold must exceed the 800 s phase ceiling (X44.13d) + observed dispatch lag");
});

test("lane resurrection: done chains, capped chains, and ancient chains never re-fire", () => {
  assert.equal(laneChainsDue([intent({ next_phase: "done" })], NOW).length, 0, "terminal chains stand down");
  assert.equal(laneChainsDue([intent({ next_phase: null })], NOW).length, 0, "pre-X44.13 intents have no recorded handoff");
  assert.equal(laneChainsDue([intent({ resurrections: CHAIN_MAX_RESURRECTIONS })], NOW).length, 0, "a broken phase is not re-bought forever");
  assert.equal(laneChainsDue([intent({ last_phase_at: agoIso(CHAIN_LOOKBACK_MS + 60_000) })], NOW).length, 0, "yesterday's corpse stays buried");
  assert.equal(laneChainsDue([intent({ last_phase_at: null })], NOW).length, 0);
});

test("lane resurrection: at most 3 chains per tick, oldest handled by caller order", () => {
  const many = Array.from({ length: 6 }, (_, i) => intent({ id: `i${i}`, cargo_order_id: `o${i}` }));
  assert.equal(laneChainsDue(many, NOW).length, 3);
});

test("sweep resurrection: quiet chain with tiles remaining is due; complete circle is not", () => {
  const stalled = [{ at: agoIso(CHAIN_STALL_MS + 60_000), remaining: 1381 }];
  assert.equal(sweepResurrectionDue(stalled, NOW).due, true);
  assert.equal(sweepResurrectionDue([{ at: agoIso(CHAIN_STALL_MS + 60_000), remaining: 0 }], NOW).due, false, "circle complete");
  assert.equal(sweepResurrectionDue([{ at: agoIso(60_000), remaining: 1381 }], NOW).due, false, "chain alive");
  assert.equal(sweepResurrectionDue([], NOW).due, false);
  assert.equal(sweepResurrectionDue(null, NOW).due, false);
});

test("sweep resurrection: the entry ceiling stops a circle that slices forever", () => {
  const churning = Array.from({ length: SWEEP_ENTRY_CEILING }, (_, i) => ({ at: agoIso((i + 12) * 60_000), remaining: 500 }));
  const verdict = sweepResurrectionDue(churning, NOW);
  assert.equal(verdict.due, false);
  assert.match(verdict.reason, /ceiling/);
});
