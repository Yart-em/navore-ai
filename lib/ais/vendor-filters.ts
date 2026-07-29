import type { DiscoveredVessel, SweepAnchor } from "./provider";

/**
 * X14.1 vendor-filter doctrine (2026-07-29, from the live sweep + the dwt_max
 * bounty lesson): server-side inradius params (`type`, `type_specific`,
 * `exclude`, `nav_status`) are a COST OPTIMIZATION ONLY. A vendor param is
 * adopted per-parameter, only after an empirical same-circle
 * filtered-vs-unfiltered count check proves the vendor's filter matches our
 * client-side one. An unverified vendor param is SILENTLY IGNORED by the
 * vendor and corrupts coverage belief — so it is never sent, and the
 * client-side boundary below always remains the correctness boundary.
 *
 * The boundary itself is TYPE-level, not class-level: AIS type_specific text
 * can honestly say "this is not a dry-cargo ship" (a Passenger Ship never is);
 * what it can never do is assign a vessel_class (X13 doctrine unchanged).
 * Vessels with NO type text are KEPT — the `_empty_` vendor param exists
 * because null-type vessels are a real population; filtering them out would
 * hide exactly the small-tonnage segment the beachhead trades.
 */

/** Vendor type_specific vocabulary (docs.datalastic.com vessel-types page,
 *  2026-07-29) that carries dry cargo. Case-insensitive. Widened from the
 *  LIVE probe (2026-07-29, probe@41,29r50): "Ro-Ro or Container Carrier",
 *  "Self Discharging Bulk Carrier", "Wood Chips Carrier", "Inland Ro-Ro
 *  Cargo Ship" are dry-cargo carriers the first list missed; "Inland,
 *  Unknown" is the sea-river/coaster population (SORMOVSKIY class — the
 *  beachhead's core segment) and errs toward coverage per the doctrine. */
export const DRY_CARGO_TYPE_SPECIFIC: ReadonlySet<string> = new Set([
  "general cargo", "bulk carrier", "bulker", "self discharging bulk carrier",
  "aggregates carrier", "barge carrier", "hopper barge",
  "cargo", "cargo or containership", "container ship", "container",
  "ro-ro cargo", "ro-ro or container carrier", "wood chips carrier",
  "inland ro-ro cargo ship", "inland, unknown",
  "reefer", "cement carrier",
  "ore carrier", "obo carrier", "deck cargo ship", "deck cargo pontoon",
  "vehicles carrier", "livestock carrier", "heavy lift vessel",
  "heavy load carrier", "cabu carrier", "cargo barge",
]);

/** The vendor's DOCUMENTED type_specific vocabulary, verbatim (112 entries,
 *  vessel-types docs page 2026-07-29). Needed for the drop rule below: a
 *  documented value that is not dry cargo DROPS — but the vendor emits
 *  UNDOCUMENTED values too (all five probe additions were undocumented), and
 *  an undocumented value KEEPS, because an open vocabulary cannot be
 *  whitelisted without silently dropping the next undocumented dry-cargo
 *  string (bounty round: the asymmetry was the defect). */
