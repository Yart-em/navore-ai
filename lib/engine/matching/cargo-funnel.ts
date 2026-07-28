/**
 * The inverse funnel (Market-Execution-SOW X3.2): owner → best cargo at the
 * best price. The mirror of the F4 vessel funnel, one vessel × many stems:
 *   stage 1 spec        — does the stem fit the ship (intake via the REAL
 *                         voyage-v2 engine; stated constraints only, never guessed);
 *   stage 2 feasibility — ballast from the vessel's open position vs BOTH
 *                         laycan edges; early arrival priced as idle;
 *   stage 3 TCE ranking — full voyage estimate per stem at the stem's
 *                         indicated rate (sourced) else the lane's pooled
 *                         cell level (sourced); rank by TCE to the owner.
 *
 * Every dropped stem drops loudly with stage + reason — the same "nothing is
 * ever silently dropped" invariant as the vessel side.
 */

import { routeBetween, riverSegment, RoutingError } from "@/lib/engine/routing";
import { intake, runMode, price } from "@/lib/engine/voyage-v2/engine";
import type { EstimateInput } from "@/lib/engine/voyage-v2/types";
import { ecsa, suez, baltic } from "@/lib/engine/voyage-v2/fixtures";
import { MatchInputError } from "./funnel";

const DAYS = 86_400_000;

/** Laycan dates are UTC semantics. Date-only parses as UTC per spec; an
 *  offset-less DATETIME would parse HOST-LOCAL — the same string surviving or
 *  dropping depending on the server TZ (round-1 MEDIUM). Naive datetimes are
 *  read as UTC; explicit offsets are honored. */
export function parseLaycanMs(s: string): number {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return Date.parse(t);          // UTC per spec
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(t)) return Date.parse(t);      // explicit offset
  return Date.parse(t.replace(/\s/, "T") + "Z");                      // naive → UTC
}

/** Rate units are honored, never assumed (the route's pool rule, mirrored for
 *  explicit stems, which bypass route normalization): an indicated rate is
 *  freight money only as USD $/mt, or a USD lumpsum converted against the
 *  stem's quantity. A day-rate or a EUR figure is NOT $/mt — pricing it as
 *  one is wrong by orders of magnitude (round-1 HIGH). A non-positive value
 *  is "none heard" and must not block the cell fallback (round-1 HIGH).
 *  Exported: the cargoes route uses it as the cell-enrichment gate, so the
 *  two never disagree on what counts as a price. */
export function indicatedUsdPerMt(stem: CargoStem): { value: number; note?: string | null } | null {
  const ir = stem.indicated_rate;
  if (!ir || !(ir.value > 0)) return null;
  const ccy = ir.currency ?? "USD";
  if (ir.unit === "usd_per_mt" && ccy === "USD") return { value: ir.value, note: ir.note ?? null };
  if (ir.unit === "lumpsum" && ccy === "USD" && stem.qty_mt > 0) {
    return { value: Math.round((ir.value / stem.qty_mt) * 100) / 100, note: "converted from lumpsum" };
  }
  return null;
}

export interface VesselSpec {
  imo?: number;
  name: string;
  dwt: number | null;
  vessel_class?: string | null;
  built_year?: number;
  draft_m?: number;
  geared?: boolean;
  open_port?: string;
  open_ports?: string[];
  open_position_kind?: "port" | "range";
  open_date?: string;
  open_date_source?: "sourced" | "assumed";
}

export interface CargoStem {
  stem_key?: string;
  commodity: string | null;
  qty_mt: number;
  load_port: string;
  disch_port: string;
  laycan_from: string;
  laycan_to: string;
  stowage_factor?: number;
  needs_geared?: boolean;
  max_age_y?: number;
  indicated_rate?: { value: number; unit: string | null; currency: string | null; note?: string | null } | null;
  /** The lane's pooled cell level for THIS stem's route (route-resolved, X3.3);
   *  used only when no indicated rate was heard. */
  cell_rate?: { value: number; note?: string } | null;
  account_class?: string | null;
  confidence: number;
  pool_source?: "own" | "market" | "explicit";
}

