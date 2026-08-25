/**
 * X40 — the tonnage lane: order → a list that reaches the desk's conclusion.
 *
 * The composer wraps the X2 funnel (which keeps its own contract: spec →
 * laycan → breakeven ranking, nothing ever silently dropped) and adds the
 * four lessons of 3 August: the derived deadweight band (X40.1), trim from
 * absolute draught (X40.3), laden ships timed through a RESOLVED discharge
 * port (X40.4), and ranking on computed money — the laycan well's floor
 * rules (X40.6) and fixability (X40.10) — never a hand-set weighting (X40.5).
 *
 * Everything the data cannot see is surfaced, never inferred: unresolved
 * discharge ports are loud, gear is "TBC", the risk zone rides the list, and
 * forward laycans name their re-sweep dates instead of presenting a stale
 * snapshot as final.
 */
import { runMatchingFunnel, type TonnageCandidate, type ScoredCandidate } from "./funnel";
import { CLASS_PRESET } from "./cargo-funnel";
import { threeWayTrim } from "./behavior-facts";
import { intakeAtDraft, draftPlausible, expectedSummerDraftM, cubicFullMt, ladenDraftAtLoadM } from "./cargo-spec";
import { pool } from "@/lib/concurrency";
import { gazetteerCached, coordsForCode } from "./gazetteer";
import { seaGateVerdict, fmtDay, isoDay, cancellingGateFor, type SeaGateLeg } from "./sea-gate";
import {
  deadweightBand, trimClassWithContext, dayRates, laycanWell, motivationDiscounts,
  fixabilityScore, intakeFor, PENDING_OPS,
  type DeadweightBand, type DayRates, type Readiness, type TrimClass,
  type WellVerdict, type FixabilityScore, type MotivationDiscount, type OptionDirection,
} from "./x40";
import { x40Config, GRAB_HINT_COMMODITIES, WAYPOINT_PORTS, waypointCoordsFor, RE_ENTRANT_HEADINGS, courseInSector, type X40Config, type RiskArea, classStowageRatio } from "./x40-config";
import type { PlaceResolution } from "./resolve-place";
import type { DestResolution } from "@/lib/pipeline/dest-resolve";
import { matchOpenMarker } from "@/lib/discovery/open-markers";
import { orderRiskLegs, runRiskGate, blockedPort, type TrackEvidence, type GateCandidate, type RiskGateVerdict } from "./risk-gates";
import { willingnessRiskVerdict } from "./willingness";

const DAYS = 86_400_000;

/* ─────────────────────────── inputs ─────────────────────────── */

export interface LaneOrder {
  qty_mt: number;
  tolerance?: number | null;
  option_direction?: OptionDirection;
  stowage_factor?: number | null;
  commodity?: string | null;
  load_port: string;
  /** X44.1: the cargo spec's MINIMUM parcel — what a hull must actually be
   *  able to lift. Distinct from qty_mt, which is the pricing stem. */
  min_parcel_mt?: number | null;
  /** X44.2: the load berth is fresh water (a river) — costs ~2.5% of
   *  draft-limited deadweight against salt. */
  load_fresh_water?: boolean;
  /** X42.33(i): a ranged load's member set — the funnel prices each
   *  candidate's ballast to her NEAREST member and names the member. */
  load_members?: string[] | null;
  /** X55.10: the members are gazetteer-keyed — their coordinates ride so a
   *  member the baked graph never heard still prices by coordinate-snap. */
  load_member_coords?: Record<string, { lat: number; lon: number }> | null;
  disch_port?: string;
  /** The laden leg in nm, ALREADY ROUTED by the caller.
   *
   *  The lane used to re-derive this from bare port codes, and the artifact's
   *  port table knows 178 names — UAORL, SYLTK, TNBIZ and VEPBL are not among
   *  them. So `routeNm` threw, ladenNm stayed null, and EVERY candidate on
   *  every one of the three live desk orders came back "fixability UNPRICED —
   *  the laden leg is absent", while lane-run had the same leg resolved to
   *  1,116 nm via coordinate-snap a few hundred lines earlier. Two
   *  computations of one fact, disagreeing, and the broken one decided the
   *  board. The caller routes it once; this is where the answer arrives. */
  laden_nm?: number | null;
  /** X44.1 — the cargo spec's resolved class constants, and whether the
   *  quantity clause leaves the ceiling OPEN ("min 6300 upto FCC in OO").
   *
   *  Same defect as `laden_nm`, one field over: lane-run derives the band from
   *  the cargo spec (coaster constants 200, no upper cap) and uses it to filter
   *  the swept pool, and then the lane re-derived its OWN band from the stem
   *  alone — supramax's 1,300 t on a 6,300 t coaster stem, floor 7,600, cap
   *  ×1.10 — and re-excluded the very hulls lane-run had just admitted. The
   *  derivation stays here; the spec's inputs arrive with the order. */
  constants_mt?: number | null;
  open_ceiling?: boolean;
  /** the load port's coordinates — see CargoRequirement.load_coords */
  load_coords?: { lat: number; lon: number } | null;
  /** the discharge port's coordinates — see CargoRequirement.disch_coords */
  disch_coords?: { lat: number; lon: number } | null;
  /** X49.3: NULL when the order's laycan resolves to nothing testable
   *  ("spot, bss vessel's dates"). The lane then gates on the SYNTHESIZED
   *  cancelling below — or, when nothing synthesizes either, counts the
   *  feasibility gate INERT (gates_inert on the run stats) rather than
   *  passing every hull. */
  laycan_from: string | null;
  laycan_to: string | null;
  /** X49.3: the synthesized cancelling (stamped, with its doctrine basis) —
   *  set when the window was doctrine-derived, at registration (X42.33o's
   *  terms.laycan_inferred) or at lane time. A synthesized window never
   *  looks like a stated one; the gate's verdicts name the source. */
  laycan_synthesized?: { from: string; to: string; rule: string; note: string } | null;
  needs_geared?: boolean;
  /** X42.9/X42.21(a): the charterer's age ceiling, carried into the funnel's
   *  spec stage. */
  max_age_y?: number | null;
  /** X42.21(a): the desk's explicit vessel-size band — WINS over stem
   *  derivation when present (the walkthrough's 38-45k order). */
  dwt_band?: { min_dwt: number; max_dwt: number } | null;
  /** X42.21(b): the discharge is the country's principal port BY ASSUMPTION
   *  (the honest refusal kept; the run works) — flagged on every row. */
  disch_assumed?: boolean;
  /** X42.33(m)(ii): the order's target class — picks the cubic back-calc's
   *  stowage ratio (default supramax, named in the band notes). */
  vessel_class?: string | null;
  /** X42.33(m)(i): the SF ladder's provenance note — stated | commodity
   *  average | none — rides the band notes so the assumption is always said. */
  sf_note?: string | null;
  /** the charterer's freight idea ($/mt) — the fixability rank's F. Absent →
   *  cost-ranked list with the reason named (X40.5 remains as a column). */
  freight_idea_usd_mt?: number | null;
}

/** One fleet row as the AIS/vendor layer sees her. */
export interface LaneFleetRow {
  imo?: number;
  name: string;
  dwt: number | null;
  vessel_class?: string | null;
  built_year?: number | null;
  /** summer/design draft (spec purposes) — NOT the vendor's draught_max */
  draft_m?: number | null;
  position?: {
    lat?: number | null;
    lon?: number | null;
    /** "anchored" | "moored" | "underway" — the speed-derived status */
    status?: string | null;
    /** CURRENT draught, pro-tier — the X40.3 trim input */
    draught_m?: number | null;
    /** course over ground, degrees — the re-entrant heading check (X40.5b.4) */
    course_deg?: number | null;
    destination_text?: string | null;
    /** vendor-resolved destination UN/LOCODE when present (vessel_pro) */
    dest_port_code?: string | null;
    /** vendor ETA at the destination, ISO */
    eta_utc?: string | null;
    /** the fix's age in days at run time — >4 d gets the stale-fix flag,
     *  never a silent fresh read (golden-QA loop 2) */
    fix_age_d?: number | null;
    /** inside the load port's anchorage area (the lane's env decides) */
    at_load_area?: boolean;
    /** her heard open port, for ballast ships (text-resolved upstream) */
    open_port_code?: string | null;
  } | null;
  /** the desk-pool provenance ("own" | "market" | "ais_inferred") — golden-QA
   *  loop 4: the slice partition's rider predicate (own-book/heard and
   *  unpositioned rows ride slice 0 always). Null/undefined on swept rows. */
  pool_source?: string | null;
  /** heard open date for ballast ships; null = open now (assumed, flagged) */
  open_date?: string | null;
  open_date_source?: "sourced" | "assumed";
  /** her heard open port(s), when the row is not AIS-backed (the desk's own
   *  tonnage). A RANGE rides whole — the funnel prices the nearest member
   *  (X2.6); truncating to the first member fabricates ballast (bounty). */
  open_port_code?: string | null;
  open_ports?: string[];
  /** X55.10: gazetteer coordinates per range member (rides with open_ports) */
  open_member_coords?: Record<string, { lat: number; lon: number }>;
  open_position_kind?: "port" | "range";
  /** true when the row comes from the desk's own heard evidence (own pool) —
   *  a vendor-swept row with no fix is NOT "heard" and gets no readiness
   *  benefit (bounty: a market sweep with no data was claimed "open") */
  heard?: boolean;
  /** observed stopped days in ballast trim at/near the load area (X40.10) */
  days_stopped_ballast?: number | null;
  /** X40.5d — days stationary at one spot (history-derived when available);
   *  ≥45 = laid-up/trapped/under-arrest, quarantine regardless of any signal */
  days_stationary?: number | null;
  confidence: number;
}

/** Everything the lane needs from the world — injected, quotable. */
export interface LaneEnv {
  /** X44.11: the risk areas from the risk_areas TABLE (loadRiskAreas) —
   *  omitted, the const fallback matches (stale doctrine, never zero gates) */
  riskAreas?: RiskArea[];
  /** Vendor-prefetched ballast distances by IMO — see MatchOptions.vendorBallastNm.
   *  The lane threads it to the funnel untouched; grid stays first. */
  vendorBallastNmByImo?: Map<number, { nm: number; basis: string }>;
  now: Date;
  routeNm: (from: string | { lat: number; lon: number }, to: string | { lat: number; lon: number; code?: string }) => number;
  /** golden-QA loop 3: the PERMANENT sea_route_cache, consulted CACHE-ONLY as
   *  the discharge ETA's last rung when the baked grid throws (the foreign
   *  discharge ports off the raster — 117 hulls, 10 goldens on run 4a4f32ac).
   *  The enrich phase's route prefetch bought the leg; a miss returns null and
   *  NOTHING is fetched (price never calls a vendor, X44.13b). Absent → the
   *  grid's throw stands and the loud unresolved decides, as before.
   *  X49.1: the SAME cache-only read serves the sea feasibility gate — the
   *  origin may be a code-only open port ({unlocode}), and the waypoints
   *  ride the answer for chokepoint-toll detection when the cache row
   *  stored them. */
  seaRouteCacheNm?: (from: { lat: number; lon: number } | { unlocode: string }, to: { lat: number; lon: number } | { unlocode: string }) => Promise<{ nm: number; basis: string; waypoints?: [number, number][] | null } | null>;
  /** discharge-port resolution: free text → UN/LOCODE (matchPortCode, the
   *  vendor's /port endpoint upstream, never a fuzzy guess) */
  resolvePort: (text: string) => string | null;
  /** X42.33(n): the gazetteer deep-resolve — called ONLY on an artifact
   *  miss; the answer carries coords for the router's coordinate-snap. */
  resolvePlaceAsync?: (text: string) => Promise<PlaceResolution>;
  /** X46.3: the dest_resolutions cache consult — the enrich phase's BATCHED
   *  model verdicts (place + call purpose), READ-ONLY here (price never
   *  calls a model, X44.13b). The lane asks it only for texts the artifact,
   *  the open-marker dictionary and the gazetteer all refused; a miss means
   *  no verdict was ever bought, and the quarantine says so. */
  destClassificationFor?: (text: string) => Promise<DestResolution | null>;
  /** the class hire ($/day) — the index when published, else the preset's
   *  altTce flagged assumed. The basis string says which. */
  classHire: (cls: string) => { hire_usd_day: number; basis: string };
  bunkerPrice: () => { usd: number; basis: string };
  indexDirection: () => "falling" | "firming" | "flat" | null;
  /** the class's index TCE ($/day) for the reservation — same source rules */
  indexTce: (cls: string) => { tce_usd_day: number; basis: string };
  warRisk: (load: string, disch?: string) => { usd: number; basis: string };
  portCosts: (load: string, disch?: string) => { usd: number; basis: string };
  /** X40.7 — the voyage risk zone, surfaced WITH the list */
  riskZone: (load: string, disch?: string) => { level: number | null; note: string };
  /** X40.5b.4 — the load port's basin, for the re-entrant heading check.
   *  Absent → re-entrancy is unconfirmed (the transit tag still rides). */
  basinFor?: (code: string) => string | null;
  /** X40.5c — the behavioural gate's evidence, injected per candidate. Only
   *  called when the order touches a defined risk area. */
  trackFor?: (imo: number) => Promise<TrackEvidence | null>;
  /** the CURRENT controller record for inheritance continuity — absent or
   *  stale downgrades to inheritance_unverified (boundary 1). company_imo is
   *  the X16.2a rung-1 key when the record carries it. X45.1a: the answer
   *  ALSO carries the hull's current commercial-control keys (co:imo /
   *  co:domain from in-window TC links) — the second fleet the gate
   *  inherits across. */
  operatorFor?: (imo: number) => Promise<{ name: string | null; company_imo?: number | null; as_of: string | null; commercial_control?: { key: string; display: string }[] } | null>;
  /** the itinerary's corridor crossings (routing zone flags, e.g. red_sea) —
   *  decides the transit legs of the behavioural gate */
  zoneFlagsFor?: (from: string, to: string) => string[];
  /** golden-QA R2 loop 3: is this point inside a port/anchorage (≤ ~15 nm)?
   *  Decides the idle read for STATUS-LESS bare fixes (inradius carries no
   *  status field). Absent → status-less fixes keep the old quarantine. */
  nearPortFor?: (lat: number, lon: number) => { code: string; nm: number } | null;
  /** X42.33(q): the around-route's distance avoiding the given zones — the
   *  gate-failed row's priced alternative. Absent → no reroute pricing (named). */
  routeAvoidNm?: (from: string, to: string, avoidZones: string[]) => number | null;
  /** X42.33(k): ONE fresh vessel_pro re-poll before a trim quarantine — the
   *  stored snapshot may be mid-load; quarantine is for ambiguity that
   *  survives fresh data. Absent → the stored snapshot decides (named). */
  repollFor?: (imo: number) => Promise<{ draught_m?: number | null; observed_at?: string | null } | null>;
  /** X42.34(S5): the port's curated max_draft_m (ports table) — the draft
   *  gate binds summer_draft_m against it at BOTH ends. Absent → the gate
   *  does not run (named on every row). */
  portMaxDraftFor?: (code: string) => number | null;
  service_speed_kn?: number;
  cfg?: Partial<X40Config>;
}

