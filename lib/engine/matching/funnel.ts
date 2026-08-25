/**
 * Vessel matching funnel (SOW F4): deterministic, auditable, no LLM.
 *
 * open tonnage → spec fit → laycan feasibility → ranked shortlist.
 * THE FUNNEL IS PRESERVED: every dropped candidate is dropped loudly, with
 * the stage and the reason — the same "nothing is ever silently dropped"
 * invariant the ledger lives by. Candidates we cannot verify (unknown ports,
 * no registry position) are kept and flagged, never discarded.
 */

import { routeBetween, riverSegment, RoutingError } from "@/lib/engine/routing";
import { buildMiniEstimateInput, miniEstimate } from "./tce";
import { restrictiveDraft, liftableIntake, classTypicalDwt, RIVER_WATER_DENSITY, SULINA_BAR_DRAFT_M, SEA_RIVER_CLASSES, BALLAST_DRAFT_RATIO } from "./intake";
import { cancellingGateFor } from "./sea-gate";

export interface CargoRequirement {
  qty_mt: number;
  load_port: string; // UN/LOCODE or routing port code
  /** X42.33(i): a ranged load's member set (WCI → [INMUN, INKAN, …]) — each
   *  candidate's ballast prices to her NEAREST member, the member named.
   *  load_port stays the anchor (laden leg, war, port costs). */
  load_ports?: string[];
  /** X55.10: the members are gazetteer-keyed now — their coordinates ride so
   *  a member the baked graph never heard still prices by coordinate-snap. */
  load_member_coords?: Record<string, { lat: number; lon: number }> | null;
  /** The load port's coordinates, when the baked routing artifact does not
   *  know its code. Same identity-vs-routability split as the candidate's
   *  `open_coords`: UAORL, RUNVS-side river berths and other gazetteer-only
   *  places resolve cleanly and route only by coordinate-snap. Without this the
   *  ballast leg to the load port fails for EVERY candidate, so no ETA, no free
   *  date, and the whole board falls to "no breakeven AND no free date". */
  load_coords?: { lat: number; lon: number } | null;
  /** the discharge port's coordinates — same reason as `load_coords`. Without
   *  it the funnel's laden leg is unroutable, every survivor loses its
   *  breakeven, and the whole board sits below the pricing fold. */
  disch_coords?: { lat: number; lon: number } | null;
  /** the laden leg in nm, already routed by the caller — preferred over
   *  re-deriving it here. One fact, one derivation. */
  laden_nm?: number | null;
  /** Stem's discharge — required for TCE ranking (X2.5); without it survivors stay score-ranked and say why. */
  disch_port?: string;
  laycan_from: string; // ISO date
  laycan_to: string; // ISO date
  /** Cargo stowage factor, cft/mt — without it the intake volume check is skipped and flagged (X2.4). */
  stowage_factor?: number;
  min_dwt?: number;
  max_dwt?: number;
  max_draft_m?: number;
  max_age_y?: number;
  needs_geared?: boolean;
  needs_grain?: boolean;
}

export interface TonnageCandidate {
  imo?: number;
  name: string;
  /** NULL when unknown — an unverified dwt is flagged, never coerced to 0 and
   *  never spec-dropped as "dwt 0 below minimum" (X2.1). */
  dwt: number | null;
  vessel_class?: string | null;
  built_year?: number;
  draft_m?: number;
  /** X42.33(n): gazetteer coords for an open_port the baked graph doesn't
   *  carry — the funnel routes her by coordinate-snap and says so. */
  open_coords?: { lat: number; lon: number };
  geared?: boolean;
  grain_fitted?: boolean;
  open_port?: string;
  /** Range grammar (X2.6): member port codes when the position is an area. */
  open_ports?: string[];
  /** X55.10: the members are gazetteer-keyed now — coordinates per member so
   *  the router's coordinate-snap prices a member the baked graph never heard. */
  open_member_coords?: Record<string, { lat: number; lon: number }>;
  open_position_kind?: "port" | "range";
  open_date?: string; // ISO date
  /** X2.2: "sourced" = extracted open/ETA date; "assumed" = last-heard fallback. */
  open_date_source?: "sourced" | "assumed";
  /** 0..1 corroborated confidence from the ledger. */
  confidence: number;
  /** Where the pool found this candidate (X2/X2.7): the tenant's own facet, the
   *  released market plane, or an AIS-inferred opening. */
  pool_source?: "own" | "market" | "ais_inferred";
  /** X42.11(c): IMO-completeness — a candidate surfaces with its IMO or an
   *  EXPLICIT resolution state. "pending_alias" = named and in the X35
   *  lane's queue; "unresolved" = no alias either — a defect, not a row. */
  resolution?: "imo" | "pending_alias" | "unresolved";
  evidence_refs?: string[];
}