export interface RankedStem extends CargoStem {
  tce_usd_day?: number;
  be_freight_usd_mt?: number;
  rate_basis: "indicated" | "cell" | "none";
  idle_days?: number;
  eta_date?: string;
  ballast_nm?: number;
  flags: string[];
  /** X3.2: the "why #1" decomposition — ballast, idle, intake, rate basis. */
  decomposition: string[];
}

export interface DroppedStem {
  stem: CargoStem;
  stage: "spec" | "laycan" | "rate";
  reason: string;
}

export interface CargoFunnelResult {
  survivors: RankedStem[];
  dropped: DroppedStem[];
  stages: {
    spec: { in: number; out: number };
    laycan: { in: number; out: number };
    rate: { in: number; out: number };
  };
}

export interface CargoFunnelOptions {
  now?: Date;
  service_speed_kn?: number;
  buffer_days?: number;
  /** The lane's pooled cell level ($/mt) when no stem carries an indicated rate. */
  cellRate?: number | null;
  cellRateNote?: string;
}

export const CLASS_PRESET: Record<string, () => EstimateInput> = {
  supramax: ecsa,
  ultramax: suez,
  panamax: suez,
  kamsarmax: suez,
  handysize: baltic,
};

function vesselInput(v: VesselSpec, stem: CargoStem, assumed: string[]): EstimateInput {
  const cls = (v.vessel_class ?? "supramax").toLowerCase();
  const preset = (CLASS_PRESET[cls] ?? ecsa)();
  if (!CLASS_PRESET[cls]) assumed.push(`no desk-case preset for class "${cls}" — supramax particulars (assumed)`);
  if (CLASS_PRESET[cls] === suez && cls !== "ultramax") {
    assumed.push(`class "${cls}" priced on ultramax particulars (assumed)`);
  }
  if (v.dwt == null) assumed.push(`dwt unverified — class-typical ${preset.v.dwt} (assumed)`);
  if (stem.stowage_factor == null) assumed.push("stowage volume unchecked — no SF on the stem");
  assumed.push("port DAs $50k flat, no war AP, handling 10k mt/d, one-off deal items zeroed (assumed)");
  return {
    ...preset,
    meta: { ...preset.meta, name: `cargo funnel · ${v.name}`, dely: "dop" },
    v: {
      ...preset.v,
      dwt: v.dwt ?? preset.v.dwt,
      draftAllow: v.draft_m ?? preset.v.draftDes,
      sf: stem.stowage_factor ?? 0,
    },
    t: { ...preset.t, bonus: 0 }, // one-off deal items are not a class breakeven (bug-bounty)
  };
}

function specDropStem(v: VesselSpec, stem: CargoStem, st: EstimateInput, now: Date): string | null {
  const ik = intake(st);
  if (stem.qty_mt > ik.max) {
    return `stem ${stem.qty_mt} mt exceeds intake ${Math.round(ik.max)} mt — ${ik.binding}`;
  }
  if (stem.needs_geared && v.geared === false) return "not geared";
  if (stem.max_age_y != null && v.built_year != null && now.getUTCFullYear() - v.built_year > stem.max_age_y) {
    return `built ${v.built_year} exceeds charterer max age ${stem.max_age_y} y`;
  }
  return null;
}

