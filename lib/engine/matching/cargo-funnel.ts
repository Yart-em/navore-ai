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

import { routeBetween, RoutingError } from "@/lib/engine/routing";
import { intake, runMode, price } from "@/lib/engine/voyage-v2/engine";
import type { EstimateInput } from "@/lib/engine/voyage-v2/types";
import { ecsa, suez, baltic } from "@/lib/engine/voyage-v2/fixtures";
import { MatchInputError } from "./funnel";

const DAYS = 86_400_000;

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

const CLASS_PRESET: Record<string, () => EstimateInput> = {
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
    if (!isFinite(Date.parse(stem.laycan_to))) throw new MatchInputError(`stem laycan_to "${stem.laycan_to}" is not a parseable date`);
    if (stem.laycan_from && !isFinite(Date.parse(stem.laycan_from))) throw new MatchInputError(`stem laycan_from "${stem.laycan_from}" is not a parseable date`);
    const assumed: string[] = [];
    const st = vesselInput(vessel, stem, assumed);
    const reason = specDropStem(vessel, stem, st, now);
    if (reason) dropped.push({ stem, stage: "spec", reason });
    else specOut.push({ stem, st, assumed });
  }

  // ---- stage 2: feasibility (ballast vs BOTH laycan edges, idle priced)
  const layOut: { stem: CargoStem; st: EstimateInput; assumed: string[]; ballastNm: number; ballastFrom: string; etaDate: string; idleDays: number; flags: string[] }[] = [];
  const openFrom = vessel.open_date ? Date.parse(vessel.open_date) : now.getTime();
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
    const laycanTo = Date.parse(stem.laycan_to) + (stem.laycan_to.trim().length <= 10 ? DAYS : 0);
    if (eta > laycanTo) {
      dropped.push({
        stem,
        stage: "laycan",
        reason: `ETA ${etaDate} past laycan ${stem.laycan_to} (${Math.round(best.nm)} nm ballast from ${best.port} at ${speed} kn + ${bufferDays} d buffer)`,
      });
      continue;
    }
    let idleDays = 0;
    const laycanFrom = Date.parse(stem.laycan_from);
    if (isFinite(laycanFrom) && eta < laycanFrom) {
      idleDays = Math.round(((laycanFrom - eta) / DAYS) * 10) / 10;
      flags.push(`arrives ${idleDays} d before laycan_from — idle priced, not dropped`);
    }
    layOut.push({ stem, st, assumed, ballastNm: best.nm, ballastFrom: best.port, etaDate, idleDays, flags });
  }

  // ---- stage 3: TCE ranking (the mirror's whole point: earnings, not headline rate)
  const survivors: RankedStem[] = [];
  for (const { stem, st, ballastNm, ballastFrom, etaDate, idleDays, flags } of layOut) {
    // zero is not a price signal (nullish passes 0 — a zero rate is "none heard")
    const rawRate = stem.indicated_rate?.value ?? stem.cell_rate?.value ?? opts.cellRate ?? null;
    const rateValue = rawRate != null && rawRate > 0 ? rawRate : null;
    const rateBasis: RankedStem["rate_basis"] =
      rateValue == null ? "none" : stem.indicated_rate?.value != null && stem.indicated_rate.value > 0 ? "indicated" : "cell";
    if (rateValue == null) {
      survivors.push({
        ...stem, rate_basis: "none", flags: [...flags, "no rate basis — TCE uncomputable, ranked last"],
        decomposition: [`ballast ${Math.round(ballastNm)} nm${ballastFrom ? ` from ${ballastFrom}` : ""}`, `idle ${idleDays} d`, "rate: none heard, no cell level"],
        eta_date: etaDate || undefined, ballast_nm: ballastNm || undefined, idle_days: idleDays || undefined,
      });
      continue;
    }

    const ladenNm = (() => {
      try {
        return routeBetween(stem.load_port, stem.disch_port).distance_nm;
      } catch (e) {
        if (e instanceof RoutingError) return null;
        throw e;
      }
    })();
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
      flags,
      decomposition: [
        `rate $${rateValue}/mt (${rateBasis === "indicated" ? "indicated, sourced" : "cell pooled, sourced"}${stem.indicated_rate?.note ? ` — ${stem.indicated_rate.note}` : ""}) vs breakeven $${beFreight}/mt`,
        `ballast ${Math.round(ballastNm)} nm from ${ballastFrom} (${engineBallastDays.toFixed(1)} d at preset ${estSt.m.balKnF} kn)`,
        idleDays > 0 ? `idle ${idleDays} d priced at load-berth idle` : "no idle — arrives in laycan",
        `intake max ${Math.round(ik.max)} mt vs stem ${stem.qty_mt} mt`,
        `TCE $${tce.toLocaleString("en-US")}/day over ${o.days.toFixed(1)} d`,
      ],
    });
  }

  // TCE desc; unpriced (no rate basis) last, confidence as the tiebreak there.
  survivors.sort((a, b) => (b.tce_usd_day ?? -Infinity) - (a.tce_usd_day ?? -Infinity) || b.confidence - a.confidence);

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