/* ─────────────────────────── outputs ─────────────────────────── */

export interface LaneCandidate {
  imo?: number;
  name: string;
  dwt: number | null;
  vessel_class?: string | null;
  built_year?: number | null;
  trim: TrimClass;
  readiness: Readiness;
  pending_ops: number;
  /** X40.5b.4 — heading BACK toward the load basin: coming home empty or
   *  freeing, timing self-aligned, owner hunting the re-entry cargo */
  re_entrant: boolean;
  free_at: string | null;       // ready at the load port (ISO date)
  /** X44.4: the free date is INFERRED from her idle state, not declared or
   *  computed through a discharge. The board must say so — an inferred open is
   *  a lead to confirm, never a fact to quote a charterer. */
  free_at_inferred: boolean;
  /** X44.12a — the COHORT (Artem, 2026-08-10): "normal" = parcel-fit, her
   *  deadweight within 110% of what she lifts at the load limit (deadfreight
   *  ≤10%); "edge" = a part-loader. A handysize part-loading into a river is
   *  an EDGE case: the board leads with the normal cohort and the desk is
   *  ASKED before the edge cohort is worked — never silently blended. */
  cohort: "normal" | "edge";
  slack_d: number | null;
  idle_d: number | null;
  open_port: string | null;
  ballast_nm?: number;
  eta_date?: string;
  /** X40.10 — the rank's number (null when no freight idea) */
  fixability: FixabilityScore | null;
  clearing_freight_usd_mt: number | null;
  /** X40.5's cost ranking, always as a column, never as the order */
  be_freight_usd_mt?: number;
  /** the be number's assumptions — the funnel's own basis list, carried so
   *  the column is auditable (bounty: the number returned without its basis) */
  tce_basis?: string[];
  cost_rank: number | null;
  motivation: MotivationDiscount[];
  well: WellVerdict | null;
  /** X40.5c — the behavioural gate's verdict per candidate (null when the
   *  order touches no defined risk area) */
  risk_gate?: { status: string; legs: RiskGateVerdict[]; note: string } | null;
  /** golden-QA loop 7: she is past the window only on a SYNTHESIZED basis
   *  (X49.3 — a stated cancelling would have dropped her at laycan or
   *  sea_feasibility; the soft would-be drop rides the run's dropped ledger
   *  with soft: true). Demoted below every in-window candidate, stably,
   *  inside her cohort — never a fabricated score. */
  window_soft?: boolean;
  /** X42.33(q): a gate-failed row's priced alternative — the Cape around the
   *  failed legs, with extra days and $/mt, and BOTH breakevens so the desk
   *  sees "BE 16.80 vs 13.70". `be_freight_usd_mt` on the row carries the
   *  RE-ROUTED figure (the voyage she can actually make); the direct one
   *  stays here for the comparison. Kill-don't-reroute is dead. */
  reroute?: {
    avoided: string[];
    extra_days: number | null;
    extra_usd_mt: number | null;
    be_direct_usd_mt: number | null;
    be_rerouted_usd_mt: number | null;
    note: string;
  } | null;
  flags: string[];
}

export interface LaneResult {
  band: DeadweightBand;
  regime: "prompt" | "forward" | "shoulder";
  candidates: LaneCandidate[];
  /** X42.33(h): priceable-but-unpriced rows below the named fold — they have
   *  a free date but no breakeven; they never interleave with the priced. */
  unpriced: LaneCandidate[];
  /** LOUD, never a silent drop (X40.4): unresolved discharge ports and
   *  laden ships with no timing basis land here.
   *  X46.1(b): `cause` classifies WHY no free_at was computable (no position /
   *  no destination and not idle / discharge port unresolved / …) so the run
   *  notes can count the pile by cause; undefined on non-timing holds
   *  (dwell, blocked port, the parcel-physics refusal). */
  unresolved: { name: string; reason: string; cause?: string }[];
  /** the funnel's own dropped contract, preserved. golden-QA loop 7: an entry
   *  with soft: true is what WOULD have dropped on a stated cancelling — the
   *  hull SURVIVED on the synthesized basis (flagged, demoted); the ledger
   *  keeps the truth (QA loop 5's visible drops). */
  dropped: { name: string; stage: string; reason: string; soft?: boolean }[];
  headlines: string[];
  day_rates: DayRates;
  risk: { level: number | null; note: string };
  gear: { required: boolean | null; note: string };
  resweep_dates: string[];
  config: X40Config;
  stages: { spec: { in: number; out: number }; laycan: { in: number; out: number }; intake?: { in: number; out: number };
    /** X49.3 — gates that could not cancel (no stated cancelling, no
     *  synthesized window): counted, never read as "passed". 0 or 1 today
     *  (the laycan/sea feasibility gate); a number so future gates add. */
    gates_inert: number };
  verdict?: string;
}

/* ─────────────────────────── the lane ─────────────────────────── */

/** The dwt-derived size class — exported so the route stamps the SAME class
 *  on swept fleet rows that the lane's fixability uses (bounty: the funnel's
 *  mini-estimate defaulted supramax while fixability read the dwt class, and
 *  one row carried two class assumptions worth ~$1/mt). */
export function sizeClassFor(dwt: number | null | undefined): string {
  if (dwt == null) return "supramax"; // the desk's modal class, flagged by callers
  if (dwt < 40_000) return "handysize";
  if (dwt < 65_000) return "supramax";
  if (dwt < 85_000) return "kamsarmax";
  return "kamsarmax"; // the band caps at 1.3× required — beyond it the part-cargo rule already said no
}

