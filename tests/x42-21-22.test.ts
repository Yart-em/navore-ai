/**
 * X42.22 (the root defect: own-pool identity write-back + /ops completeness)
 * and X42.21 (the MCP walkthrough defects: entry band, discharge assumption,
 * geographic match_opens, date-decay validity, summary runs, live position).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { areaMatch, countryPortMap, geoTargetOf, AREA_PROXIMITY_NM } from "../lib/engine/matching/geo-match";
import { principalDischPort } from "../lib/engine/matching/principal-ports";
import { detectPoolIdentity } from "../lib/ops/detect";
import { POOL_IDENTITY_MIN_ROWS, POOL_IDENTITY_TARGET } from "../lib/ops/thresholds";
import { fakeSupabase } from "./fake-supabase";

const resolveSrc = readFileSync(new URL("../lib/pipeline/resolve.ts", import.meta.url), "utf8");
const findSrc = readFileSync(new URL("../lib/pipeline/vessel-find.ts", import.meta.url), "utf8");
const dispatchSrc = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
// X55.7: the X42.21(d) validity ladder moved into the ONE shared module every
// declared_opens reader consumes — these pins follow the rule to its home.
const declaredOpensSrc = readFileSync(new URL("../lib/vessels/declared-opens.ts", import.meta.url), "utf8");
const laneRouteSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8")
  // X43.1: the lane orchestration moved out of the Next route into this
  // engine module so chat executes the same path in-process; the route is
  // now a thin adapter and these pins follow the behaviour, not the door.
  + readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");
const laneSrc = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
const toolsSrc = readFileSync(new URL("../lib/mcp/tools.ts", import.meta.url), "utf8");

/* ── X42.22 ── */

test("X42.22: the resolver's facets inherit the alias lane's IMO + a member row's — never the subject key alone", () => {
  assert.ok(resolveSrc.includes("aliasImoByName"), "the batched alias lookup exists");
  assert.ok(resolveSrc.includes('members.find((r) => r.imo != null)?.imo ?? null'), "member-carried imo flows to the facet");
  assert.ok(resolveSrc.includes('from("vessel_aliases")'), "the alias lane is the source");
});

test("X42.22: vessel-find stamps the facet AT RESOLUTION — a run between resolution and recompute already sees her", () => {
  assert.ok(findSrc.includes('from("evidence_facets")'), "the immediate write-back");
  assert.ok(findSrc.includes('.update({ imo: verdict.imo })'), "imo onto the typed column");
  assert.ok(findSrc.includes('normalizeName(alias)'), "the subject_key join is the normalized name");
});

test("X42.22: the /ops detector — below target fires with the numbers, thin sample stays quiet", () => {
  const now = new Date();
  const t = "tenant-1";
  // 98% anonymous was the measured production disaster
  const bad = detectPoolIdentity([{ tenant_id: t, total: 100, with_identity: 2 }], now);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].severity, 3, "under half identified is sev 3 — a decorative pool");
  assert.equal(bad[0].detector, "pool_identity");
  assert.equal(bad[0].facts?.total_30d, 100);
  // below target but not severe
  const mid = detectPoolIdentity([{ tenant_id: t, total: 100, with_identity: 75 }], now);
  assert.equal(mid.length, 1);
  assert.equal(mid[0].severity, 2);
  // at target → nothing
  assert.equal(detectPoolIdentity([{ tenant_id: t, total: 100, with_identity: Math.ceil(POOL_IDENTITY_TARGET * 100) }], now).length, 0);
  // thin sample → quiet (the route names it)
  assert.equal(detectPoolIdentity([{ tenant_id: t, total: POOL_IDENTITY_MIN_ROWS - 1, with_identity: 0 }], now).length, 0);
  // the route computes the metric per tenant from evidence_facets + vessels
  assert.ok(anomaliesSrc.includes("detectPoolIdentity"), "wired in the cockpit");
  assert.ok(anomaliesSrc.includes('fact_type", "open_tonnage"'), "the 30-day open-tonnage read");
});

/* ── X42.21(a)+(b) ── */

test("X42.21(a): register_order carries the vessel-size band and the X42.9 fields", () => {
  assert.ok(dispatchSrc.includes("dwt_min: z.number().positive().optional()"), "the band is a param");
  assert.ok(dispatchSrc.includes("dwt_min: q.dwt_min ?? null"), "and rides terms verbatim");
  assert.ok(dispatchSrc.includes("gear_required") && dispatchSrc.includes("max_age_years") && dispatchSrc.includes("sender_role") && dispatchSrc.includes("comm_adcom_pct"), "X42.9 fields");
  assert.ok(toolsSrc.includes("dwt_min"), "the MCP tool documents them");
  // the lane uses the explicit band verbatim, both at the sweep windows and inside the lane
  assert.ok(laneRouteSrc.includes("explicitBand"), "the route's band is the desk's range");
  assert.ok(laneSrc.includes("order.dwt_band"), "runTonnageLane honors it too — one band, no drift");
  assert.ok(laneSrc.includes("max_age_y: order.max_age_y ?? undefined"), "the age ceiling reaches the funnel's spec stage");
});