export const DOCUMENTED_VSUBTYPES: ReadonlySet<string> = new Set([
  "accommodation barge", "accommodation jack up", "accommodation platform", "accommodation ship",
  "accommodation vessel", "aggregates carrier", "air cushion patrol vessel", "anchor handling vessel",
  "anti-pollution", "anti-pollution vessel", "articulated pusher tug", "asphalt or bitumen tanker",
  "backhoe dredger", "barge carrier", "bulk carrier", "bulker", "bunkering tanker", "buoy-laying vessel",
  "cable layer", "cabu carrier", "cargo", "cargo barge", "cargo or containership", "cement carrier",
  "chemical tanker", "co2 tanker", "combat vessel", "command vessel", "construction support vessel",
  "container", "container ship", "crane barge", "crane ship", "crew boat", "crude oil",
  "crude oil tanker", "cutter suction dredger", "deck cargo pontoon", "deck cargo ship", "dive vessel",
  "diving support platform", "diving support vessel", "dredger", "drill barge", "drilling jack up",
  "drilling rig", "drill ship", "edible oil tanker", "factory trawler", "fire fighting vessel",
  "fish carrier", "fishery patrol vessel", "fishery research vessel", "fishery support vessel",
  "fish factory", "fishing vessel", "floating crane", "floating hotel or restaurant", "floating sheerleg",
  "floating storage or production", "fruit juice tanker", "general cargo", "heavy lift vessel",
  "heavy load carrier", "hopper barge", "hopper dredger", "hospital ship", "houseboat", "hovercraft",
  "hydrofoil", "icebreaker", "lng tanker", "lpg tanker", "lpg or chemical tanker", "livestock carrier",
  "mining vessel", "motor hopper", "multi purpose offshore vessel", "naval craft", "naval patrol vessel",
  "nuclear fuel carrier", "obo carrier", "offshore construction vessel", "offshore supply ship",
  "oil or chemical tanker", "oil products tanker", "ore carrier", "passenger ship", "patrol vessel",
  "pipe layer", "platform", "pollution control vessel", "pusher tug", "reefer",
  "research or survey vessel", "ro-ro cargo", "sailing vessel", "salvage or rescue vessel",
  "shuttle tanker", "supply vessel", "tank barge", "tanker", "towing vessel", "trawler", "tug",
  "tug or ice breaker", "utility vessel", "vehicles carrier", "waste disposal vessel", "water tanker",
  "work vessel", "yacht",
]);

/**
 * The client-side correctness boundary: true = keep (dry cargo), false = drop
 * (provably not dry cargo). A vessel with NO type text is KEPT — unknown is
 * never a reason to drop (coverage belief outranks credit saving). A
 * type_specific NOT in the vendor's documented vocabulary is likewise KEPT:
 * the vendor emits undocumented values, and the next undocumented dry-cargo
 * string must not be silently dropped.
 */
export function keepsForDryCargo(v: { typeText: string | null; typeSpecific?: string | null }): boolean {
  const ts = (v.typeSpecific ?? "").trim().toLowerCase();
  if (ts) {
    if (DRY_CARGO_TYPE_SPECIFIC.has(ts)) return true;
    if (DOCUMENTED_VSUBTYPES.has(ts)) return false; // documented and not dry cargo
    return true; // undocumented — errs toward coverage
  }
  const t = (v.typeText ?? "").trim().toLowerCase();
  if (!t) return true; // no type text at all — keep, never invisible
  // the top-level type is coarser: "Cargo" keeps, anything provably non-cargo drops
  if (t === "cargo") return true;
  if (["tanker", "passenger", "fishing", "pleasure craft", "sailing", "tug", "military", "dredging", "offshore", "other"].includes(t)) return false;
  return true; // an unrecognized type is kept — the boundary errs toward coverage
}

/** A vendor filter parameter proven against OUR boundary, recorded with its
 *  evidence. Empty until the probe passes — adoption is per-parameter, with
 *  the count evidence in the entry, per the doctrine. */
export interface VerifiedVendorParam {
  param: "type" | "type_specific" | "exclude" | "nav_status";
  value: string;
  /** ISO date of the probe run */
  verifiedAt: string;
  /** the same-circle evidence: "anchor K: unfiltered U → client-side C vs vendor F" */
  evidence: string;
}

/** THE ADOPTED LIST. An entry here means: the probe proved on live data that
 *  the vendor applies this param the way our boundary does. Nothing enters
 *  without runFilterProbe PASS evidence. FROZEN — adoption is a code-review
 *  act, never a runtime push. */
export const VERIFIED_VENDOR_PARAMS: readonly VerifiedVendorParam[] = Object.freeze([]);

/** THE REJECTED LIST — probes that FAILED, with the evidence, so the same
 *  param is never re-probed (two pulls of a circle is real money) and the
 *  "not adopted" decision is auditable. */