export interface ScoredCandidate extends TonnageCandidate {
  score: number;
  eta_date?: string;
  ballast_nm?: number;
  /** The port the ballast leg was priced from (nearest member for ranges). */
  ballast_from_port?: string;
  /** X2.3: arrival before laycan_from is priced as idle days, never dropped. */
  idle_days?: number;
  /** X2.5: required freight to owner's breakeven at class TC, $/mt — the
   *  PRIMARY ranking number. Null when unpriced (no discharge / unverifiable). */
  be_freight_usd_mt?: number;
  voyage_days?: number;
  /** X2.5: the "why" — every assumed input behind be_freight_usd_mt. */
  tce_basis?: string[];
  /** X19.2: set when draft binds below the stem — "part-fit at N mt" is a
   *  verdict, not a rejection; the binding constraint rides intake_constraint */
  part_fit_mt?: number;
  intake_constraint?: string;
  /** golden-QA loop 7: she is past the window only on a SYNTHESIZED basis
   *  (X49.3 — a stated cancelling would have dropped her at the laycan
   *  stage). She survives, flagged; the lane demotes her below every
   *  in-window candidate, and the would-be drop rides `dropped` soft:true. */
  outside_synthesized_window?: boolean;
  flags: string[];
}

export interface DroppedCandidate {
  candidate: TonnageCandidate;
  stage: "spec" | "laycan" | "intake";
  reason: string;
  /** golden-QA loop 7: what WOULD have dropped on a stated cancelling but
   *  survived on a synthesized one — the audit trail keeps the truth (the
   *  candidate is ALSO in survivors, flagged and demoted). Absent = hard. */
  soft?: boolean;
}

export interface FunnelResult {
  survivors: ScoredCandidate[];
  dropped: DroppedCandidate[];
  stages: {
    spec: { in: number; out: number };
    laycan: { in: number; out: number };
    intake?: { in: number; out: number };
  };
  /** X2.8: seat-aware one-liner (§2.6b acting_for). */
  verdict?: string;
}

export interface MatchOptions {
  /** Service speed for laycan math, kn. Default 12. */
  service_speed_kn?: number;
  /** Cleaning/buffer days added to the ballast leg. Default 1. */
  buffer_days?: number;
  /** Reference "now" for age and decay (tests pin it; production passes Date). */
  now?: Date;
  /** §2.6b seat for the verdict line (X2.8). */
  acting_for?: "charterer" | "owner" | "broker";
  /** X19.1: register draft lookup per port code (DB ports.max_draft_m at the
   *  capability layer; absent in tests — river caps and the requirement cap
   *  still bind without it) */
  portDraft?: (code: string) => number | null;
  /** Vendor-prefetched ballast distances, consulted ONLY when the grid fails
   *  (grid-first doctrine). The caller prefetches through its pool BEFORE the
   *  funnel runs — never a vendor call inside this per-candidate loop; that
   *  is the 175 s dest-capture mistake with a slower vendor. Keyed by the
   *  candidate, because an off-raster LOAD port (Rosario, 132 nm from water
   *  the 0.25° grid believes in) fails every candidate's ballast leg at once. */
  vendorBallastNm?: (c: TonnageCandidate) => { nm: number; basis: string } | null;
  /** golden-QA loop 7: the window's PROVENANCE — the X49.3 ladder's
   *  cancellingSource threaded in by the caller, never recomputed here.
   *  "stated" (or absent, the pre-loop-7 callers' default) → a past-window
   *  ETA hard-drops at the laycan stage exactly as it always has.
   *  "synthesized" (a SPOT/prompt doctrine window — "try vessels dates") →
   *  the window BENDS: she survives flagged and demoted, and the would-be
   *  drop is recorded with soft: true. The rule's home is the sea-gate
   *  module's cancellingGateFor — the same law the X49.1 gate reads. */
  laycan_source?: "stated" | "synthesized" | null;
}