export function runCargoFunnel(
  vessel: VesselSpec,
  stems: CargoStem[],
  opts: CargoFunnelOptions = {},
): CargoFunnelResult {
  const now = opts.now ?? new Date();
  const speed = opts.service_speed_kn ?? 12;
  const bufferDays = opts.buffer_days ?? 1;
  if (!(speed > 0)) throw new MatchInputError(`service_speed_kn must be > 0, got ${speed}`);

  const dropped: DroppedStem[] = [];
  const positionCodes = vessel.open_port ? [vessel.open_port] : (vessel.open_ports ?? []);

  // ---- stage 1: spec (does the stem fit the ship)
  const specOut: { stem: CargoStem; st: EstimateInput; assumed: string[] }[] = [];
  for (const stem of stems) {
    const toMs = parseLaycanMs(stem.laycan_to);
    const fromMs = stem.laycan_from ? parseLaycanMs(stem.laycan_from) : NaN;
    if (!isFinite(toMs)) throw new MatchInputError(`stem laycan_to "${stem.laycan_to}" is not a parseable date`);
    if (stem.laycan_from && !isFinite(fromMs)) throw new MatchInputError(`stem laycan_from "${stem.laycan_from}" is not a parseable date`);
    // the from≤to relation is the same integrity class as parseability
    // (cf-adv-04): an inverted window is unsatisfiable by construction and
    // either prices phantom idle or kills a liftable stem (round-1 HIGH).
    // toEnd includes the date-only end-of-day bump; from ≥ toEnd is empty.
    if (isFinite(fromMs) && fromMs >= toMs + (stem.laycan_to.trim().length <= 10 ? DAYS : 0)) {
      throw new MatchInputError(`stem laycan_from "${stem.laycan_from}" is after laycan_to "${stem.laycan_to}" — inverted window`);
    }
    const assumed: string[] = [];
    const st = vesselInput(vessel, stem, assumed);
    const reason = specDropStem(vessel, stem, st, now);
    if (reason) dropped.push({ stem, stage: "spec", reason });
    else specOut.push({ stem, st, assumed });
  }

  // ---- stage 2: feasibility (ballast vs BOTH laycan edges, idle priced)
  const layOut: { stem: CargoStem; st: EstimateInput; assumed: string[]; ballastNm: number; ballastFrom: string; etaDate: string; idleDays: number; flags: string[] }[] = [];
  const openFrom = vessel.open_date ? parseLaycanMs(vessel.open_date) : now.getTime();
  for (const { stem, st, assumed } of specOut) {
    const flags: string[] = [...assumed];
    if (positionCodes.length === 0) {
      flags.push("vessel has no open position — feasibility unverifiable, stem kept");
      layOut.push({ stem, st, assumed, ballastNm: 0, ballastFrom: "", etaDate: "", idleDays: 0, flags });
      continue;
    }
    // one bad open_date must not take the whole batch down (same guard the
    // vessel side carries — a broker-written "ppt" is not a date)
    if (!isFinite(openFrom)) {
      flags.push(`open_date "${vessel.open_date}" unparseable — feasibility unverifiable, stem kept`);
      layOut.push({ stem, st, assumed, ballastNm: 0, ballastFrom: "", etaDate: "", idleDays: 0, flags });
      continue;
    }
    let best: { nm: number; port: string } | null = null;
    let failures = 0;
    for (const code of positionCodes) {
      try {
        const r = routeBetween(code, stem.load_port);
        if (!best || r.distance_nm < best.nm) best = { nm: r.distance_nm, port: code };
      } catch (e) {
        if (e instanceof RoutingError) failures++;
        else throw e;
      }
    }
    if (!best) {
      flags.push(`ballast unroutable from ${failures} position(s) — feasibility unverifiable, stem kept`);
      layOut.push({ stem, st, assumed, ballastNm: 0, ballastFrom: "", etaDate: "", idleDays: 0, flags });
      continue;
    }
    const days = best.nm / (speed * 24) + bufferDays;
    const eta = openFrom + days * DAYS;
    const etaDate = new Date(eta).toISOString().slice(0, 10);
    // Date-only laycan_to is END-OF-DAY: an arrival ON the cancelling date is
    // inside the window (was: dropped with a self-contradictory reason).
    // Both edges parse through parseLaycanMs — UTC semantics on every host.
    const toParsed = parseLaycanMs(stem.laycan_to);
    const laycanTo = toParsed + (stem.laycan_to.trim().length <= 10 ? DAYS : 0);
    if (isFinite(toParsed) && eta > laycanTo) {
      dropped.push({
        stem,
        stage: "laycan",
        reason: `ETA ${etaDate} past laycan ${stem.laycan_to} (${Math.round(best.nm)} nm ballast from ${best.port} at ${speed} kn + ${bufferDays} d buffer)`,
      });
      continue;
    }
    let idleDays = 0;
    const laycanFrom = stem.laycan_from ? parseLaycanMs(stem.laycan_from) : NaN;
    if (isFinite(laycanFrom) && eta < laycanFrom) {
      idleDays = Math.round(((laycanFrom - eta) / DAYS) * 10) / 10;
      // sub-0.05 d rounds to 0: no idle priced, so no idle flag either —
      // the flags and the decomposition must never contradict (round-1 LOW)
      if (idleDays > 0) flags.push(`arrives ${idleDays} d before laycan_from — idle priced, not dropped`);
    }
    layOut.push({ stem, st, assumed, ballastNm: best.nm, ballastFrom: best.port, etaDate, idleDays, flags });
  }

  // ---- stage 3: TCE ranking (the mirror's whole point: earnings, not headline rate)
  const survivors: RankedStem[] = [];
  for (const { stem, st, ballastNm, ballastFrom, etaDate, idleDays, flags } of layOut) {
    // a non-positive indicated rate is "none heard", never a price — it must
    // not block the cell fallback; a foreign unit is never mis-scaled into $/mt
    const indicated = indicatedUsdPerMt(stem);
    const foreignRate = stem.indicated_rate != null && stem.indicated_rate.value > 0 && indicated == null;
    const rawRate = indicated?.value ?? stem.cell_rate?.value ?? opts.cellRate ?? null;
    const rateValue = rawRate != null && rawRate > 0 ? rawRate : null;
    const rateBasis: RankedStem["rate_basis"] = rateValue == null ? "none" : indicated != null ? "indicated" : "cell";
    const rateFlags = foreignRate
      ? [`indicated rate ${stem.indicated_rate!.value} ${stem.indicated_rate!.unit ?? "?"}${stem.indicated_rate!.currency ? ` ${stem.indicated_rate!.currency}` : ""} is not USD $/mt — unpriced, never mis-scaled (§2.6a)`]
      : [];
    if (rateValue == null) {
      survivors.push({
        ...stem, rate_basis: "none", flags: [...flags, ...rateFlags, "no rate basis — TCE uncomputable, ranked last"],
        decomposition: [`ballast ${Math.round(ballastNm)} nm${ballastFrom ? ` from ${ballastFrom}` : ""}`, `idle ${idleDays} d`, "rate: none heard, no cell level"],
        eta_date: etaDate || undefined, ballast_nm: ballastNm || undefined, idle_days: idleDays || undefined,
      });
      continue;
    }

    const dischRiver = riverSegment(stem.disch_port);
    if (dischRiver && vessel.draft_m == null) {
      flags.push(`draft unverified — the ${dischRiver.name} river cap (${dischRiver.draft_cap_m} m) is not enforceable on this vessel (X13.4)`);
    }
    const ladenNm = (() => {
      try {
        // X13.4: a river discharge enforces its draft cap against the VESSEL's
        // draft — a vessel that never transits drops with the reason, not an
        // "unresolvable" flag (round-1 HIGH)
        return routeBetween(stem.load_port, stem.disch_port, vessel.draft_m != null ? { max_draft_m: vessel.draft_m } : undefined).distance_nm;
      } catch (e) {
        if (e instanceof RoutingError && /river cap/i.test(e.message)) {
          dropped.push({ stem, stage: "spec", reason: e.message });
          return undefined;
        }
        if (e instanceof RoutingError) return null;
        throw e;
      }
    })();
    if (ladenNm === undefined) continue; // river-cap drop already recorded
    if (ladenNm == null) {
      survivors.push({
        ...stem, rate_basis: rateBasis, flags: [...flags, `laden leg ${stem.load_port}→${stem.disch_port} unresolvable — TCE uncomputable, ranked last`],
        decomposition: [`ballast ${Math.round(ballastNm)} nm`, `idle ${idleDays} d`, "laden: unresolvable"],
        eta_date: etaDate || undefined, ballast_nm: ballastNm || undefined, idle_days: idleDays || undefined,
      });
      continue;
    }

    const estSt: EstimateInput = {
      ...st,
      rows: [
        { port: ballastFrom || "open", unlocode: ballastFrom || undefined, purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
        { port: stem.load_port, unlocode: stem.load_port, purpose: "load", eu: false, ecaPort: false, nm: ballastNm, eca: 0, wf: 0, qty: stem.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: idleDays, da: 50000 },
        { port: stem.disch_port, unlocode: stem.disch_port, purpose: "disch", eu: false, ecaPort: false, nm: ladenNm, eca: 0, wf: 0, qty: stem.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
      ],
      c: { ...st.c, qty: stem.qty_mt, basis: "per_mt", freight: rateValue, lumpsum: 0 },
      t: { ...st.t, hire: st.t.altTce, bonus: 0 },
      x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
    };
    const R = runMode(estSt, { balKn: estSt.m.balKnF, balFo: estSt.m.balFoF, ladKn: estSt.m.ladKnF, ladFo: estSt.m.ladFoF });
    const o = price(estSt, R);
    const tce = Math.round(o.tce);
    const beFreight = Math.round(o.beFreight * 100) / 100;
    const ik = intake(estSt);
    // a loss-making stem is WORSE than an unpriced one (known loss vs unknown)
    // — it sorts below the no-rate tier and says why (round-1 MEDIUM: the
    // funnel's #1 could be a guaranteed loss with no flag naming it)
    const outFlags = [...flags, ...rateFlags];
    if (tce < 0) outFlags.push(`loss-making at this rate: TCE −$${Math.abs(tce).toLocaleString("en-US")}/day — ranked below unpriced stems`);
    // ballast days from the ENGINE's own legs (preset speed) — not the
    // feasibility speed, so the decomposition never quotes 12kn against a
    // 13.5kn TCE (bug-bounty LOW, proven inconsistent)
    const engineBallastDays = R.legs[1]?.d ?? ballastNm / (estSt.m.balKnF * 24);
    survivors.push({
      ...stem,
      tce_usd_day: tce,
      be_freight_usd_mt: beFreight,
      rate_basis: rateBasis,
      idle_days: idleDays || undefined,
      eta_date: etaDate || undefined,
      ballast_nm: ballastNm || undefined,
      flags: outFlags,
      decomposition: [
        `rate $${rateValue}/mt (${rateBasis === "indicated" ? "indicated, sourced" : "cell pooled, sourced"}${indicated?.note ? ` — ${indicated.note}` : ""}) vs breakeven $${beFreight}/mt`,
        `ballast ${Math.round(ballastNm)} nm from ${ballastFrom} (${engineBallastDays.toFixed(1)} d at preset ${estSt.m.balKnF} kn)`,
        idleDays > 0 ? `idle ${idleDays} d priced at load-berth idle` : "no idle — arrives in laycan",
        `intake max ${Math.round(ik.max)} mt vs stem ${stem.qty_mt} mt`,
        `TCE $${tce.toLocaleString("en-US")}/day over ${o.days.toFixed(1)} d`,
      ],
    });
  }

  // Order: profitable TCE desc → unpriced (unknown, never disqualifying) →
  // loss-making TCE desc (least-bad last). The old flat `?? -Infinity` sort
  // ranked a guaranteed loss ABOVE an unpriced stem — an advice inversion
  // (round-1 MEDIUM). Confidence breaks ties within a tier.
  const tier = (s: RankedStem): number => (s.tce_usd_day == null ? 1 : s.tce_usd_day < 0 ? 2 : 0);
  survivors.sort((a, b) => {
    const ta = tier(a), tb = tier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 1) return b.confidence - a.confidence;
    return (b.tce_usd_day ?? 0) - (a.tce_usd_day ?? 0) || b.confidence - a.confidence;
  });

  return {
    survivors,
    dropped,
    stages: {
      spec: { in: stems.length, out: specOut.length },
      laycan: { in: specOut.length, out: layOut.length },
      // kept candidates count as `out` (the vessel convention): unpriced is a
      // state on the survivor, not a disappearance from the accounting.
      rate: { in: layOut.length, out: survivors.length },
    },
  };
}