export const REJECTED_VENDOR_PARAMS: { param: string; value: string; rejectedAt: string; evidence: string }[] = [
  {
    param: "type",
    value: "Cargo",
    rejectedAt: "2026-07-29",
    evidence:
      "probe@41,29r50 (Istanbul approaches): unfiltered 1523 → boundary-kept 405 vs vendor-kept 355; " +
      "60 false drops incl. type_specific 'General Cargo' (VOLGA 4007, DEK A, EFES, EYMEN E, ENIF), 'Container Ship' " +
      "(MSC RHIANNON II), 'Bulk Carrier', and every null-type vessel; 10 false keeps incl. tankers labeled type=Cargo. " +
      "The vendor's top-level `type` is NOT a rollup of type_specific — unfaithful in both directions on this lane. " +
      "exclude= would share the same classification layer — not probed (same evidence class).",
  },
];

/** The vendor params the sweep may send today (empty = client-side only). */
export function verifiedSweepParams(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of VERIFIED_VENDOR_PARAMS) out[v.param] = v.value;
  return out;
}

export interface FilterProbeResult {
  anchor: string;
  param: string;
  value: string;
  unfiltered_total: number;
  client_side_kept: number;
  vendor_filtered_total: number;
  /** vessels the vendor kept but the boundary drops, and vice versa */
  false_keeps: { name: string | null; imo: number | null; type_specific: string | null }[];
  false_drops: { name: string | null; imo: number | null; type_specific: string | null }[];
  verdict: "pass" | "fail";
  note: string;
}

/**
 * The empirical adoption check: pull one anchor UNFILTERED, pull it again
 * with the candidate param, and compare against the client-side boundary on
 * the unfiltered data. PASS requires the vendor set to equal the boundary
 * set exactly — same vessels, not just the same count (a count match with
 * different members is a fail with both divergences named).
 */
export function judgeProbe(
  anchor: string,
  param: string,
  value: string,
  unfiltered: DiscoveredVessel[],
  vendorFiltered: DiscoveredVessel[],
): FilterProbeResult {
  // [imo, mmsi, name] tuple — string concat collided ({12,3}≡{1,23}) and a
  // bare "m" collapsed every identity-less row into one set entry (false
  // passes). KNOWN RESIDUAL: two identity-less vessels with the SAME name
  // still key identically — genuinely indistinguishable data, documented
  // rather than solved.
  const key = (v: DiscoveredVessel) => JSON.stringify([v.imo ?? null, v.mmsi ?? null, v.name ?? null]);
  const boundaryKept = unfiltered.filter(keepsForDryCargo);
  const keptKeys = new Set(boundaryKept.map(key));
  const vendorKeys = new Set(vendorFiltered.map(key));
  const false_keeps = vendorFiltered
    .filter((v) => !keptKeys.has(key(v)))
    .map((v) => ({ name: v.name, imo: v.imo, type_specific: v.typeSpecific ?? null }));
  const false_drops = boundaryKept
    .filter((v) => !vendorKeys.has(key(v)))
    .map((v) => ({ name: v.name, imo: v.imo, type_specific: v.typeSpecific ?? null }));
  const verdict = false_keeps.length === 0 && false_drops.length === 0 ? "pass" : "fail";
  return {
    anchor, param, value,
    unfiltered_total: unfiltered.length,
    client_side_kept: boundaryKept.length,
    vendor_filtered_total: vendorFiltered.length,
    false_keeps, false_drops, verdict,
    note: verdict === "pass"
      ? `vendor ${param}=${value} matches the client-side boundary exactly on ${anchor} — adoptable (cost optimization only; the boundary stays the correctness boundary)`
      : `vendor ${param}=${value} DIVERGES from the boundary on ${anchor}: ${false_keeps.length} kept that we drop, ${false_drops.length} dropped that we keep — NOT adopted; the vendor param would corrupt coverage belief`,
  };
}