const DAYS = 86400_000;

export class MatchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatchInputError";
  }
}

function specDrop(c: TonnageCandidate, req: CargoRequirement, now: Date): string | null {
  // X13.5: a barge pusher is NOT a ship — convoy composition is unmodelled,
  // so the class is analysis-only (visible via AIS and lookups) and the
  // funnel says so rather than matching a pusher like a self-propelled vessel.
  // Class strings arrive in every convention ("Barge Pusher", "barge-pusher")
  // — normalize before comparing (round-1 MEDIUM).
  if (c.vessel_class?.toLowerCase().replace(/[\s-]+/g, "_") === "barge_pusher") return "barge convoy — analysis-only in v1 (convoy composition unmodelled, X13.5)";
  // X2.1: an unknown dwt is UNVERIFIED, not zero — it is flagged downstream,
  // never spec-dropped as "dwt 0 below minimum".
  if (req.min_dwt != null && c.dwt != null && c.dwt < req.min_dwt) return `dwt ${c.dwt} below minimum ${req.min_dwt}`;
  if (req.max_dwt != null && c.dwt != null && c.dwt > req.max_dwt) return `dwt ${c.dwt} above maximum ${req.max_dwt}`;
  // X42.19(b): the ASSUMED dwt is checked against the same band. Pricing an
  // unverified hull at class-typical and letting it RANK first when that
  // assumption violates the order is how 56,732-dwt supramaxes topped a 45k
  // order's list. Excluded with the reason named — never ranked on a
  // violating assumption; a stated/registry dwt (X42.11 hints wired into the
  // pool) is how the hull earns its way back in.
  if (c.dwt == null && (req.min_dwt != null || req.max_dwt != null)) {
    const assumed = classTypicalDwt(c.vessel_class ?? null);
    if (req.min_dwt != null && assumed < req.min_dwt) {
      return `dwt unverified; class-typical ${assumed.toLocaleString()} sits below the order's band (min ${req.min_dwt.toLocaleString()}) — excluded, not ranked on an assumption (X42.19b)`;
    }
    if (req.max_dwt != null && assumed > req.max_dwt) {
      return `dwt unverified; class-typical ${assumed.toLocaleString()} sits above the order's band (max ${req.max_dwt.toLocaleString()}) — excluded, not ranked on an assumption (X42.19b)`;
    }
  }
  // X19.2: draft is NOT a spec rejection — it binds INTAKE, and "part-fit at
  // N mt" is a verdict, not a refusal. The intake stage prices it.
  if (req.max_age_y != null && c.built_year != null && now.getUTCFullYear() - c.built_year > req.max_age_y)
    return `built ${c.built_year} exceeds max age ${req.max_age_y} y`;
  if (req.needs_geared && c.geared === false) return "not geared";
  if (req.needs_grain && c.grain_fitted === false) return "not grain-fitted";
  return null;
}

