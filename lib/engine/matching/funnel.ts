/**
 * Vessel matching funnel (SOW F4): deterministic, auditable, no LLM.
 *
 * open tonnage → spec fit → laycan feasibility → ranked shortlist.
 * THE FUNNEL IS PRESERVED: every dropped candidate is dropped loudly, with
 * the stage and the reason — the same "nothing is ever silently dropped"
 * invariant the ledger lives by. Candidates we cannot verify (unknown ports,
 * no registry position) are kept and flagged, never discarded.
 */

import { routeBetween, RoutingError } from "@/lib/engine/routing";

export interface CargoRequirement {
  qty_mt: number;
  load_port: string; // UN/LOCODE or routing port code
  laycan_from: string; // ISO date
  laycan_to: string; // ISO date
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
  dwt: number;
  built_year?: number;
  draft_m?: number;
  geared?: boolean;
  grain_fitted?: boolean;
  open_port?: string;
  open_date?: string; // ISO date
  /** 0..1 corroborated confidence from the ledger. */
  confidence: number;
  evidence_refs?: string[];
}

export interface ScoredCandidate extends TonnageCandidate {
  score: number;
  eta_date?: string;
  ballast_nm?: number;
  flags: string[];
}

export interface DroppedCandidate {
  candidate: TonnageCandidate;
  stage: "spec" | "laycan";
  reason: string;
}

export interface FunnelResult {
  survivors: ScoredCandidate[];
  dropped: DroppedCandidate[];
  stages: { spec: { in: number; out: number }; laycan: { in: number; out: number } };
}

export interface MatchOptions {
  /** Service speed for laycan math, kn. Default 12. */
  service_speed_kn?: number;
  /** Cleaning/buffer days added to the ballast leg. Default 1. */
  buffer_days?: number;
  /** Reference "now" for age and decay (tests pin it; production passes Date). */
  now?: Date;
}

const DAYS = 86400_000;

export class MatchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatchInputError";
  }
}

function specDrop(c: TonnageCandidate, req: CargoRequirement, now: Date): string | null {
  if (req.min_dwt != null && c.dwt < req.min_dwt) return `dwt ${c.dwt} below minimum ${req.min_dwt}`;
  if (req.max_dwt != null && c.dwt > req.max_dwt) return `dwt ${c.dwt} above maximum ${req.max_dwt}`;
  if (req.max_draft_m != null && c.draft_m != null && c.draft_m > req.max_draft_m)
    return `draft ${c.draft_m} m exceeds ${req.max_draft_m} m`;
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
  // Input-level guards: an invalid requirement fails loudly at the door —
  // garbage dates/speed must never let every candidate pass as feasible.
  if (!(speed > 0)) throw new MatchInputError(`service_speed_kn must be > 0, got ${speed}`);
  const laycanTo = Date.parse(req.laycan_to);
  if (!isFinite(laycanTo)) throw new MatchInputError(`laycan_to "${req.laycan_to}" is not a parseable date`);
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
  for (const c of specOut) {
    const flags: string[] = [];
    let ballastNm: number | undefined;
    let etaDate: string | undefined;
    if (!c.open_port) {
      flags.push("no open position — laycan unverifiable, kept");
      layOut.push({ ...c, score: 0, flags });
      continue;
    }
    // one bad open_date must not take the whole batch down (bounty-round finding)
    const openFrom = c.open_date ? Date.parse(c.open_date) : now.getTime();
    if (!isFinite(openFrom)) {
      flags.push(`open_date "${c.open_date}" unparseable — laycan unverifiable, kept`);
      layOut.push({ ...c, score: 0, flags });
      continue;
    }
    try {
      const r = routeBetween(c.open_port, req.load_port);
      ballastNm = r.distance_nm;
      const days = ballastNm / (speed * 24) + bufferDays;
      const eta = openFrom + days * DAYS;
      etaDate = new Date(eta).toISOString().slice(0, 10);
      if (eta > laycanTo) {
        dropped.push({
          candidate: c,
          stage: "laycan",
          reason: `ETA ${etaDate} past laycan ${req.laycan_to} (${Math.round(ballastNm)} nm ballast at ${speed} kn + ${bufferDays} d buffer)`,
        });
        continue;
      }
    } catch (e) {
      if (e instanceof RoutingError) {
        flags.push(`position unverifiable in routing graph (${e.message.slice(0, 80)}) — kept, needs manual check`);
        layOut.push({ ...c, score: 0, flags });
        continue;
      }
      throw e;
    }
    // deterministic score: confidence × recency of position × ballast shortness
    const ageDays = c.open_date ? Math.max(0, (now.getTime() - openFrom) / DAYS) : 30;
    const freshness = 1 / (1 + ageDays / 7);
    const proximity = ballastNm != null ? 1 / (1 + ballastNm / 3000) : 0.3;
    const score = round3(c.confidence * freshness * proximity);
    layOut.push({ ...c, score, eta_date: etaDate, ballast_nm: ballastNm, flags });
  }

  layOut.sort((a, b) => b.score - a.score);
  return {
    survivors: layOut,
    dropped,
    stages: {
      spec: { in: candidates.length, out: specOut.length },
      laycan: { in: specOut.length, out: layOut.length },
    },
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