test("X42.21(b): the principal-port table resolves real countries and refuses ambiguous ones", () => {
  assert.deepEqual(principalDischPort("Bangladesh"), { code: "BDCGP", country: "bangladesh" }, "the walkthrough's case");
  assert.equal(principalDischPort("morocco")?.code, "MACAS");
  assert.equal(principalDischPort("disch egypt 1sp")?.country, "egypt");
  assert.equal(principalDischPort("Ukraine"), null, "two plausible answers → the desk gets the question, never a guess");
  assert.equal(principalDischPort(null), null);
  assert.equal(principalDischPort("West Africa"), null, "a region is not a country");
});

test("X42.21(b): the lane runs the assumption flagged on every row, or asks the desk as the headline", () => {
  assert.ok(laneRouteSrc.includes("principalDischPort"), "the route resolves the assumption from disch_text");
  assert.ok(laneSrc.includes("disch_assumed") && laneSrc.includes("DESK QUESTION: which discharge port?"), "both honest shapes");
  assert.ok(laneSrc.includes("discharge assumed"), "the per-row flag");
});

/* ── X42.21(c)+(d) ── */

const countryPorts = countryPortMap([
  { unlocode: "MAJFL", country: "MA" }, { unlocode: "MACAS", country: "MA" }, { unlocode: "MABA", country: "MA" },
  { unlocode: "BRFZN", country: "BR" }, { unlocode: "BRSSZ", country: "BR" },
  { unlocode: "NLRTM", country: "NL" }, { unlocode: "GRPIR", country: "GR" },
]);

test("X42.21(c): the walkthrough's four rows resolve right", () => {
  const jorf = geoTargetOf("Jorf Lasfar", countryPorts)!;
  assert.ok(jorf.codes.has("MAJFL"), "the load resolves");
  // LAN BAO HAI open CASABLANCA — ~50 nm, the coastal rule includes her
  const casa = geoTargetOf("Casablanca", countryPorts)!;
  const v1 = areaMatch(jorf, casa);
  assert.ok(v1.match, v1.basis);
  assert.match(v1.basis, /nm|∈/);
  // UNI open "MOROCCO" — name → ISO → the country's port set carries Jorf Lasfar
  const morocco = geoTargetOf("MOROCCO", countryPorts)!;
  assert.equal(morocco.via, "country");
  assert.ok(areaMatch(jorf, morocco).match);
  // JIAN GUO HAI "ETA Fazendinha BRAZIL" — filler stripped, Brazil resolved, excluded vs Morocco
  const brazil = geoTargetOf("ETA Fazendinha BRAZIL", countryPorts);
  assert.ok(brazil == null || !areaMatch(jorf, brazil).match, "a Brazilian position does not match a Moroccan load");
  // LADY MARIS open_port NULL — FAILS, named (it used to PASS — the inversion)
  const v4 = areaMatch(jorf, null);
  assert.equal(v4.match, false);
  assert.match(v4.basis, /unverifiable/);
});

test("X42.21(c): proximity respects the coastal bound", () => {
  const rtm = geoTargetOf("Rotterdam", countryPorts)!;
  const santos = geoTargetOf("Santos", countryPorts)!;
  const v = areaMatch(rtm, santos);
  assert.equal(v.match, false, `Santos is beyond ${AREA_PROXIMITY_NM} nm from Rotterdam`);
  assert.match(v.basis, /nm/);
});

test("X42.21(d): the validity ladder — declared end + 3d, else heard + 10d, never default-valid", () => {
  assert.ok(declaredOpensSrc.includes("open_dates"), "the free-text date field is read");
  assert.ok(declaredOpensSrc.includes("+ 10d decay (X42.21d)"), "the fallback is message_ts + the class's decay");
  assert.ok(declaredOpensSrc.includes("DECLARED_OPEN_HEARD_DECAY_MS = 10 * 86_400_000"), "heard_at + 10 days, computed (the named constant)");
  assert.ok(declaredOpensSrc.includes("undated positions do not match"), "undated is invalid, not valid");
  assert.ok(dispatchSrc.includes("declaredOpenValidity"), "match_opens consumes the one shared rule (X55.7) — no inline copy left to fork");
});

/* ── X42.21(f) + the position verb ── */

test("X42.21(f): matching_runs is a summary by default, the stage tree behind full:true", () => {
  assert.ok(dispatchSrc.includes("p.full === true"), "the flag exists");
  assert.ok(dispatchSrc.includes("stage_counts") && dispatchSrc.includes("top_candidates"), "the summary shape");
  assert.ok(dispatchSrc.includes("lane_status: en.lane_status ?? null"), "candidates carry their lane status (X42.20d rides the read)");
});

test("X42.22 addendum: vessel_position — DB fresh wins, live probe on stale/missing, written back", () => {
  assert.ok(dispatchSrc.includes('case "vessel_position"'), "the verb exists");
  assert.ok(dispatchSrc.includes("vessel_pro?api-key="), "the live probe is vessel_pro");
  assert.ok(dispatchSrc.includes('"ais_probed:mcp"'), "the write-back is sourced");
  assert.ok(dispatchSrc.includes("ageH > 24"), "the 24h freshness bound");
  assert.ok(toolsSrc.includes("vessel_position: {"), "and it's on the tool surface");
  // the FK order: stub before position
  const verb = dispatchSrc.slice(dispatchSrc.indexOf('case "vessel_position"'));
  assert.ok(verb.indexOf('from("vessels")') < verb.indexOf('from("vessel_positions").upsert'), "the stub lands before the position (the FK demands it)");
});