export function runMatchingFunnel(
  req: CargoRequirement,
  candidates: TonnageCandidate[],
  opts: MatchOptions = {},
): FunnelResult {
  const now = opts.now ?? new Date();
  const speed = opts.service_speed_kn ?? 12;
  const bufferDays = opts.buffer_days ?? 1;
  // golden-QA loop 4: the per-run routing memo — hulls share open ports;
  // one routing per (position, member, draft) triple, never per hull
  const routeMemo = new Map<string, { nm?: number; err?: Error }>();
  // Input-level guards: an invalid requirement fails loudly at the door —
  // garbage dates/speed must never let every candidate pass as feasible.
  if (!(speed > 0)) throw new MatchInputError(`service_speed_kn must be > 0, got ${speed}`);
  // Date-only laycan_to is END-OF-DAY, not 00:00: an arrival ON the cancelling
  // date is inside the window (was: dropped with a self-contradictory reason —
  // "ETA 2026-09-06 past laycan 2026-09-06").
  const laycanTo = Date.parse(req.laycan_to) + (req.laycan_to.trim().length <= 10 ? DAYS : 0);
  if (!isFinite(Date.parse(req.laycan_to))) throw new MatchInputError(`laycan_to "${req.laycan_to}" is not a parseable date`);
  if (req.laycan_from && !isFinite(Date.parse(req.laycan_from))) {
    throw new MatchInputError(`laycan_from "${req.laycan_from}" is not a parseable date`);
  }
  const dropped: DroppedCandidate[] = [];

  // ---- stage 1: spec fit
  const specOut: TonnageCandidate[] = [];
  for (const c of candidates) {
    const reason = specDrop(c, req, now);
    if (reason) dropped.push({ candidate: c, stage: "spec", reason });
    else specOut.push(c);
  }

  // ---- stage 2: laycan feasibility (routing engine)
  const layOut: ScoredCandidate[] = [];
  const laycanFrom = req.laycan_from ? Date.parse(req.laycan_from) : null; // door-validated above
  for (const c of specOut) {
    const flags: string[] = [];
    if (c.dwt == null) flags.push("dwt unverified — kept, never spec-dropped (X2.1)");
    if (req.max_draft_m != null && c.draft_m == null) {
      flags.push("draft unverified — max_draft_m not enforceable (no draft data in the registry)");
    }
    if (c.open_date && c.open_date_source === "assumed") {
      flags.push("open date is last-heard, not an extracted open/ETA date (assumed, X2.2)");
    }
    let ballastNm: number | undefined;
    let ballastFromPort: string | undefined;
    let etaDate: string | undefined;
    let idleDays: number | undefined;
    // X42.33(n): a gazetteer-resolved open port rides as COORDS — the router's
    // coordinate-snap prices her even though the baked graph never heard the code
    // X44.4: coordinates ARE an open position. An idle ballast hull swinging at
    // an anchorage carries no open_port_code and never will — but her fix is
    // exact, and the router coordinate-snaps (X42.33n). Requiring a CODE here
    // is what left ASTROL 2, VOLGA and RIMONA with no ballast leg, hence no
    // free date, hence "no breakeven AND no free date" — the best candidates on
    // the Orlivka board, dropped for want of a name for where they were sitting.
    const positionRefs: (string | { lat: number; lon: number; code?: string })[] = c.open_port
      ? [c.open_coords ? { ...c.open_coords, code: c.open_port } : c.open_port]
      : c.open_coords
      ? [{ ...c.open_coords }]
      : // X55.10: gazetteer members ride their coordinates — a member the baked
        // graph never heard prices by coordinate-snap, never a routing failure
        (c.open_ports ?? []).map((code) => (c.open_member_coords?.[code] ? { ...c.open_member_coords[code], code } : code));
    if (positionRefs.length === 0) {
      flags.push("no open position — laycan unverifiable, kept");
      layOut.push({ ...c, score: 0, flags });
      continue;
    }
    if (c.open_position_kind === "range") {
      flags.push(`range position (${positionRefs.length} member ports) — nearest member assumed (X2.6)`);
    }
    // one bad open_date must not take the whole batch down (bounty-round finding)
    if (!c.open_date) flags.push("no open date heard — treated as open now (assumed)");
    const openFrom = c.open_date ? Date.parse(c.open_date) : now.getTime();
    if (!isFinite(openFrom)) {
      flags.push(`open_date "${c.open_date}" unparseable — laycan unverifiable, kept`);
      layOut.push({ ...c, score: 0, flags });
      continue;
    }
    try {
      // X2.6: a range position is priced from its NEAREST member port — best
      // case, flagged above; member ports that fail routing are skipped, and
      // only a total failure makes the position unverifiable.
      let best: { nm: number; port: string; loadMember?: string } | null = null;
      let routingFailures = 0;
      let draftCapError: string | null = null;
      // X19 meets X13.4: the river class cap (4.7 m) binds SEA-RIVER designs
      // only; an ocean hull reaches the river load port in BALLAST, and it is
      // her ballast draft (X14.2 ratio ≈0.65 of summer marks) against the
      // Sulina bar (7.2 m) that decides transit — never her summer draft
      // against the class cap (the pre-X19 hard drop).
      const loadRiver = riverSegment(req.load_port);
      const seaRiverClass = c.vessel_class != null && SEA_RIVER_CLASSES.has(c.vessel_class.toLowerCase());
      if (loadRiver && !seaRiverClass && c.draft_m != null) {
        const ballastDraft = c.draft_m * BALLAST_DRAFT_RATIO;
        if (ballastDraft > SULINA_BAR_DRAFT_M) {
          dropped.push({
            candidate: c,
            stage: "laycan",
            reason: `ballast draft ≈${ballastDraft.toFixed(1)} m exceeds the Sulina bar ${SULINA_BAR_DRAFT_M} m — cannot reach the river load port even empty (X19)`,
          });
          continue;
        }
      }
      if (loadRiver && !seaRiverClass && c.draft_m == null) {
        flags.push(`draft unverified — the Sulina bar transit check did NOT run (X19); a hull too deep for the bar would be kept wrongly`);
      }
      if (loadRiver && seaRiverClass && c.draft_m == null) {
        flags.push(`draft unverified — the ${loadRiver.draft_cap_m} m sea-river class cap is not enforceable on this candidate (X13.4)`);
      }
      // X42.33(i): a ranged load prices the NEAREST member per candidate —
      // the arithmetic picks the port, never the desk's hand
      const loadMembers = req.load_ports?.length ? req.load_ports : [req.load_port];
      // the load end snaps to coordinates too when the graph never heard its code
      const memberRef = (member: string): string | { lat: number; lon: number; code: string } =>
        req.load_member_coords?.[member]
          ? { ...req.load_member_coords[member], code: member } // X55.10: gazetteer member coords
          : member === req.load_port && req.load_coords
            ? { ...req.load_coords, code: member }
            : member;
      for (const ref of positionRefs) {
        // golden-QA loop R2.2: 2dp labels are unique per hull and the memo
        // never hit — the router snaps to a ~0.25° cell regardless, so the
        // memo key rounds to 1dp and anchorage clusters share one routing
        const refLabel = typeof ref === "string" ? ref : (ref.code ?? `${ref.lat.toFixed(1)},${ref.lon.toFixed(1)}`);
        const refKey = typeof ref === "string" ? ref : `${ref.lat.toFixed(1)},${ref.lon.toFixed(1)}`;
        for (const member of loadMembers) {
          // golden-QA loop 4: routeBetween is the phase's hot spot (681 s on
          // 1,637 rows) and hulls SHARE open ports — memoize per run; a
          // RoutingError caches too (the same pair fails the same way)
          const cacheKey = `${refKey}|${member}|${c.draft_m ?? "x"}`;
          try {
            // X13.4: a river load port enforces its class cap per CANDIDATE —
            // for sea-river designs; ocean hulls were bar-checked above and
            // must NOT trip the class-cap throw on the shared lane
            const enforceClassCap = c.draft_m != null && !(loadRiver && !seaRiverClass);
            let r: { distance_nm: number } | null = null;
            if (routeMemo.has(cacheKey)) {
              const hit = routeMemo.get(cacheKey)!;
              if (hit.err) throw hit.err;
              r = { distance_nm: hit.nm! };
            } else {
              try {
                const rr = routeBetween(ref, memberRef(member) as never, enforceClassCap ? { max_draft_m: c.draft_m } : undefined);
                routeMemo.set(cacheKey, { nm: rr.distance_nm });
                r = { distance_nm: rr.distance_nm };
              } catch (e) {
                routeMemo.set(cacheKey, { err: e as Error });
                throw e;
              }
            }
            if (r !== null && (!best || r.distance_nm < best.nm)) best = { nm: r.distance_nm, port: refLabel, loadMember: member };
          } catch (e) {
            if (e instanceof RoutingError && /river cap/i.test(e.message)) draftCapError = e.message;
            else if (e instanceof RoutingError) routingFailures++;
            else throw e;
          }
        }
      }
      if (best && c.open_coords) {
        flags.push(`open port ${c.open_port} routed by coordinate-snap (gazetteer {lat,lon} — the baked graph never heard the code; X42.33n)`);
      }
      if (best && req.load_ports?.length && best.loadMember && best.loadMember !== req.load_port) {
        flags.push(`ballast priced via ${best.loadMember} — her nearest member of the ${req.load_ports.length}-port load range (X42.33i)`);
      }
      if (draftCapError && !best) {
        dropped.push({ candidate: c, stage: "laycan", reason: draftCapError });
        continue;
      }
      if (!best && opts.vendorBallastNm) {
        const v = opts.vendorBallastNm(c);
        if (v != null) {
          best = { nm: v.nm, port: positionRefs.length ? (typeof positionRefs[0] === "string" ? positionRefs[0] : (positionRefs[0].code ?? "fix")) : "fix" };
          flags.push(`ballast leg VENDOR-routed: ${v.basis} — the baked grid cannot reach the load port (off-raster water); grid-first, vendor where the grid is blind`);
        }
      }
      if (!best) {
        flags.push(`position unverifiable in routing graph (all ${routingFailures} member(s) failed) — kept, needs manual check`);
        layOut.push({ ...c, score: 0, flags });
        continue;
      }
      ballastNm = best.nm;
      ballastFromPort = best.port;
      const days = ballastNm / (speed * 24) + bufferDays;
      const eta = openFrom + days * DAYS;
      etaDate = new Date(eta).toISOString().slice(0, 10);
      // deterministic score: confidence × recency of position × ballast shortness
      // (X2.5 replaces this as the PRIMARY rank with a TCE metric; this survives
      // as the tiebreaker). Computed BEFORE the window test so a synthesized-
      // window soft survivor (golden-QA loop 7) prices and ranks like any other.
      const ageDays = c.open_date ? Math.max(0, (now.getTime() - openFrom) / DAYS) : 30;
      const freshness = 1 / (1 + ageDays / 7);
      const proximity = 1 / (1 + ballastNm / 3000);
      const score = round3(c.confidence * freshness * proximity);
      if (eta > laycanTo) {
        const reason = `ETA ${etaDate} past laycan ${req.laycan_to} (${Math.round(ballastNm)} nm ballast at ${speed} kn + ${bufferDays} d buffer)`;
        if (cancellingGateFor(opts.laycan_source ?? null) === "soft") {
          // golden-QA loop 7 (2026-08-25, run bc4560f0): REK GRACE hard-dropped
          // here missing the INFERRED cancelling by ONE day — on a stated
          // cancelling that drop is right; on a synthesized one (X49.3, "try
          // vessels dates") the window bends to the tonnage. She SURVIVES,
          // flagged and demoted below in-window candidates on the lane's
          // board; the would-be drop is recorded soft:true — the audit trail
          // keeps the truth.
          dropped.push({ candidate: c, stage: "laycan", reason, soft: true });
          flags.push(`${reason} — outside the prompt window (synthesized basis — the desk decides): kept, demoted below in-window candidates (golden-QA loop 7)`);
          layOut.push({ ...c, score, eta_date: etaDate, ballast_nm: ballastNm, ballast_from_port: ballastFromPort, outside_synthesized_window: true, flags });
          continue;
        }
        dropped.push({ candidate: c, stage: "laycan", reason });
        continue;
      }
      // X2.3: BOTH laycan edges — arrival before laycan_from is not "best",
      // it is idle time. Priced at the class TC in the ranking, never dropped.
      if (laycanFrom != null && eta < laycanFrom) {
        idleDays = Math.round(((laycanFrom - eta) / DAYS) * 10) / 10;
        if (idleDays > 60) {
          // X2.3 priced early arrival as idle WITHOUT a sanity bound, so an
          // own-book row with a 2001 open date reached the board priced on
          // ~9,000 idle days at $18,517/mt. Sixty days early is not idle —
          // it is a stale record, and it quarantines with the date named.
          dropped.push({ candidate: c, stage: "laycan", reason: `open date ${c.open_date} puts her ${Math.round(idleDays)} d before laycan_from — that is a STALE RECORD, not idle time (X2.3 bound); refresh her open or strike the row` });
          continue;
        }
        flags.push(`arrives ${idleDays} d before laycan_from — idle priced, not dropped (X2.3)`);
      }
      layOut.push({ ...c, score, eta_date: etaDate, ballast_nm: ballastNm, ballast_from_port: ballastFromPort, idle_days: idleDays, flags });
    } catch (e) {
      if (e instanceof RoutingError) {
        flags.push(`position unverifiable in routing graph (${e.message.slice(0, 80)}) — kept, needs manual check`);
        layOut.push({ ...c, score: 0, flags });
        continue;
      }
      throw e;
    }
  }

  // ---- stage 3 (X2.4/X2.5/X19): intake binding + required-freight ranking.
  // Runs only when the stem has a discharge — without one a voyage estimate
  // is not a voyage, and survivors stay score-ranked with the reason on them.
  let intakeStage: { in: number; out: number } | undefined;
  if (req.disch_port) {
    intakeStage = { in: layOut.length, out: 0 };
    let ladenNm: number | null = null;
    try {
      ladenNm = req.laden_nm ?? routeBetween(
        req.load_coords ? { ...req.load_coords, code: req.load_port } as never : req.load_port,
        req.disch_coords ? { ...req.disch_coords, code: req.disch_port } as never : req.disch_port,
      ).distance_nm;
    } catch (e) {
      if (!(e instanceof RoutingError)) throw e;
      // lane unresolvable: survivors keep the old score as primary, loudly
      for (const s of layOut) s.flags.push(`laden leg ${req.load_port}→${req.disch_port} unresolvable — TCE unpriced (X2.5)`);
    }
    const stillIn: ScoredCandidate[] = [];
    for (const s of layOut) {
      if (ladenNm == null || s.ballast_nm == null || !s.ballast_from_port) {
        stillIn.push(s); // unverifiable-position candidates stay kept-and-flagged
        continue;
      }
      if (riverSegment(req.disch_port) && s.draft_m == null) {
        s.flags.push(`draft unverified — the river-gateway restriction is not enforceable on this candidate (X13.4/X19)`);
      }
      // X19.1: the most restrictive draft over the CHAIN (load port, discharge
      // port, river/canal legs, the requirement's own cap) — never the
      // vessel's design draft alone. X19.2: "part-fit at N mt" is a VERDICT,
      // not a rejection; X19.3: the TCE prices the LIFTABLE program, never dwt.
      const restriction = restrictiveDraft(
        [{ code: req.load_port, leg: "load" }, { code: req.disch_port, leg: "disch" }],
        { portDraft: opts.portDraft, vesselClass: s.vessel_class ?? null, requirementCap: req.max_draft_m ?? null },
      );
      const lift = liftableIntake(
        { dwt: s.dwt, draft_m: s.draft_m ?? null, vessel_class: s.vessel_class ?? null },
        restriction,
        req.stowage_factor ?? null,
      );
      if (lift.liftable_mt <= 0) {
        dropped.push({
          candidate: s,
          stage: "intake",
          reason: `cannot lift anything on this itinerary — ${lift.constraint} (X19: the only true refusal)`,
        });
        continue;
      }
      const pricedQty = Math.min(req.qty_mt, lift.liftable_mt);
      const assumed: string[] = [...lift.assumed];
      const st = buildMiniEstimateInput(s, { ...req, qty_mt: pricedQty, max_draft_m: restriction?.draft_m ?? req.max_draft_m }, s.ballast_from_port, { ballast: s.ballast_nm, laden: ladenNm }, assumed);
      // the priced intake rests on the SAME design draft as the verdict —
      // candidate's own when known, not the preset's (bounty: two different
      // draftDes values priced one candidate)
      if (s.draft_m != null) st.v.draftDes = s.draft_m;
      // brackish DWA only when the draft mark actually binds HER (see intake.ts)
      if (restriction?.river && restriction.draft_m < (s.draft_m ?? Infinity)) st.v.waterDensity = RIVER_WATER_DENSITY;
      const me = miniEstimate(st, assumed);
      if (pricedQty < req.qty_mt) {
        s.part_fit_mt = pricedQty;
        s.intake_constraint = lift.constraint;
        s.flags.push(
          `${lift.constraint} — part-fit is a VERDICT, not a rejection (X19.2). ` +
          `Options: part cargo (${pricedQty.toLocaleString()} mt)` +
          (restriction?.river
            ? `, or two-port loading — river max + topping off at a deep port (standard Danube practice; priced as one two-port itinerary by the estimate)`
            : "") +
          (lift.stale_note ? `. ${lift.stale_note}` : ""),
        );
      } else {
        if (restriction?.source === "port_register" && restriction.draft_m < (s.draft_m ?? Infinity)) {
          // a FULL fit priced on a static register draft — the freshness note
          // rides even when there is no part-fit line to carry it (X19.4)
          s.flags.push(`priced at ${restriction.label} — ${restriction.stale_note}`);
        }
        if (me.intake.max < req.qty_mt * 1.05) {
          s.flags.push(`marginal intake: max ${Math.round(me.intake.max)} mt vs stem ${req.qty_mt} (X2.4)`);
        }
      }
      s.be_freight_usd_mt = me.be_freight_usd_mt;
      s.voyage_days = me.voyage_days;
      s.tce_basis = [...me.assumed, ...(pricedQty < req.qty_mt ? [`priced on LIFTABLE ${pricedQty.toLocaleString()} mt, not the ${req.qty_mt.toLocaleString()} mt stem (X19.3)`] : [])];
      stillIn.push(s);
    }
    intakeStage.out = stillIn.length;
    // X2.5: required freight is the PRIMARY rank (lowest first); the old
    // confidence × freshness × proximity score survives as the tiebreaker.
    stillIn.sort((a, b) => (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity) || b.score - a.score);
    layOut.length = 0;
    layOut.push(...stillIn);
  } else {
    for (const s of layOut) s.flags.push("no discharge port on the requirement — TCE unpriced, score-ranked (X2.5)");
    layOut.sort((a, b) => b.score - a.score);
  }

  // X2.8: the seat-aware verdict line (§2.6b) — one number, two seats.
  let verdict: string | undefined;
  const best = layOut.find((s) => s.be_freight_usd_mt != null);
  if (best) {
    const owner = `owner floor $${best.be_freight_usd_mt}/mt (${best.name}) — below this the voyage earns less than the class's next-best employment`;
    const charterer = `charterer reference $${best.be_freight_usd_mt}/mt (${best.name}) — the cheapest full breakeven on the board, owner's floor not your max`;
    const seat = opts.acting_for ?? "broker";
    verdict =
      seat === "owner" ? `${owner}. Priced at class TC; particulars assumed.` :
      seat === "charterer" ? `${charterer}. Priced at class TC; particulars assumed.` :
      `${charterer}; ${owner}. Priced at class TC; particulars assumed.`;
  }

  return {
    survivors: layOut,
    dropped,
    stages: {
      spec: { in: candidates.length, out: specOut.length },
      laycan: { in: specOut.length, out: intakeStage ? intakeStage.in : layOut.length },
      ...(intakeStage ? { intake: intakeStage } : {}),
    },
    verdict,
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
