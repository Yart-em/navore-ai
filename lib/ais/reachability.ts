/**
 * X42.20(a) — the reachability radius a cargo order OWNS. From laycan_to,
 * the load port and the class service speed: max ballast days → an NM
 * circle, ocean-capped. Written onto the order row at register time and
 * recomputed when the inputs change (a date edit is a new circle, never a
 * stale one silently kept).
 *
 * Artem's algorithm, step 1: "laycan radius" — the area a vessel can reach
 * the load port from before cancelling. The commissioned sweep (X42.20b)
 * buys AIS eyes inside exactly this circle.
 */

import { CLASS_PRESET } from "@/lib/engine/matching/cargo-funnel";
import { artifactBaselineByCode } from "@/lib/engine/matching/artifact-port-baseline";

/** Loading/ops time the ballast leg must leave room for (days). */
export const REACH_OPS_BUFFER_DAYS = 2;
/** The sensible ocean bound — past this a circle is a hemisphere, not a filter. */
export const REACH_MAX_NM = 6_000;
/** Below this a sweep circle buys nothing the standing layer doesn't cover. */
export const REACH_MIN_NM = 300;

/** The class service speed for the ballast leg — the X40 preset particulars
 *  (ballast-full), supramax default exactly as the pricing lane assumes. */
export function serviceSpeedKn(vesselClass?: string | null): number {
  const cls = (vesselClass ?? "supramax").toLowerCase();
  const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
  return preset.m.balKnF;
}

export interface ReachRadius {
  radius_nm: number;
  ballast_days: number;
  speed_kn: number;
  notes: string[];
}

export function reachabilityRadiusNm(input: {
  laycan_to: string;
  vessel_class?: string | null;
  now?: Date;
}): ReachRadius | { error: string } {
  const notes: string[] = [];
  const now = input.now ?? new Date();
  const laycanTo = Date.parse(input.laycan_to);
  if (!Number.isFinite(laycanTo)) return { error: `laycan_to "${input.laycan_to}" is not a parseable date — no circle without cancelling` };
  // date-only cancelling is END-OF-DAY (the funnel's own convention)
  const endMs = laycanTo + (input.laycan_to.trim().length <= 10 ? 86_400_000 : 0);
  const speed = serviceSpeedKn(input.vessel_class);
  const daysLeft = (endMs - now.getTime()) / 86_400_000;
  const ballastDays = Math.max(0.5, daysLeft - REACH_OPS_BUFFER_DAYS);
  if (daysLeft - REACH_OPS_BUFFER_DAYS < 0.5) {
    notes.push(`laycan ${input.laycan_to} leaves under ${REACH_OPS_BUFFER_DAYS + 0.5} d — floored at 0.5 ballast days (prompt tonnage only, the circle says so)`);
  }
  let radius = ballastDays * speed * 24;
  if (radius > REACH_MAX_NM) {
    notes.push(`capped at the ocean bound ${REACH_MAX_NM.toLocaleString()} nm (uncapped ${Math.round(radius).toLocaleString()})`);
    radius = REACH_MAX_NM;
  }
  if (radius < REACH_MIN_NM) {
    notes.push(`floored at ${REACH_MIN_NM} nm — below that the standing circles already see it`);
    radius = REACH_MIN_NM;
  }
  notes.push(`${ballastDays.toFixed(1)} ballast days × ${speed} kn (class service speed${input.vessel_class ? "" : " — supramax default"}) → ${Math.round(radius).toLocaleString()} nm`);
  return { radius_nm: Math.round(radius), ballast_days: Math.round(ballastDays * 10) / 10, speed_kn: speed, notes };
}

/** The order's circle center — the load port's coordinates from the demoted
 *  artifact baseline (X55.10: the frozen code-alias map, NOT a live artifact
 *  read — the gazetteer is canonical and portCoordsAny below consults it
 *  first), never a guessed position. */
export function portCoords(code: string): { lat: number; lon: number } | null {
  const p = artifactBaselineByCode(code);
  return p ? { lat: p.lat, lon: p.lon } : null;
}

