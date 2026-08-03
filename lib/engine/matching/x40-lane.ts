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
import {
  deadweightBand, trimClass, dayRates, laycanWell, motivationDiscounts,
  fixabilityScore, intakeFor, PENDING_OPS,
  type DeadweightBand, type DayRates, type Readiness, type TrimClass,
  type WellVerdict, type FixabilityScore, type MotivationDiscount, type OptionDirection,
} from "./x40";
import { x40Config, GRAB_HINT_COMMODITIES, type X40Config } from "./x40-config";

const DAYS = 86_400_000;

/* ─────────────────────────── inputs ─────────────────────────── */

export interface LaneOrder {
  qty_mt: number;
  tolerance?: number | null;
  option_direction?: OptionDirection;
  stowage_factor?: number | null;
  commodity?: string | null;
  load_port: string;
  disch_port?: string;
  laycan_from: string;
  laycan_to: string;
  needs_geared?: boolean;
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
    destination_text?: string | null;
    /** vendor-resolved destination UN/LOCODE when present (vessel_pro) */
    dest_port_code?: string | null;
    /** vendor ETA at the destination, ISO */
    eta_utc?: string | null;
    /** inside the load port's anchorage area (the lane's env decides) */
    at_load_area?: boolean;
    /** her heard open port, for ballast ships (text-resolved upstream) */
    open_port_code?: string | null;
  } | null;
  /** heard open date for ballast ships; null = open now (assumed, flagged) */
  open_date?: string | null;
  open_date_source?: "sourced" | "assumed";
  /** her heard open port(s), when the row is not AIS-backed (the desk's own
   *  tonnage). A RANGE rides whole — the funnel prices the nearest member
   *  (X2.6); truncating to the first member fabricates ballast (bounty). */
  open_port_code?: string | null;
  open_ports?: string[];
  open_position_kind?: "port" | "range";
  /** true when the row comes from the desk's own heard evidence (own pool) —
   *  a vendor-swept row with no fix is NOT "heard" and gets no readiness
   *  benefit (bounty: a market sweep with no data was claimed "open") */
  heard?: boolean;
  /** observed stopped days in ballast trim at/near the load area (X40.10) */
  days_stopped_ballast?: number | null;
  confidence: number;
}

/** Everything the lane needs from the world — injected, quotable. */
export interface LaneEnv {
  now: Date;
  routeNm: (from: string | { lat: number; lon: number }, to: string) => number;
  /** discharge-port resolution: free text → UN/LOCODE (matchPortCode, the
   *  vendor's /port endpoint upstream, never a fuzzy guess) */
  resolvePort: (text: string) => string | null;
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
  free_at: string | null;       // ready at the load port (ISO date)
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
  flags: string[];
}

export interface LaneResult {
  band: DeadweightBand;
  regime: "prompt" | "forward" | "shoulder";
  candidates: LaneCandidate[];
  /** LOUD, never a silent drop (X40.4): unresolved discharge ports and
   *  laden ships with no timing basis land here */
  unresolved: { name: string; reason: string }[];
  /** the funnel's own dropped contract, preserved */
  dropped: { name: string; stage: string; reason: string }[];
  headlines: string[];
  day_rates: DayRates;
  risk: { level: number | null; note: string };
  gear: { required: boolean | null; note: string };
  resweep_dates: string[];
  config: X40Config;
  stages: { spec: { in: number; out: number }; laycan: { in: number; out: number }; intake?: { in: number; out: number } };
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

  // 1. the band (X40.1) — the laden leg sets the constants regime
  let ladenNm: number | null = null;
  if (order.disch_port) {
    try {
      ladenNm = env.routeNm(order.load_port, order.disch_port);
    } catch {
      ladenNm = null; // the constants note says "voyage unknown — ocean assumed"
    }
  }
  const band = deadweightBand(
    {
      qty_mt: order.qty_mt,
      tolerance: order.tolerance,
      option_direction: order.option_direction,
      stowage_factor: order.stowage_factor,
      laden_nm: ladenNm,
    },
    cfg,
  );