export async function runTonnageLane(
  order: LaneOrder,
  fleet: LaneFleetRow[],
  env: LaneEnv,
): Promise<LaneResult> {
  const cfg = x40Config(env.cfg);
  const now = env.now;
  const speed = env.service_speed_kn ?? 12;

  // golden-QA loop 4: env.routeNm is the hot path — memoize per run on
  // rounded coords (1 dp ≈ 6 nm — routing-cell precision), and cap the
  // trim re-poll (a vendor call per unknown-trim hull) at 25 per run.
  const routeMemo = new Map<string, number>();
  const routeNmMemo = (from: string | { lat: number; lon: number }, to: string | { lat: number; lon: number; code?: string }): number => {
    const key = `${typeof from === "string" ? from : `${from.lat.toFixed(1)},${from.lon.toFixed(1)}`}→${typeof to === "string" ? to : `${to.lat.toFixed(1)},${to.lon.toFixed(1)}`}`;
    const hit = routeMemo.get(key);
    if (hit != null) return hit;
    const nm = env.routeNm(from as never, to as never);
    routeMemo.set(key, nm);
    return nm;
  };
  let repollsUsed = 0;
  const REPOLLS_PER_RUN = 25;

  // 1. the band (X40.1) — the laden leg sets the constants regime.
  // X42.21(a): the desk's explicit band WINS — never re-derived from a stem.
  // The caller's routed leg wins — it is the one built from PortRefs that
  // coordinate-snap (X42.33n). The bare-code route survives only as the
  // fallback for callers that never routed one.
  let ladenNm: number | null = order.laden_nm ?? null;
  if (ladenNm == null && order.disch_port) {
    try {
      ladenNm = env.routeNm(order.load_port, order.disch_port);
    } catch {
      ladenNm = null; // the constants note says "voyage unknown — ocean assumed"
    }
  }
  const band: DeadweightBand = order.dwt_band
    ? {
        min_dwt: order.dwt_band.min_dwt, max_dwt: order.dwt_band.max_dwt, constants_mt: 0,
        regime: "deadweight", branch: "fixed_stem", option_direction: order.option_direction ?? null, widened_down: false,
        // X46.1(c): the desk's explicit band wins VERBATIM (X42.21a) — no
        // part-loader admission past a range the desk set by hand
        part_loader_max_dwt: null,
        notes: [`explicit order band ${order.dwt_band.min_dwt.toLocaleString()}–${order.dwt_band.max_dwt.toLocaleString()} dwt — the desk's range used verbatim (X42.21a)`],
      }
    : deadweightBand(
        {
          qty_mt: order.qty_mt,
          tolerance: order.tolerance,
          option_direction: order.option_direction,
          stowage_factor: order.stowage_factor,
          laden_nm: ladenNm,
          geared: order.needs_geared === true, // X40.5b.3: the geared floor
          vessel_class: order.vessel_class, // X42.33(m): the class stowage ratio
          // X44.1 — the spec's own figures when the caller resolved them
          ...(order.constants_mt != null ? { constants_mt: order.constants_mt } : {}),
          ...(order.open_ceiling === true ? { open_ceiling: true } : {}),
        },
        cfg,
      );
  // X42.33(m)(i): the SF ladder's provenance rides the band notes — the
  // assumption (commodity average, wog) or the verbatim stated SF is always said
  if (order.sf_note) band.notes.push(order.sf_note);

  // 2. enrich each fleet row into a funnel candidate (X40.3/X40.4) —
  //    trim from absolute draught; laden ships timed THROUGH discharge
  const unresolved: { name: string; reason: string; cause?: string }[] = [];
  const enriched: { row: LaneFleetRow; cand: TonnageCandidate; trim: TrimClass; readiness: Readiness; laneFlags: string[]; reEntrant: boolean; openDateInferred: boolean; loadIntakeAtLimit: number | null }[] = [];
  for (const row of fleet) {
    const pos = row.position ?? null;
    // X42.23(b): the dead zone resolves from CONTEXT before it quarantines —
    // the basis rides the row either way (re-derivable by the desk)
    const trimVerdict = trimClassWithContext(pos?.draught_m ?? null, row.dwt, {
      status: pos?.status ?? null,
      destination_text: pos?.destination_text ?? null,
      dest_port_code: pos?.dest_port_code ?? null,
      days_stationary: row.days_stationary ?? null,
      design_draft_m: row.draft_m ?? null,
    });
    let trim = trimVerdict.trim;
    const flags: string[] = [];
    // golden-QA loop 2: a fix older than 96 h is flagged, never dropped and
    // never passed off as fresh — judgments cite the age
    if (pos?.fix_age_d != null && pos.fix_age_d > 4) {
      flags.push(`fix ${pos.fix_age_d} d old — priced on the last known position with the age named; the ais verifier re-polls her fresh for the next run (X42.35d)`);
    }
    // X42.33(k): ONE fresh re-poll before the trim quarantine — a
    // draught-between-bands or stale snapshot may be mid-load; quarantine is
    // for ambiguity that survives FRESH data. Unlimited credits, the vendor
    // pool is the only ceiling.
    let repollNote: string | null = null;
    if (trim === "unknown" && row.imo != null && env.repollFor && repollsUsed < REPOLLS_PER_RUN) {
      repollsUsed++;
      try {
        const fresh = await env.repollFor(row.imo);
        if (fresh?.draught_m != null) {
          const re = trimClassWithContext(fresh.draught_m, row.dwt, {
            status: pos?.status ?? null,
            destination_text: pos?.destination_text ?? null,
            dest_port_code: pos?.dest_port_code ?? null,
            days_stationary: row.days_stationary ?? null,
            design_draft_m: row.draft_m ?? null,
          });
          if (re.trim !== "unknown") {
            trim = re.trim;
            if (pos) pos.draught_m = fresh.draught_m; // the fresh draught feeds every downstream number
            flags.push(`trim ${re.trim} on a FRESH re-poll (draught ${fresh.draught_m} m${fresh.observed_at ? ` at ${fresh.observed_at}` : ""}) — the stored snapshot was mid-load (X42.33k)`);
          } else {
            repollNote = `re-polled at ${new Date().toISOString()} — still unknown (${re.basis})`;
          }
        }
      } catch (e) {
        flags.push(`re-poll before quarantine failed (${(e as Error).message.slice(0, 100)}) — the stored snapshot decides; named, never silent`);
      }
    }
    if (trimVerdict.trim !== "unknown" && trimVerdict.basis.startsWith("dead-zone")) {
      flags.push(`trim resolved from context: ${trimVerdict.basis} (X42.23b)`);
    }

    // X44.2 rev. 2026-08-09 (Artem): DRAFT IS AN ECONOMICS INPUT, NEVER A
    // DISQUALIFIER. A 20,000 dwt hull part-loading to exactly 7 m is a
    // legitimate candidate — she lifts fewer tonnes at a higher $/mt, and the
    // fixability ranking already knows what to do with that. The only
    // definitive NO this block may produce is physics: at the water available
    // she cannot lift the order's MINIMUM parcel.
    //
    // Missing or implausible marks are therefore not a hold either (the
    // previous revision held 640 of 676 in-circle hulls for want of statics):
    // the class curve supplies an EXPECTED mark, loudly flagged as assumed,
    // and she is priced on it. The statics stage fills the real figure on a
    // later run and the assumption retires itself.
    //
    // And the cubic side (Artem's check, direction verified): a ship stows
    // ≈ratio m³ per deadweight-tonne; a cargo needing MORE cubic than that
    // (wheat 47 cft ≈ 1.33 m³/mt vs ≈1.24 ratio) fills the holds first —
    // volume-full ≈ 93% of dwt — so a FULL ship sails ABOVE her marks. The
    // sailing draft rides the row so the desk sees why a deep-marked hull
    // still clears a 7 m river.
    /** X44.12a — what she can LIFT at the load port's allowed draft; the
     *  cohort split reads it: a hull whose deadweight exceeds 110% of this is
     *  a PART-LOADER (deadfreight >10%) — Artem's edge case, held behind the
     *  widen-ask rather than fronting the board. */
    let loadIntakeAtLimit: number | null = null;
    let draftDropped: { name: string; stage: string; reason: string } | null = null;
    if (env.portMaxDraftFor) {
      const draftLimits = ([["load", order.load_port], ["discharge", order.disch_port]] as const)
        .filter(([, code]) => code)
        .map(([leg, code]) => ({ leg, code: code as string, maxD: env.portMaxDraftFor!(code as string) }))
        .filter((x) => x.maxD != null) as { leg: string; code: string; maxD: number }[];
      // an uncurated end is a NAMED gap on every row — X42.34(S5)'s pin:
      // "unverifiable" must never be indistinguishable from "verified fine"
      for (const [leg, code] of [["load", order.load_port], ["discharge", order.disch_port]] as const) {
        if (code && env.portMaxDraftFor(code) == null) {
          flags.push(`no curated max_draft_m for ${code} — the ${leg}-end draft check is unverifiable (X42.34-S5, named)`);
        }
      }
      if (draftLimits.length === 0) {
        if (row.draft_m == null) flags.push("summer_draft_m unknown — no curated max_draft_m at either end, so the port draft gate decides nothing here (X42.34-S5, named)");
      } else if (row.dwt == null) {
        flags.push("no deadweight — the intake economics cannot be computed (unsized; the band already quarantines her)");
      } else {
        // 1. a usable mark: hers when plausible, else the class curve's, said
        let marks = row.draft_m ?? null;
        // X52.9.1 (X47.B.16): the registry's one draft column is the
        // AIS-OBSERVED max draught (0124's vessel_draught_observed view gives
        // it the honest name) — a basis priced on it says ASSUMED until a
        // registry summer draft lands. The class-curve estimate carries its
        // own ASSUMED flag above and is NOT the observed value.
        let marksAisObserved = marks != null;
        if (marks != null && !draftPlausible(row.dwt, marks)) {
          const est = expectedSummerDraftM(row.dwt);
          flags.push(`her recorded marks are NOT a plausible pair (${row.dwt.toLocaleString()} dwt on ${marks} m — corrupt statics usually read SHALLOW and would pass unexamined); intake priced on the class curve's ${est} m instead, ASSUMED and named (X44.2)`);
          marks = est;
          marksAisObserved = false;
        } else if (marks == null) {
          const est = expectedSummerDraftM(row.dwt);
          flags.push(`summer_draft_m missing — intake priced on the class curve's expected ${est} m, ASSUMED and named; the statics stage fills the real figure and retires this assumption (X44.2: draft is an economics input, never a disqualifier)`);
          marks = est;
          marksAisObserved = false;
        }
        if (marks == null) {
          flags.push("no usable mark even from the class curve — intake economics unverifiable, named");
        } else {
          const need = order.min_parcel_mt ?? order.qty_mt;
          const { ratio, named: ratioBasis } = classStowageRatio(row.vessel_class ?? null);
          const cubicCap = cubicFullMt(row.dwt, order.stowage_factor, ratio);
          for (const { leg, code, maxD } of draftLimits) {
            const ik = intakeAtDraft({
              dwt: row.dwt, summer_draft_m: marks,
              allowed_draft_m: maxD, fresh_water: leg === "load" ? order.load_fresh_water === true : false,
              ...(marksAisObserved ? { draft_source: "ais_observed" as const } : {}),
            });
            if (leg === "load" && ik.intake_mt != null) loadIntakeAtLimit = ik.intake_mt;
            if (ik.intake_mt == null) {
              flags.push(`${code} intake at ${maxD} m unverifiable (${ik.basis}) — priced without the check, named`);
              continue;
            }
            // the cubic side may bind BELOW the water: she cubes out lighter
            const effective = cubicCap != null ? Math.min(ik.intake_mt, cubicCap) : ik.intake_mt;
            if (effective < need) {
              draftDropped = {
                name: row.name,
                stage: "draft_gate",
                reason: `at ${code}'s ${maxD} m she lifts ${effective.toLocaleString()} mt${cubicCap != null && cubicCap < ik.intake_mt ? ` (cubic-bound: ${ratioBasis} ratio)` : ""} — SHORT of the ${need.toLocaleString()} mt minimum (${ik.basis}). The one definitive NO — she can enter, she cannot carry the parcel at the water available (X44.2)`,
              };
              break;
            }
            if (cubicCap != null && cubicCap < ik.intake_mt) {
              const sail = ladenDraftAtLoadM({ dwt: row.dwt, summer_draft_m: marks, load_mt: cubicCap, constants_mt: ik.constants_mt });
              flags.push(`${code} ${maxD} m: volume binds before the water — grain-full ≈ ${cubicCap.toLocaleString()} mt (${ratioBasis} ratio ÷ SF) and she SAILS at ≈${sail} m, above her marks (X44.2 cubic: a full ship of this cargo draws LESS than her marks)`);
            } else {
              flags.push(`${code} ${maxD} m: lifts ${effective.toLocaleString()} mt ≥ ${need.toLocaleString()} mt minimum — ${maxD >= marks ? "full at her marks" : "PERFORMS at reduced intake; deadfreight rides her economics, not her eligibility"} (X44.2)`);
            }
          }
          if (!draftDropped) flags.push("draft gate: economics only — intake at each curated maximum priced onto the row; no hull is excluded for her marks (X44.2 rev)");
        }
      }
    }
    if (draftDropped) {
      unresolved.push({ name: draftDropped.name, reason: `${draftDropped.reason} — out of the ranking definitively, not a quarantine` });
      continue;
    }
    let readiness: Readiness = "open";
    let openPort: string | null = null;
    let openCoords: { lat: number; lon: number } | null = null; // X42.33(n): gazetteer coords for the router's snap
    let openDate: string | null = row.open_date ?? null;
    /** X44.4 — set when the open date is an INFERENCE from idle state rather
     *  than a declared or computed one. It rides onto the candidate so the
     *  board can flag it and the behaviour verdict can demote it. */
    let openDateInferred = false;
    let reEntrant = false;

    // X40.1 (rev. 2026-08-04): the marginal strip on a cubic cargo gets the
    // cubic_risk flag — per-hull grain cubic is in no vendor feed, and the
    // outreach message asks the owner to confirm it (the ask is the resolver)
    if (band.regime === "cubic" && row.dwt != null && order.stowage_factor != null) {
      const sfCft = (order.stowage_factor <= 3 ? order.stowage_factor : order.stowage_factor / 35.3147) * 35.3147; // normalize to m³/mt first, then cft
      const cubicRatio = cfg.grain_cubic_cft_per_dwt / sfCft;
      if (cubicRatio < 1) {
        const effective = Math.min(row.dwt - band.constants_mt, row.dwt * cubicRatio);
        if (effective > 0 && effective < order.qty_mt * (1 + cfg.cubic_risk_band)) {
          flags.push(`cubic_risk — effective intake ≈ ${Math.round(effective).toLocaleString()} mt against a ${order.qty_mt.toLocaleString()} mt stem (cubic binds at SF ${Math.round(sfCft)} cft); ask the owner to confirm grain cubic (X40.1)`);
        }
      }
    }

    // X40.5d — the trapped fleet runs FIRST: blockaded ports are graveyards,
    // and dwell past the limit is laid-up, regardless of every other signal.
    // X55.9: the checks live ONCE in willingness.ts — the copilot open-tonnage
    // instrument reads the SAME verdict, so chat never diverges from the board
    const wv = willingnessRiskVerdict({
      daysStationary: row.days_stationary ?? null,
      position: pos?.lat != null && pos?.lon != null ? { lat: pos.lat, lon: pos.lon } : null,
      destinationCode: pos?.dest_port_code ?? null,
      destinationText: pos?.destination_text ?? null,
      openPortCode: pos?.open_port_code ?? row.open_port_code ?? null,
    }, cfg);
    if (wv.quarantined) {
      unresolved.push({ name: row.name, reason: wv.reason! });
      continue;
    }

    // X40.5b.2 — a canal/strait/hub destination is a TRANSIT MARK, never a
    // voyage end: looked through, never dropped as "discharge unresolved"
    const destTextRaw = (pos?.dest_port_code ?? pos?.destination_text ?? "").trim().toLowerCase();
    // X46.3 — the destination waterfall's two residue rungs ride the lane.
    // The X14.2b open-marker DICTIONARY first: a "TO ORDER"-class broadcast
    // is a self-declared OPEN signal, never a port. Then the dest_resolutions
    // cache — the enrich phase's BATCHED model verdicts, consulted READ-ONLY
    // (price never calls a model, X44.13b). The cache is asked only when the
    // vendor carried no code, the dictionary said nothing, and the ARTIFACT
    // refused — a text an upstream rung answers never even spends the read;
    // the gazetteer rung still answers before the verdict is USED below.
    const destMarker = pos != null && destTextRaw !== "" ? matchOpenMarker(destTextRaw) : null;
    let destClass: DestResolution | null = null;
    if (pos != null && destTextRaw !== "" && pos?.dest_port_code == null && !destMarker
        && env.resolvePort(destTextRaw) == null && env.destClassificationFor) {
      try {
        destClass = await env.destClassificationFor(destTextRaw);
      } catch (e) {
        flags.push(`dest_resolutions consult failed (${(e as Error).message.slice(0, 80)}) — the deterministic rungs alone decide this row (named, never silent)`);
      }
    }
    // a cached open verdict reads exactly like a dictionary marker
    const destOpenMarker = destMarker ?? (destClass?.purpose === "orders_open"
      ? `model-classified open signal${destClass.reason ? ` — ${destClass.reason}` : ""} (X46.3)`
      : null);
    const isWaypoint = pos != null && destTextRaw !== "" && (WAYPOINT_PORTS.has(destTextRaw) || [...WAYPOINT_PORTS.keys()].some((w) => destTextRaw.includes(w)));
    // X46.3: the model's bunkering/waypoint_transit verdict joins the same
    // look-through — a bunker call the waypoint dictionary never heard of
    // (Malta-class calls, fuzzy marks) is looked THROUGH, never timed as the
    // discharge; treating one as the voyage end invents a free_at
    const classLookThrough = !isWaypoint && destClass != null && (destClass.purpose === "bunkering" || destClass.purpose === "waypoint_transit");
    if (pos != null && (isWaypoint || classLookThrough)) {
      const lookThroughVia = classLookThrough
        ? `dest "${destTextRaw}" → ${destClass!.code ?? "no port"} classified ${destClass!.purpose}${destClass!.reason ? ` (${destClass!.reason})` : ""} — model-resolved (X46.3)`
        : null;
      // the classified code is gazetteer-verified at the cache write; the
      // dictionary marks keep their artifact resolve
      const waypointCode = () => destClass?.code ?? env.resolvePort(destTextRaw);
      const re = RE_ENTRANT_HEADINGS[destTextRaw] ?? [...Object.entries(RE_ENTRANT_HEADINGS)].find(([k]) => destTextRaw.includes(k))?.[1];
      const loadBasin = env.basinFor?.(order.load_port) ?? null;
      const course = pos.course_deg ?? null;
      if (trim === "laden") {
        // laden with a waypoint destination: her discharge is the NEXT
        // declared dest, which the lane cannot see — the chain ends in
        // quarantine (waypoint → next declared dest → broker statement →
        // only then quarantine; rungs 2–3 are not in the data today).
        // A laden ship is never a re-entrant — she is CARRYING, not coming home
        unresolved.push({
          name: row.name,
          cause: "discharge_port_unresolved",
          reason: classLookThrough
            ? `laden, bound "${destTextRaw}" — ${lookThroughVia}: a ${destClass!.purpose === "bunkering" ? "bunker" : "transit"} call is looked THROUGH, never a voyage end; her discharge lies beyond it and is not declared (X40.5b.2 chain: quarantine, never the forbidden default of a free_at at the call)`
            : `laden with waypoint destination "${destTextRaw}" — her discharge lies beyond the transit and is not declared (X40.5b.2 chain: quarantine, never the forbidden default)`,
        });
        continue;
      } else if (re && course != null && loadBasin && re.toward.includes(loadBasin) && re.courses.some((sec) => courseInSector(course, sec))) {
        // X40.5b.4 — heading BACK toward the load basin in ballast: coming
        // home empty or freeing, timing self-aligned, owner hunting the
        // re-entry cargo. She is kept even when the mark itself is outside
        // the artifact: re-entrancy is a TIMING signal (the CS FORTUNE
        // inversion is dropping her), and the missing geography is flagged
        // rather than silently scored blank.
        reEntrant = true;
        readiness = "open";
        openPort = waypointCode();
        flags.push(`re_entrant: ${destTextRaw} transit toward ${loadBasin}, course ${Math.round(course)}° — the deviation from her track is the ballast, not the full leg (X40.5b.4)`);
        if (lookThroughVia) flags.push(`${lookThroughVia} — the call is looked THROUGH; the re-entry signal decides`);
        if (openPort == null) flags.push(`"${destTextRaw}" is not a routable port in the artifact — she is kept on the re-entrancy signal alone; no ballast leg or breakeven is computed from it`);
      } else {
        // re-entrancy UNCONFIRMED: the waypoint is all she has, so it has to
        // carry geography. A mark outside the routing artifact leaves her
        // with no open port — no ballast leg, no free date, no breakeven —
        // and she would ride into the ranking scoring nothing (every
        // "waypoint transit" row of the 5 Aug direct run: ranked, all fields
        // blank). Quarantine loudly, the laden branch's rule.
        const waypointPort = waypointCode();
        if (waypointPort == null) {
          // golden-QA loop 4 (the BAM TRITON class, run cd6147f1): the mark
          // carries COORDINATES now (WAYPOINT_PORTS is a map). A BALLAST hull
          // bound for the mark reads re-entrancy THROUGH it: open position AT
          // the mark, free_at = the fix→mark ETA — the internal grid first,
          // then the sea-route cache CACHE-ONLY where the grid is blind (the
          // loop-3 pattern; price never fetches, X44.13b) — and the funnel
          // prices the mark→load ballast leg from the mark's coords. A hull
          // whose leg does not compute stays loudly unresolved, exactly as
          // before; an unknown-trim hull keeps the quarantine too (a missing
          // draught is the pro-poll's job, not a reason to guess her story).
          const mark = waypointCoordsFor(destTextRaw);
          let nmToMark: number | null = null;
          let markBasis: string | null = null;
          if (mark != null && trim === "ballast" && pos.lat != null && pos.lon != null) {
            try {
              nmToMark = routeNmMemo({ lat: pos.lat, lon: pos.lon }, { lat: mark.lat, lon: mark.lon });
            } catch {
              const cachedLeg = env.seaRouteCacheNm
                ? await env.seaRouteCacheNm({ lat: pos.lat, lon: pos.lon }, { lat: mark.lat, lon: mark.lon }).catch(() => null)
                : null;
              if (cachedLeg != null) {
                nmToMark = cachedLeg.nm;
                markBasis = cachedLeg.basis;
              }
            }
          }
          if (mark == null || nmToMark == null) {
            unresolved.push({
              name: row.name,
              cause: "discharge_port_unresolved",
              reason: `${classLookThrough ? `${lookThroughVia} — the call` : `waypoint destination "${destTextRaw}"`} carries no routable port and her re-entrancy is unconfirmed — no open position to compute a ballast leg, free date or breakeven from (X40.5b.2: quarantine, never a blank-scored candidate)`,
            });
            continue;
          }
          reEntrant = true;
          readiness = "open";
          openCoords = { lat: mark.lat, lon: mark.lon };
          openDate = new Date(now.getTime() + (nmToMark / (speed * 24)) * DAYS).toISOString();
          flags.push(
            `waypoint transit "${destTextRaw}" — the mark carries coordinates but no routable port in the artifact (golden-QA loop 4): a ballast hull transiting toward the order's basin reads re-entrancy THROUGH the mark — ` +
            `open AT the mark (${mark.lat.toFixed(2)}/${mark.lon.toFixed(2)}), free at the fix→mark ETA (${Math.round(nmToMark).toLocaleString()} nm at ${speed} kn${markBasis ? ` over ${markBasis} — the grid is blind here` : " on the internal grid"}); ` +
            `the mark→load ballast leg prices from the mark's coordinates (X40.5b.2/X40.5b.4)`,
          );
          if (lookThroughVia) flags.push(`${lookThroughVia} — the call is looked THROUGH; the re-entry read decides`);
        } else {
          readiness = "open";
          openPort = waypointPort;
          flags.push(lookThroughVia
            ? `${lookThroughVia} — the leg is looked THROUGH: open position taken at the call, free_at comes from the leg after; re-entrancy unconfirmed${loadBasin ? "" : " (no basin for the load port)"}`
            : `waypoint transit — "${destTextRaw}" is a transit mark (X40.5b.2), open position taken at the waypoint; re-entrancy unconfirmed${loadBasin ? "" : " (no basin for the load port)"}`);
        }
      }
    } else if (pos == null && !row.heard) {
      // X40.6b.1 — no fix and nothing heard: no context to resolve her open
      // position from. The forbidden default (uncertain = ballast, available
      // now, current position) is dead — QUARANTINE, loud
      unresolved.push({
        name: row.name,
        cause: "no_position",
        reason: "no AIS fix and nothing heard — no context to resolve her open position (X40.6b.1: quarantine, never the ballast-available-now default)",
      });
      continue;
    } else if (pos == null) {
      // the desk's own heard tonnage: no AIS fix, so readiness rests on the
      // heard open position (counterparty_said — first-class evidence, X29.2),
      // not on observed trim
      readiness = "open";
      openPort = row.open_port_code ?? null;
      flags.push("no AIS fix — readiness rests on the heard open position, not on observed trim (X40.3 not applicable)");
    } else if (trim === "unknown") {
      // X40.6b.1 — moored or uncertain-trim: resolve from context (dep_port,
      // days stationary, draught, port type) or QUARANTINE. X42.23(b): the
      // context ladder RAN (trimClassWithContext above) — this row is what
      // genuinely cannot be resolved, with the ladder's last word named.
      // X42.33(k): the re-poll stamp rides the reason — quarantine is for
      // ambiguity that survives FRESH data
      // X14.2a's MIDDLE RUNG, which this branch was collapsing.
      //
      // `unknown` (no draught at all) and `indeterminate` (a draught that
      // exists and genuinely supports several stories) are different facts,
      // and quarantining both loses every dead-zone coaster. Live proof
      // (2026-08-09, 6,300 mt ex Orlivka): CHL APOLLO (7,920 dwt, 6.4 m) and
      // MEHEMT M (7,919 dwt, 4.7 m) are in band, in the circle, and shallow
      // enough for the 7 m Danube limit — both vanished as "uncertain trim"
      // when what the desk needed was to see them WITH the doubt named.
      //
      // A reading in the dead zone therefore KEEPS the hull, at her current
      // position, with both readings on the row. She is never promoted to
      // "in ballast, available now" — X40.6b.1 stands — she is presented as
      // indeterminate, which is what she actually is.
      const threeWay = threeWayTrim({ draught_m: pos?.draught_m ?? null, summer_draft_m: row.draft_m ?? null });
      if (threeWay.trim === "indeterminate" && pos != null) {
        readiness = "open";
        openPort = row.open_port_code ?? null;
        flags.push(
          `TRIM INDETERMINATE — ${threeWay.basis}. Could be: ${threeWay.alternatives.join(" / ")}. ` +
          `Kept at her current position with the doubt named (X14.2a middle rung), never promoted to "ballast, available now"` +
          (repollNote ? `; ${repollNote}` : ""),
        );
        flags.push("may already be fixed — AIS cannot see fixtures; only the mailbox or a reply confirms open");
      } else if (pos != null && pos.draught_m == null) {
        // ── X46.1(b) — NO draught reading at all: the BEHAVIOURAL context
        // still times her. The live Novo run (2026-08-10) quarantined 613
        // hulls right here — a position, often a destination, and no draught
        // field on the fix — and the board starved at "no free date". A
        // draught that EXISTS and stays ambiguous keeps the quarantine below;
        // an ABSENT draught is not ambiguity, it is a missing field, and the
        // open-position rebuild reads what the hull is DOING instead:
        //
        //   moored/anchored + destination → alongside working cargo: read as
        //     DISCHARGING NOW, free = now + the discharge allowance, open at
        //     her current fix (she frees where she sits — the fix is the one
        //     certain geography; the destination names the call, never moves
        //     her).
        //   moored/anchored + nothing declared → idle at rest: the X44.4
        //     open-now inference (below) dates her, flagged as an inference.
        //   otherwise + destination → an employed passage (X42.23b rung 3's
        //     claim, draught-independent): timed THROUGH the discharge —
        //     destination + vendor ETA, or position-derived at service speed;
        //     exactly the X40.4 mechanics of the laden branch below.
        //   otherwise → genuinely untimeable: quarantine, the cause named.
        // golden-QA R2 loop 3: a STATUS-LESS bare fix (inradius carries no
        // status — only pro does) sitting inside a port/anchorage reads as
        // idle-at-rest too. NEW VICTORY's week-old bare fix at the Novo
        // anchorage unresolved as "no status reported" while she was the
        // manual board's #1 — position-in-port IS the idle signal when no
        // status field exists at all.
        const nearPort = pos.lat != null && pos.lon != null && env.nearPortFor ? env.nearPortFor(pos.lat, pos.lon) : null;
        const idleAtRestHere = pos.status === "anchored" || pos.status === "moored"
          || (pos.status == null && nearPort != null);
        const destTextHere = (pos.dest_port_code ?? pos.destination_text ?? "").trim();
        // X46.3: the X14.2b DICTIONARY (plus a cached model open verdict)
        // decides what is not a port — was a lone /^for orders/ regex, and
        // "TO ORDER"/"ORDER"/"AWAITING ORDERS" slipped past it into the
        // unresolved_discharge_port pile. An open marker is NOT a destination:
        // moored + marker reads as idle-at-rest, never "discharging now".
        const hasDestHere = pos.dest_port_code != null
          || (destTextHere !== "" && destOpenMarker == null);
        // X47.D.32/33(b): an open-marker destination lifts REGARDLESS of
        // motion — "ORDER" broadcast by an UNDERWAY hull is still the
        // strongest open signal there is (X14.2b). Underway does not unmake
        // it: SEA PEARL S (13.1 kn, dest "ORDER", mid-band) quarantined for
        // "no free date" while advertising herself open. Open at her current
        // fix, dated by the named inference.
        if (!idleAtRestHere && !hasDestHere && destOpenMarker != null) {
          readiness = "open";
          if (pos.lat != null && pos.lon != null) openCoords = { lat: pos.lat, lon: pos.lon };
          openDate = new Date(now.getTime()).toISOString();
          openDateInferred = true;
          flags.push(
            `destination "${destTextHere}" is a self-declared OPEN marker (${destOpenMarker}, X14.2b) read from an underway hull — ` +
            `open at her current fix and dated by the X44.4 inference (named); underway does not unmake an open signal, and no discharge timing exists to verify (X47.D.32b)` +
            (repollNote ? `; ${repollNote}` : ""),
          );
        } else if (idleAtRestHere && hasDestHere) {
          readiness = pos.at_load_area ? "discharging_at_load_port" : "discharge_elsewhere_then_ballast";
          openPort = pos.at_load_area ? order.load_port : null;
          if (!pos.at_load_area && pos.lat != null && pos.lon != null) openCoords = { lat: pos.lat, lon: pos.lon };
          openDate = new Date(now.getTime() + cfg.discharge_allowance_d * DAYS).toISOString();
          flags.push(
            `moored-context resolution (X46.1b): ${pos.status} with destination "${destTextHere}" and NO draught reading — ` +
            `read as DISCHARGING NOW: free in ≈${cfg.discharge_allowance_d} d (allowance)${pos.at_load_area ? " at the load port" : " at her current fix; the ballast leg is measured from there"}. ` +
            `A draught field or a reply overrides the read; the quarantine is for a reading that EXISTS and stays ambiguous` +
            (repollNote ? `; ${repollNote}` : ""),
          );
        } else if (idleAtRestHere) {
          // idle at rest, nothing declared — the X44.4 inference below dates
          // her open NOW, named as an inference; the fix is her open position
          readiness = "open";
          if (pos.lat != null && pos.lon != null) openCoords = { lat: pos.lat, lon: pos.lon };
          flags.push(
            `idle at rest (${pos.status ?? `no status field — fix is inside ${nearPort?.code ?? "a port"} at ${nearPort?.nm ?? "?"} nm, the idle read comes from geography`}) with NO draught reading and ${destOpenMarker ? `destination "${destTextHere}" read as a self-declared OPEN marker (${destOpenMarker}, X14.2b) — an open signal, not a port` : "nothing declared"} — the X44.4 open-now inference dates her below, ` +
            `named as an inference; a missing draught field is not trim ambiguity (X46.1b)` +
            (repollNote ? `; ${repollNote}` : ""),
          );
        } else if (hasDestHere) {
          // an employed passage — time her THROUGH the discharge. Same
          // mechanics as the X40.4 laden branch: resolve the destination
          // (artifact first, the gazetteer deep-resolve second), vendor ETA
          // first, position-derived at service speed next — grid first, the
          // vendor sea-route CACHE where the grid is blind (golden-QA loop 3)
          // — loud unresolved last.
          let dest = pos.dest_port_code ?? env.resolvePort(destTextHere);
          let destCoords: { lat: number; lon: number } | null = null;
          let destDeepNote: string | null = null;
          if (!dest && env.resolvePlaceAsync) {
            const deep = await env.resolvePlaceAsync(destTextHere);
            if (deep.code) {
              dest = deep.code;
              if (deep.lat != null && deep.lon != null) destCoords = { lat: deep.lat, lon: deep.lon };
              if (deep.note) flags.push(deep.note);
            } else {
              destDeepNote = deep.note;
            }
          }
          // X46.3: the LAST rung — the enrich phase's cached model verdict,
          // gazetteer-verified at the write. The "model-resolved" provenance
          // rides the row wherever it decides a free_at.
          if (!dest && destClass?.code && destClass.purpose === "discharge_or_loading") {
            dest = destClass.code;
            if (destClass.lat != null && destClass.lon != null) destCoords = { lat: destClass.lat, lon: destClass.lon };
            flags.push(`dest "${destTextHere}" → ${destClass.code}${destClass.reason ? ` (${destClass.reason})` : ""}, discharge — model-resolved (X46.3, gazetteer-verified, cached in dest_resolutions)`);
          }
          // X47.D.33(c): a resolved WAYPOINT is a transit mark, looked
          // THROUGH — DARDANELLES/TRDAR/SKAW are not voyage ends. The leg
          // continues beyond; free_at comes from the leg after, never from
          // the mark itself. Named as its own cause, never
          // discharge_port_unresolved.
          if (dest && (WAYPOINT_PORTS.has(dest.toLowerCase()) || (destClass?.purpose === "bunkering" || destClass?.purpose === "waypoint_transit"))) {
            unresolved.push({
              name: row.name,
              cause: "waypoint_transit",
              reason: `destination ${dest} (${destTextHere}) is a ${destClass?.purpose === "bunkering" ? "BUNKER call" : "transit waypoint"} — looked THROUGH (X40.5b.2/X47.D.33c): her real discharge lies beyond the mark and is not declared; not a free_at at ${dest}, and not a discharge-port failure either`,
            });
            continue;
          }
          if (!dest) {
            unresolved.push({
              name: row.name,
              cause: "discharge_port_unresolved",
              reason: `unresolved_discharge_port: destination "${destTextHere}" does not resolve to a port${destDeepNote ? ` (${destDeepNote})` : ""}${destClass ? ` — the model verdict is ${destClass.purpose}${destClass.reason ? `: ${destClass.reason}` : ""} (X46.3, cached)` : ""} — no draught reading, so the employed-passage timing cannot even start; kept OUT of the ranking loudly, never dropped silently`,
            });
            continue;
          }
          let etaDischMs: number | null = pos.eta_utc ? Date.parse(pos.eta_utc) : null;
          if (etaDischMs == null || !Number.isFinite(etaDischMs)) {
            if (pos.lat != null && pos.lon != null) {
              try {
                const destRef = destCoords ? { lat: destCoords.lat, lon: destCoords.lon, code: dest } : dest;
                const nmToDisch = routeNmMemo({ lat: pos.lat, lon: pos.lon }, destRef);
                etaDischMs = now.getTime() + (nmToDisch / (speed * 24)) * DAYS;
                flags.push("no vendor ETA — timed from the position fix at service speed (assumed)");
              } catch {
                // golden-QA loop 3: the grid is BLIND here (the discharge sits
                // off the baked raster). The enrich phase bought fix→destination
                // legs into the PERMANENT sea_route_cache — read it CACHE-ONLY
                // (price never fetches, X44.13b). A miss keeps the loud
                // unresolved exactly as before.
                const cachedLeg = env.seaRouteCacheNm
                  ? await env.seaRouteCacheNm({ lat: pos.lat, lon: pos.lon }, destCoords ? { lat: destCoords.lat, lon: destCoords.lon } : { unlocode: dest }).catch(() => null)
                  : null;
                if (cachedLeg != null) {
                  etaDischMs = now.getTime() + (cachedLeg.nm / (speed * 24)) * DAYS;
                  flags.push(`no vendor ETA — timed from the position fix at service speed (assumed) over ${cachedLeg.basis} — the grid is blind here (golden-QA loop 3)`);
                } else {
                  etaDischMs = null;
                }
              }
            }
          }
          if (etaDischMs == null) {
            unresolved.push({
              name: row.name,
              cause: "discharge_timing_unverifiable",
              reason: `employed passage for ${dest} (no draught reading) but no vendor ETA and the fix is unroutable to the discharge port — timing unverifiable, loud`,
            });
            continue;
          }
          readiness = dest === order.load_port ? "inbound_laden" : "discharge_elsewhere_then_ballast";
          openPort = dest;
          openCoords = destCoords;
          openDate = new Date(etaDischMs + cfg.discharge_allowance_d * DAYS).toISOString();
          flags.push(
            `NO draught reading — ${pos.status ?? "status unreported"} with destination "${destTextHere}" read as an EMPLOYED PASSAGE (X46.1b): ` +
            `timed through discharge at ${dest} (ETA + ${cfg.discharge_allowance_d} d allowance; the X40.4 mechanics). ` +
            `Trim stays UNKNOWN on the row — the doubt is named, never the ballast-available-now default (X40.6b.1 stands)` +
            (repollNote ? `; ${repollNote}` : ""),
          );
        } else {
          unresolved.push({
            name: row.name,
            cause: "no_destination_not_idle",
            reason: `no free date computable: NO draught reading, ${pos.status ?? "no status reported"}, and ${destOpenMarker ? `destination "${destTextHere}" is a self-declared OPEN marker (${destOpenMarker}, X14.2b) — an open signal, not a voyage end to time through` : "no destination broadcast"} — not an employed passage to time through, not idle-at-rest to read as open (X46.1b: the reason names WHY; X40.6b.1's quarantine stands)` +
              (repollNote ? ` ${repollNote}` : ""),
          });
          continue;
        }
      } else {
        unresolved.push({
          name: row.name,
          cause: "trim_unresolvable",
          reason: `uncertain trim (${pos?.draught_m != null ? `draught ${pos.draught_m} m` : "draught absent"}${row.dwt != null ? `, dwt ${row.dwt.toLocaleString()}` : ""}) — ${trimVerdict.basis}${repollNote ? `; ${repollNote}` : ""} (X40.6b.1: quarantine, never "in ballast, available now" by default)`,
        });
        continue;
      }
    } else if (trim === "laden") {
      // X40.4 — a laden ship cannot sail to the load port: her open date is
      // ETA(discharge) + allowance + ballast(discharge → load). The funnel
      // computes the last leg itself once we hand it the discharge port as
      // her open position.
      if (pos?.at_load_area && pos.status && pos.status !== "underway") {
        readiness = "discharging_at_load_port";
        openPort = order.load_port;
        openDate = new Date(now.getTime() + cfg.discharge_allowance_d * DAYS).toISOString();
        flags.push(`discharging AT the load port — free in ≈${cfg.discharge_allowance_d} d (allowance)`);
      } else {
        const destText = pos?.dest_port_code ?? pos?.destination_text ?? null;
        let dest = pos?.dest_port_code ?? (destText ? env.resolvePort(destText) : null);
        // X46.3: an open-marker broadcast is NOT a port — the X14.2b read
        // outranks the gazetteer (the waterfall's fixed order). Laden with
        // her discharge undeclared, the free date cannot be timed; the open
        // signal rides as a finding, never as an unresolved port.
        if (!dest && destOpenMarker) {
          unresolved.push({
            name: row.name,
            cause: "orders_open",
            reason: `destination "${destText}" is a self-declared OPEN marker (${destOpenMarker}, X14.2b) — laden with her discharge undeclared: the open signal is a finding for the desk to call on, never an unresolved_discharge_port and never a free_at invented at a port that was not named (X46.3)`,
          });
          continue;
        }
        // X42.33(n): the gazetteer deep-resolves what the artifact's 178
        // names miss (ESVLC=Valencia, NGLOS=Lagos, IDSUB=Surabaya — real
        // codes, quarantined on every run before this). Coords ride for the
        // router's coordinate-snap.
        let destCoords: { lat: number; lon: number } | null = null;
        let destDeepNote: string | null = null;
        if (!dest && destText && env.resolvePlaceAsync) {
          const deep = await env.resolvePlaceAsync(destText);
          if (deep.code) {
            dest = deep.code;
            if (deep.lat != null && deep.lon != null) destCoords = { lat: deep.lat, lon: deep.lon };
            if (deep.note) flags.push(deep.note);
          } else {
            destDeepNote = deep.note;
          }
        }
        // X46.3: the LAST rung — the enrich phase's cached model verdict,
        // gazetteer-verified at the write. A cached discharge_or_loading code
        // ENDS the voyage (free_at = ETA + discharge time), the
        // "model-resolved" provenance named on the row.
        if (!dest && destText && destClass?.code && destClass.purpose === "discharge_or_loading") {
          dest = destClass.code;
          if (destClass.lat != null && destClass.lon != null) destCoords = { lat: destClass.lat, lon: destClass.lon };
          flags.push(`dest "${destText}" → ${destClass.code}${destClass.reason ? ` (${destClass.reason})` : ""}, discharge — model-resolved (X46.3, gazetteer-verified, cached in dest_resolutions)`);
        }
        if (!dest) {
          // a LOUD unresolved, never a silent drop — the Kamsar run lost 320
          // laden ships to a sparse gazetteer, more than the whole final list
          unresolved.push({
            name: row.name,
            cause: "discharge_port_unresolved",
            reason: `unresolved_discharge_port: destination "${destText ?? "unknown"}" does not resolve to a port${destDeepNote ? ` (${destDeepNote})` : ""}${destClass ? ` — the model verdict is ${destClass.purpose}${destClass.reason ? `: ${destClass.reason}` : ""} (X46.3, cached)` : ""} — the ship is kept OUT of the ranking loudly, never dropped silently`,
          });
          continue;
        }
        let etaDischMs: number | null = pos?.eta_utc ? Date.parse(pos.eta_utc) : null;
        let timingNote: string | null = null;
        if (etaDischMs == null || !Number.isFinite(etaDischMs)) {
          if (pos?.lat != null && pos?.lon != null) {
            try {
              // X42.33(n): a gazetteer-only code routes by its coordinates
              const destRef = destCoords ? { lat: destCoords.lat, lon: destCoords.lon, code: dest } : dest;
              const nmToDisch = routeNmMemo({ lat: pos.lat, lon: pos.lon }, destRef);
              etaDischMs = now.getTime() + (nmToDisch / (speed * 24)) * DAYS;
              flags.push("no vendor ETA — timed from the position fix at service speed (assumed)");
            } catch {
              // golden-QA loop 3: the grid is blind for this discharge — the
              // enrich phase's route prefetch bought the leg into the
              // PERMANENT sea_route_cache; CACHE-ONLY here (X44.13b), a miss
              // keeps the loud unresolved.
              const cachedLeg = env.seaRouteCacheNm
                ? await env.seaRouteCacheNm({ lat: pos.lat, lon: pos.lon }, destCoords ? { lat: destCoords.lat, lon: destCoords.lon } : { unlocode: dest }).catch(() => null)
                : null;
              if (cachedLeg != null) {
                etaDischMs = now.getTime() + (cachedLeg.nm / (speed * 24)) * DAYS;
                flags.push(`no vendor ETA — timed from the position fix at service speed (assumed) over ${cachedLeg.basis} — the grid is blind here (golden-QA loop 3)`);
              } else {
                etaDischMs = null;
                timingNote = "the fix is unroutable to the discharge port (>45 nm from the graph, or outside a baked basin) and no vendor-routed leg is cached (the enrich phase's prefetch buys it, golden-QA loop 3)";
              }
            }
          } else {
            timingNote = "no position fix on record";
          }
        }
        if (etaDischMs == null) {
          unresolved.push({
            name: row.name,
            cause: "discharge_timing_unverifiable",
            reason: `laden for ${dest} but no vendor ETA and ${timingNote ?? "no position fix"} — timing unverifiable, loud`,
          });
          continue;
        }
        readiness = dest === order.load_port ? "inbound_laden" : "discharge_elsewhere_then_ballast";
        openPort = dest;
        openCoords = destCoords; // X42.33(n): the funnel snaps to these when the code isn't baked
        openDate = new Date(etaDischMs + cfg.discharge_allowance_d * DAYS).toISOString();
        flags.push(`laden — timed through discharge at ${dest} (ETA + ${cfg.discharge_allowance_d} d allowance; X40.4)`);
      }
    } else {
      // trim "ballast" (unknown quarantined above; laden handled above) — she
      // is where she is, and her ballast leg is the funnel's to price
      readiness = "open";
      openPort = pos?.at_load_area ? order.load_port : (pos?.open_port_code ?? row.open_port_code ?? null);
    }

    // ── X44.4 — the idle ballast hull's open position and open date ──────────
    // Two separate absences were being read as one disqualification.
    //
    // (a) POSITION. A hull with no open_port_code but a live fix is not
    //     positionless; she is at those coordinates. Handing the funnel her fix
    //     lets it price the ballast leg exactly as it would from a named port.
    // (b) DATE. A ship stopped in ballast with nowhere declared is plausibly
    //     open NOW, and nothing in the lane said so. The inference is stated on
    //     the row — never passed off as a declared date — and the behaviour
    //     verdict may still demote her.
    if (openPort == null && openCoords == null && pos?.lat != null && pos?.lon != null
        && (trim === "ballast" || threeWayTrim({ draught_m: pos?.draught_m ?? null, summer_draft_m: row.draft_m ?? null }).trim === "indeterminate")) {
      openCoords = { lat: pos.lat, lon: pos.lon };
      flags.push(`open position taken at her CURRENT FIX ${pos.lat.toFixed(2)}/${pos.lon.toFixed(2)} — she carries no open port code, and coordinates route by snap (X44.4); the ballast leg below is measured from there`);
    }
    const idleAtRest = (pos?.status === "anchored" || pos?.status === "moored");
    const nothingDeclared = (pos?.dest_port_code ?? null) == null
      // X46.3: the X14.2b dictionary + a cached model open verdict decide —
      // was a lone /^for orders/ regex ("TO ORDER"/"ORDER" slipped it)
      && ((pos?.destination_text ?? "").trim() === "" || matchOpenMarker(pos?.destination_text) != null || destClass?.purpose === "orders_open");
    if (openDate == null && readiness === "open" && idleAtRest && nothingDeclared && trim !== "laden") {
      // Open NOW, and said out loud. The funnel already defaults a missing open
      // date to "now"; the defect X44.4 names was never the value, it was that
      // the inference was silent and the hull carried no position to price a
      // leg from. Giving this one fact a SECOND, different default (an
      // arbitrary buffer) would leave two competing assumptions for the same
      // unknown — measurably worse: it shifted timing for hulls the funnel
      // already dated and flipped their bridge_or_gone verdict.
      openDate = new Date(now.getTime()).toISOString();
      openDateInferred = true;
      flags.push(`open date INFERRED from idle state — not declared: ${pos?.status} with no destination broadcast, so read as open NOW (X44.4). A declared open or a reply overrides this; the behaviour verdict may demote her, and the board flags the date as inferred rather than quoting it as fact.`);
    }

    const laneIdx = enriched.length;
    enriched.push({
      row,
      trim,
      readiness,
      openDateInferred,
      loadIntakeAtLimit,
      laneFlags: flags,
      reEntrant,
      cand: {
        imo: row.imo,
        name: row.name,
        dwt: row.dwt,
        vessel_class: row.vessel_class,
        built_year: row.built_year ?? undefined,
        draft_m: row.draft_m ?? undefined,
        open_port: openPort ?? undefined,
        ...(openCoords ? { open_coords: openCoords } : {}), // X42.33(n)
        // a heard RANGE rides whole — the funnel prices the nearest member
        // and flags the assumption (X2.6); first-member truncation is dead
        ...(openPort == null && row.open_ports?.length ? { open_ports: row.open_ports, open_member_coords: row.open_member_coords } : {}),
        open_position_kind: openPort == null ? row.open_position_kind : "port",
        open_date: openDate ?? undefined,
        open_date_source: row.open_date_source ?? (row.open_date ? "sourced" : "assumed"),
        confidence: row.confidence,
        // survives the funnel's spread (its own keys win; this one collides
        // with nothing) — namesakes make a name-keyed lookup unsafe
        ...({ lane_idx: laneIdx } as object),
      } as TonnageCandidate,
    });
  }

  // ── X49.3 — THE CANCELLING LADDER, before any gate runs ────────────────
  // "Laycan: spot, bss vessel's dates" left the gate testing ETA against
  // NOTHING — every hull passed, including one 8 days out. The cancelling
  // the gates test against, with its SOURCE legible on every verdict:
  //   stated      — a parseable laycan_to the desk/broker actually said;
  //   synthesized — the doctrine window (lane-run stamps laycan_synthesized
  //                 from registration's X42.33o inference or its own
  //                 lane-time synthesis);
  //   inert       — neither: the gate CANNOT cancel, and it counts itself
  //                 (gates_inert on the run stats) rather than passing
  //                 every hull. The funnel still needs a window to parse,
  //                 so the inert run gates it on a far sentinel — nothing
  //                 drops, and the inert count says so.
  const parseDay = (s: string | null | undefined): number | null => {
    const ms = s != null ? Date.parse(s) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const statedToMs = parseDay(order.laycan_to);
  const synthToMs = order.laycan_synthesized ? parseDay(order.laycan_synthesized.to) : null;
  const cancellingMs = statedToMs ?? synthToMs;
  const cancellingSource: "stated" | "synthesized" | null =
    statedToMs != null && order.laycan_synthesized == null ? "stated"
    : cancellingMs != null ? "synthesized"
    : null;
  const gatesInert = cancellingMs == null ? 1 : 0;
  // date-only cancelling is END-OF-DAY (the funnel's own convention)
  const cancellingToRaw = statedToMs != null ? order.laycan_to! : order.laycan_synthesized?.to ?? null;
  const cancellingEndMs = cancellingMs != null
    ? cancellingMs + ((cancellingToRaw ?? "").trim().length <= 10 ? DAYS : 0)
    : null;
  const effLaycanFrom =
    parseDay(order.laycan_from) != null ? order.laycan_from!
    : order.laycan_synthesized != null && parseDay(order.laycan_synthesized.from) != null ? order.laycan_synthesized.from
    : isoDay(now.getTime());
  const effLaycanTo =
    cancellingToRaw ??
    isoDay(now.getTime() + 3650 * DAYS); // the inert sentinel — nothing can fail it; gates_inert is the count, not a pass

  // 3. the funnel — derived band, enriched positions (the X2 contract intact:
  //    spec → laycan → breakeven, every drop with stage + reason)
  const funnel = runMatchingFunnel(
    {
      qty_mt: order.qty_mt,
      load_port: order.load_port,
      load_ports: order.load_members ?? undefined, // X42.33(i): the range's member set
      load_member_coords: order.load_member_coords ?? undefined, // X55.10: gazetteer member coords for the snap
      load_coords: order.load_coords ?? null,
      disch_coords: order.disch_coords ?? null,
      laden_nm: ladenNm,
      disch_port: order.disch_port,
      laycan_from: effLaycanFrom,
      laycan_to: effLaycanTo,
      stowage_factor: order.stowage_factor ?? undefined,
      min_dwt: band.min_dwt,
      // X46.1(c): the funnel's size gate reads the PART-LOADER ceiling on a
      // capped stem — over-band part-loaders survive spec and rank as the EDGE
      // cohort (the lane's cohort split below assigns them), never dropped
      max_dwt: band.part_loader_max_dwt ?? band.max_dwt,
      needs_geared: order.needs_geared,
      max_age_y: order.max_age_y ?? undefined,
    },
    enriched.map((e) => e.cand),
    {
      now, service_speed_kn: speed,
      // golden-QA loop 7: the X49.3 ladder's provenance rides into the
      // funnel's laycan stage — stated gates hard (unchanged), synthesized
      // gates SOFT (the window bends to the tonnage; soft:true on the ledger)
      laycan_source: cancellingSource,
      ...(env.vendorBallastNmByImo?.size
        ? { vendorBallastNm: (c: { imo?: number }) => (c.imo != null ? env.vendorBallastNmByImo!.get(c.imo) ?? null : null) }
        : {}),
    },
  );
  const byIdx = new Map(enriched.map((e) => [(e.cand as unknown as { lane_idx: number }).lane_idx, e]));

  // 4. per survivor: the well (X40.6) and the fixability (X40.10)
  // X49.3: the EFFECTIVE window (stated → synthesized → inert sentinel), so a
  // laycan-less order can no longer NaN-poison the well or throw the funnel
  const laycanFromMs = Date.parse(effLaycanFrom);
  const laycanToMs = Date.parse(effLaycanTo) + (effLaycanTo.trim().length <= 10 ? DAYS : 0);
  const daysOut = (laycanFromMs - now.getTime()) / DAYS;
  // three regimes, one definition everywhere (the well's): prompt ≤ 5,
  // forward > 7, and the shoulder between them fires NEITHER the forward
  // headline/resweep nor the prompt advantage (bounty: a 6-day laycan used
  // to get the forward headline with bridge_or_gone definitionally absent)
  const regime: "prompt" | "forward" | "shoulder" =
    daysOut <= cfg.prompt_laycan_d ? "prompt" : daysOut > cfg.forward_laycan_d ? "forward" : "shoulder";
  const bunker = env.bunkerPrice();
  const indexDirection = env.indexDirection();

  // the run's day-rate ratio (X40.5) — computed from the mid-band class's
  // hire and the bunker hub, never a hand-set weighting
  const midClass = sizeClassFor(Math.round((band.min_dwt + band.max_dwt) / 2));
  const midPreset = (CLASS_PRESET[midClass] ?? CLASS_PRESET.supramax)();
  const midHire = env.classHire(midClass);
  const dayRatesForRun = dayRates({
    hire_usd_day: midHire.hire_usd_day,
    consumption_ballast_mt_d: midPreset.m.balFoE,
    consumption_idle_mt_d: midPreset.m.portIdleFo,
    bunker_price_usd: bunker.usd,
    basis: `hire ${midHire.basis}; bunker ${bunker.basis}; consumption from the ${midClass} preset`,
  });

  const candidates: LaneCandidate[] = [];
  /** X42.33(h): the below-the-fold set — priceable (a free date exists) but
   *  unpriced (no breakeven). Listed, never ranked among the priced. */
  const unpriced: LaneCandidate[] = [];
  /** X49.1: the sea gate's per-candidate inputs, captured as each candidate
   *  is built — her free date (the funnel's openFrom) and her free POSITION
   *  (the X40 likely-open origin: open_coords when the resolution carried
   *  them, else the open port's code — the same end the enrich prefetch
   *  buys, so the cache keys match by construction). Keyed by the candidate
   *  object — namesakes make a name-keyed lookup a different-ship bug. */
  const seaInputs = new Map<LaneCandidate, { openFromMs: number | null; coords: { lat: number; lon: number } | null; code: string | null; label: string }>();
  for (const s of funnel.survivors) {
    // lane_idx rides the spread — namesakes (LADY ANNA ×7) make a name-keyed
    // lookup a different-ship bug class
    const e = byIdx.get((s as unknown as { lane_idx?: number }).lane_idx ?? -1);
    const readiness = e?.readiness ?? "unknown";
    const row = e?.row;
    const freeAtMs = s.eta_date ? Date.parse(s.eta_date) : null;

    // τ is ship-specific: distress shortens it (urgency, not loyalty).
    // The destination "openness" signal fires only when she has NO known
    // destination (bounty #5 + verify N2): a LADEN ship's blank broadcast is
    // not advertising (her destination is where her cargo goes), and ANY trim
    // with a vendor-resolved dest_port_code is heading somewhere — only an
    // explicit FOR ORDERS overrides. A blank/FOR ORDERS with nothing resolved
    // is the genuine advertisement.
    const cls = sizeClassFor(s.dwt);
    const idx = env.indexTce(cls);
    const destText = row?.position?.destination_text ?? null;
    const explicitForOrders = matchOpenMarker(destText) != null; // X46.3: the X14.2b dictionary, not a lone /^for orders/ regex
    const destKnown = e?.trim === "laden" || row?.position?.dest_port_code != null;
    const motivationDest = destKnown && !explicitForOrders ? "NAMED" : destText;
    const motivation = motivationDiscounts(
      {
        days_stopped_ballast: e?.trim === "ballast" ? (row?.days_stopped_ballast ?? null) : null,
        destination_text: motivationDest,
        index_direction: indexDirection,
        index_tce_usd_day: idx.tce_usd_day,
        age_factor: row?.built_year != null ? (row.built_year >= 2015 ? 1 : row.built_year >= 2005 ? 0.9 : 0.78) : 1,
        now,
      },
      cfg,
    );
    const tauShip = cfg.tau_market_d * motivation.distress_factor;

    const well = freeAtMs != null
      ? laycanWell(
          {
            readiness,
            free_at_ms: freeAtMs,
            laycan_from_ms: laycanFromMs,
            laycan_to_ms: laycanToMs,
            now_ms: now.getTime(),
            tau_d: tauShip,
          },
          cfg,
        )
      : null;

    // fixability — only with a freight idea; the cost column survives regardless.
    // The LADEN leg is not optional: without it the implied TCE is fiction
    // (bounty #2: a no-discharge or unresolvable-discharge order computed
    // "clears" on a zeroed main leg) — unpriced, loudly, never guessed.
    let fix: FixabilityScore | null = null;
    const fixFlags: string[] = [];
    if (order.freight_idea_usd_mt != null && ladenNm == null) {
      fixFlags.push("no laden leg (discharge absent or unresolvable) — fixability UNPRICED, never computed on a zeroed leg");
    } else if (order.freight_idea_usd_mt != null && s.dwt != null && s.ballast_nm != null) {
      const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
      const ballastD = s.ballast_nm / (speed * 24);
      const ladenD = ladenNm != null ? ladenNm / (speed * 24) : 0;
      const idleD = s.idle_days ?? 0;
      const intake = intakeFor(s.dwt, order, band.constants_mt);
      const portD = (intake / cfg.handling_rate_mt_d) * 2;
      const bunkersUsd =
        (ballastD * preset.m.balFoE + ladenD * preset.m.ladFoE + portD * preset.m.portIdleFo) * bunker.usd;
      const war = env.warRisk(order.load_port, order.disch_port);
      const ports = env.portCosts(order.load_port, order.disch_port);
      fix = fixabilityScore(
        {
          dwt: s.dwt,
          built_year: s.built_year ?? row?.built_year ?? null,
          order: { qty_mt: order.qty_mt, tolerance: order.tolerance, option_direction: order.option_direction, freight_idea_usd_mt: order.freight_idea_usd_mt },
          constants_mt: band.constants_mt,
          voyage: {
            idle_d: idleD,
            ballast_d: ballastD,
            laden_d: ladenD,
            bunkers_usd: bunkersUsd,
            port_costs_usd: ports.usd,
            war_risk_usd: war.usd,
            basis: [
              `consumption from the ${cls} preset; bunker ${bunker.basis}`,
              `port costs ${ports.basis}`,
              `war risk ${war.basis}`,
              `index ${idx.basis}${indexDirection ? ` (${indexDirection})` : ""}`,
            ],
          },
          index_tce_usd_day: idx.tce_usd_day,
          motivation,
        },
        cfg,
      );
    }

    candidates.push({
      imo: s.imo,
      name: s.name,
      dwt: s.dwt,
      vessel_class: s.vessel_class ?? row?.vessel_class ?? null,
      built_year: s.built_year ?? row?.built_year ?? null,
      trim: e?.trim ?? "unknown",
      readiness,
      pending_ops: PENDING_OPS[readiness],
      re_entrant: e?.reEntrant ?? false,
      free_at: s.eta_date ?? null,
      free_at_inferred: e?.openDateInferred ?? false,
      cohort: (() => {
        // X46.1(c) / X47.D.33(d): on a CAPPED stem the cohort keys on the
        // STEM, never on what she can physically lift — a hull over
        // max-decl ×1.1 is a part-loader even when the load's draft limit
        // admits more (the MSC board-head embarrassment: 33.9k+ hulls
        // ranked "normal" above a 32,763 cap)
        if (band.part_loader_max_dwt != null) {
          const maxDecl = order.qty_mt * (1 + (order.tolerance ?? 0));
          return s.dwt != null && s.dwt <= maxDecl * 1.1 ? "normal" : "edge";
        }
        const cap = e?.loadIntakeAtLimit ?? null;
        if (cap != null && s.dwt != null) return s.dwt <= cap * 1.1 ? "normal" : "edge";
        // no draft limit at the load: the deadfreight rule against the stem
        const maxDecl = order.qty_mt * (1 + (order.tolerance ?? 0));
        return s.dwt != null && s.dwt <= maxDecl * 1.1 ? "normal" : "edge";
      })(),
      slack_d: well?.slack_d ?? null,
      idle_d: well?.idle_d ?? s.idle_days ?? null,
      open_port: s.ballast_from_port ?? (e?.cand.open_port ?? null),
      ballast_nm: s.ballast_nm,
      eta_date: s.eta_date,
      fixability: fix,
      clearing_freight_usd_mt: fix?.clearing_freight_usd_mt ?? null,
      be_freight_usd_mt: s.be_freight_usd_mt,
      tce_basis: s.tce_basis,
      cost_rank: null, // set below
      motivation: motivation.discounts,
      well,
      // golden-QA loop 7: the funnel's synthesized-window SOFT survivor —
      // a stated cancelling would have dropped her at the laycan stage; the
      // sea gate sets the same marker on its own soft keeps, and the
      // demotion sort below ranks her below every in-window candidate
      ...(s.outside_synthesized_window === true ? { window_soft: true as const } : {}),
      flags: [...(e?.laneFlags ?? []), ...fixFlags, ...s.flags],
    });
    // X49.1: the sea gate's inputs for exactly this candidate. openFromMs is
    // the funnel's own anchor (her free date at the open position — heard,
    // computed through the discharge, or the idle-now inference); the origin
    // is the likely-open position the enrichment resolved.
    {
      const openMs = e?.cand.open_date ? Date.parse(e.cand.open_date) : now.getTime();
      const coords = e?.cand.open_coords ?? null;
      const code = coords == null
        ? (e?.cand.open_port ??
           (s.ballast_from_port && !s.ballast_from_port.includes(",") ? s.ballast_from_port : null) ??
           null)
        : null;
      seaInputs.set(candidates[candidates.length - 1], {
        openFromMs: Number.isFinite(openMs) ? openMs : null,
        coords,
        code,
        label: e?.cand.open_port ?? s.ballast_from_port ?? "her open position",
      });
    }
  }

  // 4a. X40.5c — the behavioural gate stage runs AFTER the free economics
  //    gate (evidence costs money only on ships that could be approached).
  //    golden-QA loop 7: the funnel's synthesized-window soft drops ride with
  //    soft: true — what WOULD have dropped on a stated cancelling.
  const dropped = funnel.dropped.map((d) => ({ name: d.candidate.name, stage: d.stage as string, reason: d.reason, ...(d.soft === true ? { soft: true as const } : {}) }));
  const headlines: string[] = [];

  // X49.3 — the gate's own honesty, stated up front: what the cancelling IS
  // on this run (stated / synthesized / INERT-and-counted)
  if (order.laycan_synthesized != null && cancellingSource === "synthesized") {
    headlines.push(`cancelling SYNTHESIZED (X49.3): ${order.laycan_synthesized.from}→${order.laycan_synthesized.to} (rule ${order.laycan_synthesized.rule}) — ${order.laycan_synthesized.note}`);
  }
  if (gatesInert > 0) {
    headlines.push(
      `feasibility gate INERT (X49.3): the order carries no stated cancelling and no synthesizable window — ` +
      `every candidate passes the laycan/sea gates UNTESTED; gates_inert=${gatesInert} rides the run stats. ` +
      `A gate that cannot cancel must say so — register a cancelling or a spot/prompt laycan text and the gate re-arms`,
    );
  }

  // ── 4a-sea. X49.1 — THE SEA FEASIBILITY GATE (TIRYANDAFIL, 2026-08-13) ──
  // For every hull that survived the spec/band gates: the sea distance from
  // her free position (the X40 likely-open origin — her discharge port when
  // laden, her fix when idle) to the load port comes from the PERMANENT
  // sea_route_cache, CACHE-ONLY (price never fetches, X44.13b — the enrich
  // phase's prefetch buys exactly these legs). ETA = free date + nm/speed +
  // the funnel's buffer + chokepoint tolls; the verdict tests the cancelling
  // (stated or X49.3-synthesized — the source rides every verdict). This
  // REPLACES any great-circle feasibility verdict in the lane pass; the
  // grid's routeBetween stays the first-line instrument (calibrated ±7%)
  // and the great-circle fold ordering stays a capture-ordering, untouched.
  //
  // golden-QA loop 7 (2026-08-25, run bc4560f0): a past-cancelling verdict
  // HARD-drops only on a STATED cancelling. On the X49.3-SYNTHESIZED window
  // ("try vessels dates" — the window bends to the tonnage) she SURVIVES,
  // flagged with her sea ETA vs the synthesized cancelling named, demoted
  // below every in-window candidate, and the would-be drop rides the ledger
  // with soft: true. The live defect: MJ MASSA / DS MYKONOS / ASTORIA
  // hard-dropped here on an ASSUMED corridor (the cache dark for their legs)
  // against a synthesized cancelling — the gate was lying on both axes.
  //
  // The sea-routed ETA is the ONLY ETA that may reach a composed message:
  // a cache row stamps eta_date with it; a cache miss OMITS the date (named
  // on the row) — never a great-circle number. The corridor-factor fallback
  // (assumed, labelled) feeds the VERDICT only. Runs BEFORE the economics
  // and willingness gates: a hull that cannot make the stem by sea costs no
  // evidence spend (and the risk gate never drops — X42.33q — so final
  // membership is unchanged by the ordering).
  if (env.seaRouteCacheNm) {
    const polEnd: { lat: number; lon: number } | { unlocode: string } =
      order.load_coords ? { lat: order.load_coords.lat, lon: order.load_coords.lon } : { unlocode: order.load_port };
    // X55.10: the fallback's coordinates come from the GAZETTEER (warmed by
    // lane-run; the demoted baseline covers artifact-era codes) — the routing
    // artifact is never an identity source anymore.
    const polCoords = order.load_coords ?? coordsForCode(gazetteerCached(), order.load_port);
    const seaKept: LaneCandidate[] = [];
    for (const c of candidates) {
      const inp = seaInputs.get(c);
      if (!inp || inp.openFromMs == null || (inp.coords == null && inp.code == null)) {
        seaKept.push(c); // nothing to time her by — her existing unverifiable flags stand
        continue;
      }
      let leg: SeaGateLeg | null = null;
      try {
        leg = await env.seaRouteCacheNm(inp.coords ?? { unlocode: inp.code! }, polEnd);
      } catch (e2) {
        c.flags.push(`sea-route cache read failed (${(e2 as Error).message.slice(0, 80)}) — the gate falls to the corridor estimate, named (X49.1)`);
      }
      const v = seaGateVerdict({
        openFromMs: inp.openFromMs,
        origin: inp.coords, originLabel: inp.label,
        pol: polCoords, polLabel: order.load_port,
        leg, speedKn: speed,
      });
      // the message surface (X49.1): cache-sourced or ABSENT — never grid,
      // never great-circle. free_at keeps the first-line value for the
      // board's internal timing; eta_date is what outreach quotes.
      c.eta_date = v.source === "sea_cache" ? (v.etaIso ?? undefined) : undefined;
      c.flags.push(
        cancellingEndMs != null
          ? `sea feasibility vs ${cancellingSource} cancelling ${fmtDay(cancellingMs!)} (X49.1): ETA ~${v.etaMs != null ? fmtDay(v.etaMs) : "?"} — ${v.basis}`
          : `sea feasibility INERT — no cancelling to test against (gates_inert counted on the run stats, X49.3); ${v.basis}`,
      );
      if (cancellingEndMs != null && v.etaMs != null && v.etaMs > cancellingEndMs) {
        const reason = `sea ETA ~${fmtDay(v.etaMs)} vs ${cancellingSource} cancelling ${fmtDay(cancellingMs!)} — ${v.basis}`;
        if (cancellingGateFor(cancellingSource) === "soft") {
          // golden-QA loop 7: the window is SYNTHESIZED (X49.3) — "try vessels
          // dates" bends it to the tonnage. The drop the stated cancelling
          // WOULD have dealt is recorded soft:true; she survives, flagged with
          // her sea ETA and the synthesized cancelling named, demoted below
          // in-window candidates — never a hard kill on an inferred window.
          dropped.push({ name: c.name, stage: "sea_feasibility", reason: `${reason} — she cannot make the stem (X49.1)`, soft: true });
          c.window_soft = true;
          c.flags.push(`${reason} — outside the prompt window (synthesized basis — the desk decides): kept, demoted below in-window candidates (golden-QA loop 7)`);
          seaKept.push(c);
          continue;
        }
        dropped.push({
          name: c.name,
          stage: "sea_feasibility",
          reason: `${reason} — she cannot make the stem (X49.1)`,
        });
        continue;
      }
      seaKept.push(c);
    }
    candidates.length = 0;
    candidates.push(...seaKept);
  } else {
    headlines.push(
      "SEA FEASIBILITY GATE UNWIRED (X49.1): no sea-route cache hook on the lane env — the first-line grid verdicts stand " +
      "(calibrated ±7%) and the ETA surface is the grid's; the production lane wires the hook cache-only",
    );
  }

  const corridorCrossings = order.disch_port && env.zoneFlagsFor ? env.zoneFlagsFor(order.load_port, order.disch_port) : [];
  // X44.11 layer 1: GEOMETRIC recognition — country prefix + coordinates +
  // corridors; tokens are a hint. Areas come from the risk_areas TABLE via
  // env (the const is the loud fallback inside loadRiskAreas).
  const riskLegsAll = orderRiskLegs({
    load_port: order.load_port, disch_port: order.disch_port,
    load_lat: order.load_coords?.lat, load_lon: order.load_coords?.lon,
    disch_lat: order.disch_coords?.lat, disch_lon: order.disch_coords?.lon,
    corridor_crossings: corridorCrossings,
  }, env.riskAreas);
  // X44.11 gate_mode split: only war/piracy GATE areas qualify behaviorally.
  // flag_premium areas (ua-danube) price the corridor and say so per row;
  // sanctions-kind areas mark the subs-stage screen — never gated, never
  // inherited (the kind split is hard doctrine).
  const riskLegs = riskLegsAll.filter((a) =>
    (a.gate_mode ?? "gate") === "gate" && (a.kinds ?? ["war"]).some((k) => k === "war" || k === "piracy"));
  const flagPremiumAreas = riskLegsAll.filter((a) => a.gate_mode === "flag_premium");
  const sanctionsAreas = riskLegsAll.filter((a) => (a.kinds ?? []).includes("sanctions"));
  for (const a of flagPremiumAreas) {
    headlines.push(`RISK AREA ${a.key.toUpperCase()} (flag_premium${a.status === "proposed" ? ", PROPOSED — desk review pending" : ""}): a traded corridor — the war-risk premium rides the environment pricing and this headline, the gate never kills (X44.11)`);
  }
  for (const a of sanctionsAreas) {
    headlines.push(`SANCTIONS AREA ${a.key.toUpperCase()}${a.status === "proposed" ? " (PROPOSED — desk review pending)" : ""}: per-hull, per-entity screen at the SUBS stage — a clean result is one of the subjects; never inherited, never pre-outreach mass-screened (X44.11)`);
  }

  // 4b. X40.6b.2 — gate 2 (economics): the repositioning cost from open
  //    position to load port must clear reposition_cap × gross freight.
  //    Nothing failing gate 2 is approached, however comfortably it passes
  //    gate 1 (MACAW: 44% of gross). Gate 1 is the funnel's laycan stage;
  //    geographic region boxes are retired — gate 1 IS the region filter.
  const gated: LaneCandidate[] = [];
  let gate2Priced = false;
  for (const c of candidates) {
    if (order.freight_idea_usd_mt != null && c.dwt != null && c.ballast_nm != null) {
      gate2Priced = true;
      const cls = sizeClassFor(c.dwt);
      const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
      const hire = env.classHire(cls);
      const ballastDay = hire.hire_usd_day + preset.m.balFoE * bunker.usd;
      const repositionCost = (c.ballast_nm / (speed * 24)) * ballastDay;
      const intake = intakeFor(c.dwt, order, band.constants_mt);
      const gross = order.freight_idea_usd_mt * intake;
      if (gross > 0 && repositionCost > cfg.reposition_cap_pct * gross) {
        dropped.push({
          name: c.name,
          stage: "economics",
          reason:
            `repositioning $${Math.round(repositionCost / 1000)}k = ${Math.round((repositionCost / gross) * 100)}% of gross $${Math.round(gross / 1000)}k ` +
            `> cap ${Math.round(cfg.reposition_cap_pct * 100)}% (X40.6b.2: never approached, however comfortable gate 1 was)`,
        });
        continue;
      }
    }
    gated.push(c);
  }
  candidates.length = 0;
  candidates.push(...gated);

  // 4c. X40.5c — the behavioural gate for high-risk areas, spending evidence
  //    only on gate-2 survivors. A high-risk call is an OWNER's decision:
  //    qualify by OBSERVED track (current-voyage free pass first, 12-month
  //    history second), then fleet-mates INHERIT through the current
  //    controller. An evidence ERROR never feeds the gate nulls — it surfaces,
  //    and the gate's failure is loud, never a silent pass.
  if (riskLegs.length > 0) {
    if (!env.trackFor && !env.operatorFor) {
      headlines.push(
        `RISK GATE UNWIRED: the order touches ${riskLegs.map((a) => a.key).join(" + ")} but no track/operator evidence is injected — ` +
        `the behavioural gate did NOT run; every candidate carries the caveat, nothing was qualified (X40.5c)`,
      );
      for (const c of candidates) {
        c.flags.push(`risk gate NOT run (no evidence wired) — ${riskLegs.map((a) => a.key).join("+")} willingness unqualified`);
      }
    } else {
      if (!env.trackFor || !env.operatorFor) {
        headlines.push(
          `risk gate partially wired: ${!env.trackFor ? "NO track evidence (history proofs off)" : "NO operator evidence (inheritance off)"} — the gate runs degraded, stated (X40.5c)`,
        );
      }
      // evidence fetch, POOLED and error-surfaced (X38 — never 700 concurrent
      // queries; a thrown query never reads as "behaviourally unqualified")
      const evidenceErrors: { name: string; error: string }[] = [];
      const gateCandidates: (GateCandidate & { laneIdx: number })[] = [];
      const fetched = await pool(candidates, 8, async (c, laneIdx) => {
        const [trackR, opR] = await Promise.allSettled([
          env.trackFor && c.imo != null ? env.trackFor(c.imo) : Promise.resolve(null),
          env.operatorFor && c.imo != null ? env.operatorFor(c.imo) : Promise.resolve(null),
        ]);
        const track = trackR.status === "fulfilled" ? trackR.value : null;
        const operator = opR.status === "fulfilled" ? opR.value : null;
        if (trackR.status === "rejected") evidenceErrors.push({ name: c.name, error: `track — ${String(trackR.reason).slice(0, 120)}` });
        if (opR.status === "rejected") evidenceErrors.push({ name: c.name, error: `operator — ${String(opR.reason).slice(0, 120)}` });
        const blocked = c.open_port ? blockedPort({ code: c.open_port }) : null;
        return {
          imo: c.imo ?? -laneIdx - 1,
          name: c.name,
          operator: operator?.name ?? null,
          operator_imo: operator?.company_imo ?? null,
          operator_as_of: operator?.as_of ?? null,
          // X45.1a: the commercial-control fleet's keys ride into the gate
          commercial_control: operator?.commercial_control ?? undefined,
          track,
          blocked_presence: blocked,
          laneIdx,
        };
      });
      for (const r of fetched.results) {
        if (r.status === "fulfilled") gateCandidates.push(r.value);
        else evidenceErrors.push({ name: "(fetch)", error: String(r.reason).slice(0, 120) });
      }
      gateCandidates.sort((a, b) => a.laneIdx - b.laneIdx);
      if (evidenceErrors.length > 0) {
        headlines.push(
          `RISK GATE EVIDENCE ERRORS (${evidenceErrors.length}): ${evidenceErrors.slice(0, 3).map((e) => `${e.name}: ${e.error}`).join(" · ")} — ` +
          `the affected candidates were NOT dropped on missing evidence; the failures are stated, never swallowed`,
        );
      }
      // structured, never message-parsed — a vessel name with a colon keeps
      // her protection (verify NEW-3)
      const erroredNames = new Set(evidenceErrors.map((e) => e.name));
      const gate = runRiskGate(riskLegs, gateCandidates, now, cfg);
      const gateByLaneIdx = new Map(gateCandidates.map((g) => [g.laneIdx, g]));
      const kept: LaneCandidate[] = [];
      for (const [i, c] of candidates.entries()) {
        const gc = gateByLaneIdx.get(i);
        if (!gc) {
          // the fetch itself failed for this one — kept, never a silent crash
          c.flags.push("risk gate evidence UNAVAILABLE (fetch failed) — kept, never dropped on a missing answer");
          kept.push(c);
          continue;
        }
        const v = gate.verdicts.get(gc.imo)!;
        c.risk_gate = { status: v.status, legs: v.legs, note: v.note };
        const evidenceFailed = erroredNames.has(c.name);
        if (v.status === "unproven" && !evidenceFailed) {
          // X42.33(q): RE-ROUTE, NEVER JUST KILL — the GOA gate emptied Jorf's
          // board where Mundra listed. A gate-failed hull gets the Cape
          // alternative PRICED on her row: extra days, extra $/mt — the desk
          // chooses economics vs risk. And "no observed track" (unproven) is
          // a different fact from "observed diverting" (unwilling): the
          // diverting hull's re-route is her DEMONSTRATED choice.
          const failedLegs = v.legs.filter((l) => l.status !== "proven").map((l) => l.leg);
          // the diverting fact: her current voyage's dep→dest crosses the
          // area but she shows no corridor presence while en route
          const cl = gc.track?.currentLeg ?? null;
          const diverting = !!(cl?.dest && !cl.inCorridor && cl.dep && env.zoneFlagsFor
            && env.zoneFlagsFor(cl.dep, cl.dest).some((z) => failedLegs.includes(z)));
          let reroute: LaneCandidate["reroute"] = null;
          if (order.disch_port && ladenNm != null && env.routeAvoidNm) {
            const altNm = env.routeAvoidNm(order.load_port, order.disch_port, failedLegs);
            if (altNm != null && altNm > ladenNm) {
              const extraDays = (altNm - ladenNm) / (speed * 24);
              const cls = sizeClassFor(c.dwt);
              const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
              const hire = env.classHire(cls);
              const extraUsd = extraDays * (hire.hire_usd_day + preset.m.ladFoE * bunker.usd);
              const intake = c.dwt != null ? intakeFor(c.dwt, order, band.constants_mt) : null;
              const extraPerMt = intake != null && intake > 0 ? extraUsd / intake : null;
              // The row must rank on the economics she can ACTUALLY deliver.
              // Leaving be_freight_usd_mt at the gated lane's figure ranked
              // her against a voyage she is not going to make — the priced
              // alternative would have been a footnote on a wrong number.
              const beDirect = c.be_freight_usd_mt ?? null;
              const beRerouted = beDirect != null && extraPerMt != null
                ? Math.round((beDirect + extraPerMt) * 100) / 100
                : null;
              reroute = {
                avoided: failedLegs,
                extra_days: Math.round(extraDays * 10) / 10,
                extra_usd_mt: extraPerMt != null ? Math.round(extraPerMt * 100) / 100 : null,
                be_direct_usd_mt: beDirect,
                be_rerouted_usd_mt: beRerouted,
                note:
                  `${failedLegs.join("+")}-gated: re-routed +${extraDays.toFixed(1)} d` +
                  (extraPerMt != null ? `, +$${extraPerMt.toFixed(2)}/mt` : "") +
                  (beRerouted != null && beDirect != null ? `, BE ${beRerouted.toFixed(2)} vs ${beDirect.toFixed(2)} direct` : "") +
                  ` — the desk weighs economics against risk`,
              };
              // the achievable number becomes the ranking number; the direct
              // one stays on the reroute for the comparison
              if (beRerouted != null) c.be_freight_usd_mt = beRerouted;
            }
          }
          c.reroute = reroute;
          // a re-route can push her past the desk's idea — say so rather than
          // leaving a "clears" verdict computed on the gated leg
          if (reroute?.be_rerouted_usd_mt != null && order.freight_idea_usd_mt != null
              && reroute.be_rerouted_usd_mt > order.freight_idea_usd_mt) {
            c.flags.push(
              `re-routed BE $${reroute.be_rerouted_usd_mt.toFixed(2)}/mt is ABOVE the freight idea $${order.freight_idea_usd_mt}/mt — ` +
              `she does not clear the Cape way round; any clearance shown was computed on the gated leg (X42.33q)`,
            );
          }
          c.flags.push(
            (diverting
              ? `OBSERVED DIVERTING around ${failedLegs.join("+")} on her current voyage — unwilling, a different fact from no-track (X42.33q)`
              : `unproven in ${failedLegs.join("+")} (no observed track)`) +
            (reroute ? ` — ${reroute.note}` : " — no around-route computable, kept and flagged") +
            "; she stays on the board, ranked on economics the desk can weigh against the risk",
          );
          kept.push(c);
          continue;
        }
        if (evidenceFailed) {
          c.flags.push(`risk gate evidence UNAVAILABLE for this candidate — kept, never dropped on a missing answer (the failure is in the headlines)`);
        } else if (v.status === "inherited" || v.status === "inherited_unverified") {
          c.flags.push(`risk-willingness ${v.status.replace("_", " ")} — ${v.legs[0]?.inherited_via ?? v.note}${v.status === "inherited_unverified" ? " (controller continuity unverified — a sale breaks it)" : ""}`);
        } else {
          c.flags.push(`risk-willingness proven by observed track (${riskLegs.map((a) => a.key).join("+")})`);
        }
        kept.push(c);
      }
      candidates.length = 0;
      candidates.push(...kept);
      if (gate.proven_operators.size > 0) {
        const inherited = candidates.filter((c) => c.risk_gate?.status === "inherited" || c.risk_gate?.status === "inherited_unverified");
        if (inherited.length > 0) {
          headlines.push(`${inherited.length} candidate(s) inherit risk-willingness via proven operators (${[...gate.proven_operators.values()].map((p) => p.display).slice(0, 4).join(", ")}) — the decision sits with the owner, not the hull; sanctions screening is NEVER inherited (X40.5c)`);
        }
      }
      const droppedCount = dropped.filter((d) => d.stage === "risk_gate").length;
      // X42.33(q): gate-failed rows are KEPT with the priced re-route — the
      // headline reports reroutes, not kills
      const rerouted = candidates.filter((c) => c.reroute != null).length;
      if (rerouted > 0) headlines.push(`behavioural gate (${riskLegs.map((a) => a.key).join(" + ")}): ${rerouted} hull(s) unproven — KEPT with the Cape alternative priced on the row (X42.33q: re-route, never just kill)`);
      if (droppedCount > 0) headlines.push(`behavioural gate: ${droppedCount} hull(s) dropped on evidence errors (X40.5c)`);
    }
  }

  // 5. X42.33(h) — UNPRICED ≠ RANKED: the three-way partition BEFORE the
  //    ranking. Rows missing breakeven used to interleave with priced rows
  //    (124/140 on the Mundra run; a no-breakeven-no-date row ranked 23rd).
  //    Priced rows rank; priceable-but-unpriced sit below a named fold; a
  //    row lacking BOTH breakeven and free date is UNRESOLVED, never a
  //    candidate (X40.5b's blank-score doctrine applied to economics).
  {
    const priced: LaneCandidate[] = [];
    const belowFold: LaneCandidate[] = [];
    const unresolvedBefore = unresolved.length;
    for (const c of candidates) {
      if (c.be_freight_usd_mt != null) {
        priced.push(c);
      } else if (c.free_at != null) {
        c.flags.push("below the pricing fold — no breakeven computed; she has a free date and prices the moment a freight idea lands (X42.33h)");
        belowFold.push(c);
      } else if (c.re_entrant === true) {
        // X40.5b.2/4 meets X42.33(h): a waypoint-looked-through re-entrant is
        // kept ON THE BEHAVIOURAL SIGNAL by the older doctrine ("never
        // dropped") — her economics were never computed by design (no ballast
        // leg from a transit mark). She stays a candidate, flagged, sorted to
        // the priced list's tail by the null economics — never silently
        // interleaved as if priced.
        c.flags.push("re-entrant without computed economics — kept on the behavioural signal (X40.5b.2/4); prices when her open estimate resolves (X42.33h carve-out)");
        priced.push(c);
      } else {
        unresolved.push({
          name: c.name,
          cause: "no_breakeven_no_date",
          reason: "no breakeven AND no free date — nothing to price or time her by; unresolved, never a blank-scored candidate (X42.33h)",
        });
      }
    }
    candidates.length = 0;
    candidates.push(...priced);
    unpriced.push(...belowFold);
    const econUnresolved = unresolved.length - unresolvedBefore;
    if (belowFold.length || econUnresolved) {
    }
    headlines.push(`pricing partition (X42.33h): ${priced.length} priced and ranked · ${belowFold.length} below the pricing fold (no breakeven — a freight idea prices them) · ${econUnresolved} unresolved (no breakeven AND no free date) — unpriced never outranks priced`);
    }    // ── X44.12a THE COHORT SPLIT (Artem, 2026-08-10) ──────────────────────
    // "Almost all vessels are handys… a handy in the river is an edge case.
    // The system should rely on more normal cases and ask the user after the
    // normal set if he wants to widen." The board LEADS with the parcel-fit
    // cohort; part-loaders stay ranked but sit BEHIND them, and the widen-ask
    // is explicit. Stable within cohort: the cost_rank ordering survives.
    {
      const normal = candidates.filter((c2) => c2.cohort === "normal").length;
      const edge = candidates.length - normal;
      if (edge > 0) {
        headlines.push(
          `COHORT SPLIT (X44.12a): ${normal} parcel-fit vessel(s) lead the board (deadfreight ≤10% at the load limit) · ` +
          `${edge} PART-LOADER(S) held behind the ask — bigger tonnage lifting the minimum at owners' option is an EDGE case; ` +
          `say "widen" to work them. They stay ranked and priced below the normal cohort, never blended.` +
          (band.part_loader_max_dwt != null
            ? ` On this CAPPED stem they fix the full parcel only if the charterer widens or takes a part cargo — that ask is the gate, and the cap no longer drops them (X46.1c: the split applies to moloo-capped stems, not only open ceilings; admission ceiling ${band.part_loader_max_dwt.toLocaleString()} dwt).`
            : ""),
        );
      }
      if (normal === 0 && candidates.length > 0) {
        headlines.push(`the NORMAL cohort is EMPTY — every candidate is a part-loader. That is itself a finding: on this basin it usually means the parcel-fit fleet is unsized or unswept (suspect statics/coverage before believing it) — and the edge cohort is presented only because nothing normal exists.`);
      }

  }

  // X46.1(b) — the free_at coverage tally rides the run notes: how many hulls
  // leave with a computed free date, and the unresolved pile COUNTED BY CAUSE,
  // so a starving run reads as starvation (a solvable data gap), never as a
  // thin market.
  {
    const timed = [...candidates, ...unpriced].filter((c) => c.free_at != null).length;
    const CAUSE_LABELS: Record<string, string> = {
      no_position: "no position (no AIS fix, nothing heard)",
      no_destination_not_idle: "no destination and not idle — untimeable",
      trim_unresolvable: "trim unresolvable on a reading that EXISTS",
      discharge_port_unresolved: "discharge port unresolved",
      discharge_timing_unverifiable: "discharge timing unverifiable",
      no_breakeven_no_date: "no breakeven AND no free date",
      orders_open: "destination is a self-declared open marker (X14.2b) — discharge undeclared",
    };
    const tally = new Map<string, number>();
    let otherUnresolved = 0;
    for (const u of unresolved) {
      if (u.cause) tally.set(u.cause, (tally.get(u.cause) ?? 0) + 1);
      else otherUnresolved++;
    }
    const parts = [...tally.entries()].map(([k, n]) => `${n} ${CAUSE_LABELS[k] ?? k}`);
    if (otherUnresolved > 0) parts.push(`${otherUnresolved} held on other grounds (dwell / blocked port / parcel physics — named per row)`);
    headlines.push(
      `free_at coverage (X46.1b): ${timed} hull(s) leave with a computed free date · ${unresolved.length} loud-unresolved` +
      (parts.length ? ` — ${parts.join(" · ")}` : "") +
      `; every unresolved reason names WHY no free_at was computable`,
    );
  }

  // 5a. the ranking (X40.5a: rank first, derive groups only for a human
  //    summary — never group before ranking)
  const costOrdered = [...candidates].sort(
    (a, b) => (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity),
  );
  costOrdered.forEach((c, i) => { c.cost_rank = i + 1; });

  const hasIdea = order.freight_idea_usd_mt != null;
  if (hasIdea) {
    // X40.6 floor rule 2: on a forward cargo a will_not_wait ship ranks BELOW
    // any ship whose free_at lands inside [open − 2 d, cut] — a HARD ordering,
    // not a tiebreak. With idle out of the score (X40.6b.3), P(gone) IS the
    // too-early mechanism — this is where it bites.
    const inWindow = (c: LaneCandidate) =>
      c.free_at != null &&
      Date.parse(c.free_at) >= laycanFromMs - 2 * DAYS &&
      Date.parse(c.free_at) <= laycanToMs;
    candidates.sort((a, b) => {
      if (regime === "forward") {
        const aw = a.well?.will_not_wait === true;
        const bw = b.well?.will_not_wait === true;
        if (aw !== bw) {
          if (aw && !bw && inWindow(b)) return 1;
          if (bw && !aw && inWindow(a)) return -1;
        }
      }
      const fa = a.fixability?.fixability_usd_day ?? -Infinity;
      const fb = b.fixability?.fixability_usd_day ?? -Infinity;
      // the well's other floor rule rides the comparator: prompt → OPEN
      // outranks equal-cost pending-op
      if (Math.abs(fa - fb) <= cfg.equal_cost_band_usd_day) {
        if (regime === "prompt" && (a.well?.prompt_open_advantage || b.well?.prompt_open_advantage)) {
          return a.well?.prompt_open_advantage ? -1 : 1;
        }
      }
      return fb - fa || (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity);
    });
  } else {
    candidates.sort((a, b) => (a.cost_rank ?? 1e9) - (b.cost_rank ?? 1e9));
  }
  // golden-QA loop 7 — the synthesized-window SOFT survivors' demotion: a hull
  // past the X49.3 window's cancelling (a stated cancelling would have dropped
  // her at laycan or sea_feasibility) ranks BELOW every in-window candidate.
  // Stable, so the fixability/cost order survives WITHIN each side; the
  // outermost cohort sort runs next and preserves this order inside each
  // cohort. A named flag on the row says why — never a fabricated score.
  candidates.sort((a, b) => {
    const wa = a.window_soft === true, wb = b.window_soft === true;
    return wa === wb ? 0 : wa ? 1 : -1;
  });
  // X44.12a — the OUTERMOST order is the cohort: parcel-fit fronts the board,
  // part-loaders (the edge cases) follow. Stable, so every ranking above
  // survives WITHIN each cohort. This must run after the final sorts, or the
  // fixability comparator quietly re-blends the cohorts (it did).
  candidates.sort((a, b) => (a.cohort === b.cohort ? 0 : a.cohort === "normal" ? -1 : 1));

  // 6. the surfaces (X40.7) and the headlines
  const risk = env.riskZone(order.load_port, order.disch_port);
  const commodity = (order.commodity ?? "").trim().toLowerCase();
  const grabHint = GRAB_HINT_COMMODITIES.some((g) => commodity.includes(g));
  const gear = order.needs_geared === true
    ? { required: true as boolean | null, note: "gear required by the order — enforced at spec stage" }
    : grabHint
      ? {
          required: null as boolean | null,
          note: `gear TBC — ${order.commodity} is grab-discharged at ports with little shore equipment; ask in the first message, NEVER inferred from size class (X40.7)`,
        }
      : { required: null as boolean | null, note: "gear not indicated — unasked" };

  if (!gate2Priced) {
    headlines.push(
      hasIdea
        ? "gate 2 (reposition cap) found no priced candidates — every survivor lacked ballast or dwt data; stated, never assumed (X40.6b.2)"
        : "gate 2 (reposition cap) UNPRICED without a freight idea — the time gate ran; the economics gate needs the idea or the index screen (X40.6b.2)",
    );
  }
  // X42.21(b): the discharge state is a HEADLINE, one of three honest shapes —
  // the assumption flagged, or the desk question leading (never a silent zero)
  if (order.disch_assumed && order.disch_port) {
    headlines.unshift(`discharge ASSUMED: ${order.disch_port} (the country's principal port, X42.21b) — every row is priced on the assumption; correct it and the run reprices`);
    for (const c of candidates) {
      c.flags = [...(c.flags ?? []), `discharge assumed ${order.disch_port} — the country's principal port, flagged on every row (X42.21b)`];
    }
  } else if (!order.disch_port) {
    headlines.unshift(`DESK QUESTION: which discharge port? — the laden leg is unpriced until answered; candidates below are time-and-band screened only (X42.21b)`);
  }
  if (hasIdea && ladenNm == null) {
    headlines.push("fixability UNPRICED — the laden leg is absent or unresolvable (discharge port needed); the cost column leads with the reason on every row");
  } else if (hasIdea) {
    const clearers = candidates.filter((c) => c.fixability?.clears);
    if (clearers.length === 0) {
      // X40.10a.4 — a freight idea at which NO candidate clears is its own
      // headline finding, with the clearing freight for the best N
      const best = candidates
        .filter((c) => c.clearing_freight_usd_mt != null && Number.isFinite(c.clearing_freight_usd_mt))
        .sort((a, b) => (a.clearing_freight_usd_mt ?? Infinity) - (b.clearing_freight_usd_mt ?? Infinity))
        .slice(0, 5);
      headlines.push(
        `NO CANDIDATE CLEARS at $${order.freight_idea_usd_mt}/mt — the desk's counter-number, computed: ` +
          (best.length
            ? best.map((c) => `${c.name} clears at $${c.clearing_freight_usd_mt}/mt`).join("; ")
            : "no computable clearing freight on the board"),
      );
    } else {
      headlines.push(`at $${order.freight_idea_usd_mt}/mt: ${clearers.length} of ${candidates.length} candidates clear their reservation`);
    }
  } else {
    headlines.push("no freight idea on the order — cost-ranked (X40.5 as the column); fixability needs the charterer's idea");
  }
  if (unresolved.length > 0) {
    headlines.push(`${unresolved.length} candidate(s) LOUD-unresolved (discharge port or timing) — visible in the list, never dropped silently`);
  }
  const riskyCandidates = candidates.filter((c) => c.well?.laycan_risk);
  if (candidates.length === 1 && candidates[0].well?.laycan_risk) {
    headlines.push("the ONLY candidate is laycan_risk — a laycan-risk ship is never offered as a sole candidate (X40.6 floor rule 1)");
  } else if (riskyCandidates.length > 0) {
    headlines.push(`${riskyCandidates.length} candidate(s) flagged laycan_risk (slack < k × pending ops)`);
  }
  if (regime === "forward") {
    const resweep = cfg.resweep_offsets_d.map((d) => new Date(laycanFromMs - d * DAYS).toISOString().slice(0, 10));
    headlines.push(
      `forward laycan (${daysOut.toFixed(0)} d out): a snapshot as of ${now.toISOString().slice(0, 10)} — the lane re-sweeps at ` +
        cfg.resweep_offsets_d.map((d, i) => `T−${d} (${resweep[i]})`).join(" and ") +
        ` rather than trusting today's picture (X40.6)`,
    );
  }
  if (risk.level != null && risk.level >= 2) {
    headlines.push(`VOYAGE RISK ZONE: ${risk.note} — a material share of owners decline outright; the rest price it into the freight (X40.7)`);
  }
  if (gear.required === null && grabHint) headlines.push(gear.note);
  const reEntrants = candidates.filter((c) => c.re_entrant);
  if (reEntrants.length > 0) {
    headlines.push(`${reEntrants.length} basin re-entrant(s) on the board (${reEntrants.map((c) => c.name).slice(0, 5).join(", ")}${reEntrants.length > 5 ? "…" : ""}) — coming home empty, hunting the re-entry cargo (X40.5b.4)`);
  }

  return {
    band,
    regime,
    candidates,
    unpriced,
    unresolved,
    dropped,
    headlines,
    day_rates: dayRatesForRun,
    risk,
    gear,
    resweep_dates:
      regime === "forward"
        ? cfg.resweep_offsets_d.map((d) => new Date(laycanFromMs - d * DAYS).toISOString().slice(0, 10))
        : [],
    config: cfg,
    stages: { ...funnel.stages, gates_inert: gatesInert },
    verdict: funnel.verdict,
  };
}