/** X42.27(c), re-ordered by X55.10 (X47.E2): the gazetteer is CANONICAL — the
 *  `ports` row's geo answers first; the frozen artifact baseline is the alias
 *  fallback for codes the gazetteer lacks (or carries geo-less). A center for
 *  any seaport on earth, never a guessed one. */
export async function portCoordsAny(db: { from: (t: string) => any }, code: string): Promise<{ lat: number; lon: number } | null> {
  const { data, error } = await db.from("ports").select("geo").eq("unlocode", code).maybeSingle();
  if (!error && data) {
    const m = typeof data.geo === "string" ? data.geo.match(/^\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)$/) : null;
    if (m) return { lon: Number(m[1]), lat: Number(m[2]) };
  }
  return portCoords(code);
}

/** The inputs a stored radius was computed from — a mismatch means recompute. */
export function reachInputsOf(order: { laycan_to?: string | null; load_port?: string | null; vessel_class?: string | null }): { laycan_to: string | null; load_port: string | null; vessel_class: string | null } {
  return {
    laycan_to: order.laycan_to ?? null,
    load_port: order.load_port ?? null,
    vessel_class: order.vessel_class ?? null,
  };
}

/** X42.20(a) write path: compute + persist the order's radius when missing
 *  or stale. Returns the radius when available (null with the reason named
 *  in the returned notes otherwise). */
export async function ensureReachRadius(
  db: { from: (t: string) => unknown },
  order: { id: string; laycan_to?: string | null; load_port?: string | null; reach_radius_nm?: number | null; reach_inputs?: unknown; terms?: unknown },
  opts: { now?: Date; persist?: boolean } = {},
): Promise<{ radius_nm: number | null; notes: string[]; recomputed: boolean }> {
  const terms = (order.terms ?? {}) as Record<string, unknown>;
  const vesselClass = (terms.vessel_class as string | null) ?? null;
  const current = reachInputsOf({ laycan_to: order.laycan_to, load_port: order.load_port, vessel_class: vesselClass });
  const stored = (order.reach_inputs ?? null) as Record<string, unknown> | null;
  const fresh =
    order.reach_radius_nm != null && stored != null &&
    stored.laycan_to === current.laycan_to && stored.load_port === current.load_port && stored.vessel_class === current.vessel_class;
  if (fresh) return { radius_nm: order.reach_radius_nm!, notes: [], recomputed: false };
  if (!current.laycan_to || !current.load_port) {
    return { radius_nm: null, notes: ["no laycan_to or no load_port on the order — the circle needs both (register resolves ports first, X42.17e)"], recomputed: false };
  }
  // the caller's clock, not the wall's — a replayed or test run computes the
  // SAME circle (the x42-20 time-bomb: green when written, red as real time
  // approached the fixture's laycan)
  const r = reachabilityRadiusNm({ laycan_to: current.laycan_to, vessel_class: vesselClass, ...(opts.now ? { now: opts.now } : {}) });
  if ("error" in r) return { radius_nm: null, notes: [r.error], recomputed: false };
  // X55.5: the one-off backfill's DRY RUN reports the circle it WOULD stamp
  // and writes nothing (persist:false) — an apply is an explicit choice.
  if (opts.persist === false) return { radius_nm: r.radius_nm, notes: [...r.notes, "dry-run: the circle computed but NOTHING was persisted (persist:false)"], recomputed: true };
  const { error } = await (db.from("cargo_orders") as never as {
    update: (v: Record<string, unknown>) => { eq: (c: string, v: string) => Promise<{ error: { message: string } | null }> };
  }).update({ reach_radius_nm: r.radius_nm, reach_inputs: current }).eq("id", order.id);
  if (error) return { radius_nm: null, notes: [`reach radius write failed: ${error.message}`], recomputed: false };
  return { radius_nm: r.radius_nm, notes: [...r.notes, ...(stored ? ["recomputed — the order's dates or ports changed since the stored circle"] : [])], recomputed: true };
}