  // 2. enrich each fleet row into a funnel candidate (X40.3/X40.4) —
  //    trim from absolute draught; laden ships timed THROUGH discharge
  const unresolved: { name: string; reason: string }[] = [];
  const enriched: { row: LaneFleetRow; cand: TonnageCandidate; trim: TrimClass; readiness: Readiness; laneFlags: string[] }[] = [];
  for (const row of fleet) {
    const pos = row.position ?? null;
    const trim = trimClass(pos?.draught_m ?? null, row.dwt);
    const flags: string[] = [];
    let readiness: Readiness = "open";
    let openPort: string | null = null;
    let openDate: string | null = row.open_date ?? null;

    if (pos == null && !row.heard) {
      // a swept MARKET ship with no fix and nothing heard: no data at all —
      // readiness is UNKNOWN with the maximum pending ops, never the benefit
      // of the doubt (bounty: she was claimed "open"/0 ops — inverted vs the
      // unknown-trim case, which gets unknown/3)
      readiness = "unknown";
      openPort = row.open_port_code ?? null;
      flags.push("no AIS fix and nothing heard — readiness unknown (never the benefit of the doubt, X40.6)");
    } else if (pos == null) {
      // the desk's own heard tonnage: no AIS fix, so readiness rests on the
      // heard open position (counterparty_said — first-class evidence, X29.2),
      // not on observed trim
      readiness = "open";
      openPort = row.open_port_code ?? null;
      flags.push("no AIS fix — readiness rests on the heard open position, not on observed trim (X40.3 not applicable)");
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
        const dest = pos?.dest_port_code ?? (destText ? env.resolvePort(destText) : null);
        if (!dest) {
          // a LOUD unresolved, never a silent drop — the Kamsar run lost 320
          // laden ships to a sparse gazetteer, more than the whole final list
          unresolved.push({
            name: row.name,
            reason: `unresolved_discharge_port: destination "${destText ?? "unknown"}" does not resolve to a port — the ship is kept OUT of the ranking loudly, never dropped silently`,
          });
          continue;
        }
        let etaDischMs: number | null = pos?.eta_utc ? Date.parse(pos.eta_utc) : null;
        let timingNote: string | null = null;
        if (etaDischMs == null || !Number.isFinite(etaDischMs)) {
          if (pos?.lat != null && pos?.lon != null) {
            try {
              const nmToDisch = env.routeNm({ lat: pos.lat, lon: pos.lon }, dest);
              etaDischMs = now.getTime() + (nmToDisch / (speed * 24)) * DAYS;
              flags.push("no vendor ETA — timed from the position fix at service speed (assumed)");
            } catch {
              etaDischMs = null;
              timingNote = "the fix is unroutable to the discharge port (>45 nm from the graph, or outside a baked basin)";
            }
          } else {
            timingNote = "no position fix on record";
          }
        }
        if (etaDischMs == null) {
          unresolved.push({
            name: row.name,
            reason: `laden for ${dest} but no vendor ETA and ${timingNote ?? "no position fix"} — timing unverifiable, loud`,
          });
          continue;
        }
        readiness = dest === order.load_port ? "inbound_laden" : "discharge_elsewhere_then_ballast";
        openPort = dest;
        openDate = new Date(etaDischMs + cfg.discharge_allowance_d * DAYS).toISOString();
        flags.push(`laden — timed through discharge at ${dest} (ETA + ${cfg.discharge_allowance_d} d allowance; X40.4)`);
      }
    } else {
      if (trim === "unknown") flags.push("trim unverified (draught or size band absent) — readiness claimed as unknown, never guessed (X40.3)");
      readiness = trim === "unknown" ? "unknown" : "open";
      openPort = pos?.at_load_area ? order.load_port : (pos?.open_port_code ?? row.open_port_code ?? null);
    }

    const laneIdx = enriched.length;
    enriched.push({
      row,
      trim,
      readiness,
      laneFlags: flags,
      cand: {
        imo: row.imo,
        name: row.name,
        dwt: row.dwt,
        vessel_class: row.vessel_class,
        built_year: row.built_year ?? undefined,
        draft_m: row.draft_m ?? undefined,
        open_port: openPort ?? undefined,
        // a heard RANGE rides whole — the funnel prices the nearest member
        // and flags the assumption (X2.6); first-member truncation is dead
        ...(openPort == null && row.open_ports?.length ? { open_ports: row.open_ports } : {}),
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

  // 3. the funnel — derived band, enriched positions (the X2 contract intact:
  //    spec → laycan → breakeven, every drop with stage + reason)
  const funnel = runMatchingFunnel(
    {
      qty_mt: order.qty_mt,
      load_port: order.load_port,
      disch_port: order.disch_port,
      laycan_from: order.laycan_from,
      laycan_to: order.laycan_to,
      stowage_factor: order.stowage_factor ?? undefined,
      min_dwt: band.min_dwt,
      max_dwt: band.max_dwt,
      needs_geared: order.needs_geared,
    },
    enriched.map((e) => e.cand),
    { now, service_speed_kn: speed },
  );
  const byIdx = new Map(enriched.map((e) => [(e.cand as unknown as { lane_idx: number }).lane_idx, e]));

  // 4. per survivor: the well (X40.6) and the fixability (X40.10)
  const laycanFromMs = Date.parse(order.laycan_from);
  const laycanToMs = Date.parse(order.laycan_to) + (order.laycan_to.trim().length <= 10 ? DAYS : 0);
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
    const explicitForOrders = /^for orders\b/i.test((destText ?? "").trim());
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
      free_at: s.eta_date ?? null,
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
      flags: [...(e?.laneFlags ?? []), ...fixFlags, ...s.flags],
    });
  }

  // 5. the ranking (X40.5a: rank first, derive groups only for a human
  //    summary — never group before ranking)
  const costOrdered = [...candidates].sort(
    (a, b) => (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity),
  );
  costOrdered.forEach((c, i) => { c.cost_rank = i + 1; });

  const hasIdea = order.freight_idea_usd_mt != null;
  if (hasIdea) {
    candidates.sort((a, b) => {
      const fa = a.fixability?.fixability_usd_day ?? -Infinity;
      const fb = b.fixability?.fixability_usd_day ?? -Infinity;
      // the well's floor rules ride the comparator: prompt → OPEN outranks
      // equal-cost pending-op; forward → will_not_wait below in-window ships
      if (Math.abs(fa - fb) <= cfg.equal_cost_band_usd_day) {
        if (regime === "prompt" && (a.well?.prompt_open_advantage || b.well?.prompt_open_advantage)) {
          return a.well?.prompt_open_advantage ? -1 : 1;
        }
        if (regime === "forward" && (a.well?.will_not_wait || b.well?.will_not_wait)) {
          return a.well?.will_not_wait ? 1 : -1;
        }
      }
      return fb - fa || (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity);
    });
  } else {
    candidates.sort((a, b) => (a.cost_rank ?? 1e9) - (b.cost_rank ?? 1e9));
  }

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

  const headlines: string[] = [];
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

  return {
    band,
    regime,
    candidates,
    unresolved,
    dropped: funnel.dropped.map((d) => ({ name: d.candidate.name, stage: d.stage, reason: d.reason })),
    headlines,
    day_rates: dayRatesForRun,
    risk,
    gear,
    resweep_dates:
      regime === "forward"
        ? cfg.resweep_offsets_d.map((d) => new Date(laycanFromMs - d * DAYS).toISOString().slice(0, 10))
        : [],
    config: cfg,
    stages: funnel.stages,
    verdict: funnel.verdict,
  };
}
