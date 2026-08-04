/**
 * X40.5c/X40.5d — the behavioural gates for high-risk areas, and the trapped
 * fleet. A high-risk call is an OWNER's decision, not a ship's property:
 * candidates are qualified by OBSERVED track, and once one hull of an owner
 * is proven, its fleet-mates inherit the qualification — through the CURRENT
 * controller only, never compliance, never across areas. And blockaded ports
 * are graveyards: anything showing one is stuck, not trading.
 */
import {
  RISK_AREAS, BLOCKED_PORTS, textMentionsPort, type RiskArea, x40Config, type X40Config,
} from "./x40-config";
import { normalizeCompanyName } from "@/lib/companies/identity";

/* ── geography helpers ── */

function inBbox(lat: number, lon: number, [latMin, latMax, lonMin, lonMax]: [number, number, number, number]): boolean {
  return lat >= latMin && lat <= latMax && lon >= lonMin && lon <= lonMax;
}

/** An order port matches an area: exact UN/LOCODE, or a token-level name
 *  match (never substring — "SERENITY" is not Reni). order_excludes are
 *  checked FIRST: "TRIPOLI LEBANON" is not Libya's Tripoli, while a bare
 *  "Tripoli" still fires the gate loudly (verify NEW-2 — the
 *  disambiguation had zero-legged the area's headline port). */
export function portMatches(area: RiskArea, port: string): boolean {
  if (area.order_excludes?.some((x) => textMentionsPort(port, x))) return false;
  const exact = port.trim().toUpperCase();
  if (area.order_codes?.includes(exact)) return true;
  return area.order_ports.some((p) => textMentionsPort(port, p));
}

/** which risk areas an ORDER touches: a port call in an area's ports/codes,
 *  or an itinerary crossing a transit corridor (zone flags from the routing
 *  engine — red_sea, gulf_of_aden, bab_el_mandeb ⇒ the GoA leg). */
export function orderRiskLegs(order: { load_port?: string; disch_port?: string; corridor_crossings?: string[] }): RiskArea[] {
  const ports = [order.load_port, order.disch_port].filter((x): x is string => !!x);
  const crossings = (order.corridor_crossings ?? []).map((x) => x.toLowerCase());
  return Object.values(RISK_AREAS).filter((area) => {
    if (area.type === "transit" && crossings.some((c) => c.includes("red_sea") || c.includes("gulf_of_aden") || c.includes("bab_el_mandeb") || c.includes("goa"))) {
      return true;
    }
    return ports.some((p) => portMatches(area, p));
  });
}

/** X40.5d — a port on the blocked list, by code, name, or coordinates. */
export function blockedPort(input: { code?: string | null; text?: string | null; lat?: number | null; lon?: number | null }): string | null {
  const text = `${input.code ?? ""} ${input.text ?? ""}`.toLowerCase().trim();
  for (const [name, def] of Object.entries(BLOCKED_PORTS)) {
    if (text && def.aliases.some((a) => a.includes(" ") ? textMentionsPort(text, a) : text.split(/[^\p{L}\p{N}]+/u).includes(a))) return name;
    if (input.lat != null && input.lon != null && inBbox(input.lat, input.lon, def.bbox)) return name;
  }
  return null;
}

/* ── the track evidence (injected) ── */

export interface TrackEvidence {
  /** port calls in a named risk area: presence at port-stay speed (<1.5 kn)
   *  inside one of the area's port boxes — resolved upstream with early stop */
  portCalls: { area: string; at: string }[];
  /** any position inside a named corridor's bbox */
  corridorPresence: { corridor: string; at: string }[];
  /** current-voyage evidence: dep/dest fields, or a live position in the corridor */
  currentLeg?: {
    dep?: string | null;
    dest?: string | null;
    inCorridor?: string | null; // the corridor key she is in RIGHT NOW
  } | null;
}

export interface RiskGateVerdict {
  leg: string;
  status: "proven" | "inherited" | "inherited_unverified" | "unproven";
  basis: string;
  inherited_via?: string;
}

/** Scan the raw fix stream for presence in ONE area, newest first with early
 *  stop (X40.5c.1: current-voyage evidence is checked by the caller first;
 *  this is the history spend). Call areas need port-stay speed; transit
 *  corridors take any position. */
export function scanTrack(
  area: RiskArea,
  fixes: { lat: number; lon: number; speed?: number | null; at: string }[],
  now: Date,
  cfg: X40Config = x40Config(),
): { at: string } | null {
  const cutoff = now.getTime() - cfg.risk_track_months * 30.5 * 86_400_000;
  const sorted = [...fixes].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)); // newest first, early stop
  for (const f of sorted) {
    const t = Date.parse(f.at);
    if (t < cutoff) break; // outside the evidence window — stop scanning
    if (area.type === "transit" && area.bbox && inBbox(f.lat, f.lon, area.bbox)) {
      return { at: f.at };
    }
    if (area.type === "call" && area.port_boxes) {
      for (const box of Object.values(area.port_boxes)) {
        if (inBbox(f.lat, f.lon, box) && (f.speed ?? 99) < cfg.port_stay_speed_kn) {
          return { at: f.at };
        }
      }
    }
  }
  return null;
}

/** The current-voyage free pass (X40.5c.1): dep/dest in the area, or a live
 *  position in the corridor, passes the leg before any history is spent.
 *  Token-matched, never substring — AIS destination_text is free-form
 *  broadcast garbage ("SERENITY" is not Reni, "DAMADEN MARU" is not Aden). */
export function currentVoyagePass(area: RiskArea, leg: TrackEvidence["currentLeg"]): boolean {
  if (!leg) return false;
  if (area.type === "transit" && leg.inCorridor === area.key) return true;
  const fields = [leg.dep, leg.dest].filter((x): x is string => !!x);
  return fields.some((f) => portMatches(area, f));
}

/* ── the gate, with inheritance ── */

export interface GateCandidate {
  imo: number;
  name: string;
  operator?: string | null;
  /** the controller's company IMO when the record carries one (X16.2a rung
   *  1) — inheritance keys on it ahead of the normalized name */
  operator_imo?: number | null;
  operator_as_of?: string | null; // the controller record's freshness (continuity)
  track?: TrackEvidence | null;
  blocked_presence?: string | null; // set when her current/last position IS a blocked port — evidence of NOTHING (X40.5d.3)
}

export interface GateResult {
  verdicts: Map<number, { status: RiskGateVerdict["status"] | "not_applicable"; legs: RiskGateVerdict[]; note: string }>;
  proven_operators: Map<string, { vessel: string; legs: string[]; display: string }>;
}

/**
 * The two-pass gate. Pass 1 proves hulls from their own tracks (current
 * voyage free pass first, history second). Pass 2 builds the operator set of
 * the proven and lets fleet-mates INHERIT — through the current controller
 * only (a sale breaks it: an absent or stale controller record downgrades to
 * inheritance_unverified), within one risk area (each leg proves or inherits
 * separately), and never inheriting compliance (a note, never a fact — the
 * sanctions screen is per-hull and stays downstream).
 *
 * X40.5d.3: a candidate whose presence is a blocked port produces NO gate
 * evidence and seeds NO inheritance — the signal predates the blockade.
 */
export function runRiskGate(
  legs: RiskArea[],
  candidates: GateCandidate[],
  now: Date,
  cfg: X40Config = x40Config(),
): GateResult {
  const verdicts = new Map<number, { status: RiskGateVerdict["status"] | "not_applicable"; legs: RiskGateVerdict[]; note: string }>();
  if (legs.length === 0) {
    for (const c of candidates) verdicts.set(c.imo, { status: "not_applicable", legs: [], note: "the order touches no defined risk area" });
    return { verdicts, proven_operators: new Map() };
  }

  const provenOps = new Map<string, { vessel: string; legs: string[]; display: string }>();
  /** the operator key: company IMO when the record carries one (X16.2a's
   *  exact entity key), else the X39.6-normalized name — "LDC", "ldc" and
   *  "LDC Ltd" are one controller; a raw string is never the key (bounty) */
  const operatorKey = (c: GateCandidate): string | null => {
    if (c.operator_imo != null && c.operator_imo > 0) return `co:imo:${c.operator_imo}`;
    if (!c.operator) return null;
    const n = normalizeCompanyName(c.operator);
    return n ? `co:name:${n}` : null;
  };
  // pass 1 — per-hull proofs
  for (const c of candidates) {
    const legVerdicts: RiskGateVerdict[] = [];
    for (const area of legs) {
      // X40.5d.3: presence in a blocked port is evidence of NOTHING
      if (c.blocked_presence) {
        legVerdicts.push({ leg: area.key, status: "unproven", basis: `presence is ${c.blocked_presence} (blocked) — evidence of nothing about current risk appetite (X40.5d.3)` });
        continue;
      }
      if (currentVoyagePass(area, c.track?.currentLeg ?? null)) {
        legVerdicts.push({ leg: area.key, status: "proven", basis: "current-voyage evidence (dep/dest/live position) — the free pass" });
        continue;
      }
      const cutoff = now.getTime() - cfg.risk_track_months * 30.5 * 86_400_000;
      const call = c.track?.portCalls.find((x) => x.area === area.key && Date.parse(x.at) >= cutoff);
      const corr = c.track?.corridorPresence.find((x) => x.corridor === area.key && Date.parse(x.at) >= cutoff);
      const hit = area.type === "call" ? call : corr;
      if (hit) {
        legVerdicts.push({ leg: area.key, status: "proven", basis: `observed in ${area.key} ${hit.at.slice(0, 10)} (within ${cfg.risk_track_months} months, early stop)` });
      } else {
        legVerdicts.push({
          leg: area.key,
          status: "unproven",
          // "no data" and "no presence" are different claims — the desk must
          // tell an unwatched ship from a watched-and-absent one (bounty)
          basis: c.track == null
            ? `no position data within ${cfg.risk_track_months} months (unwatched — her track was never in the window)`
            : `watched, provably absent from ${area.key} within ${cfg.risk_track_months} months`,
        });
      }
    }
    const allProven = legVerdicts.every((v) => v.status === "proven");
    verdicts.set(c.imo, {
      status: allProven ? "proven" : "unproven",
      legs: legVerdicts,
      note: allProven ? "behaviourally proven on every leg" : `${legVerdicts.filter((v) => v.status !== "proven").length}/${legVerdicts.length} leg(s) unproven`,
    });
    if (allProven) {
      const key = operatorKey(c);
      if (key) {
        const cur = provenOps.get(key) ?? { vessel: c.name, legs: [], display: c.operator! };
        cur.legs.push(...legVerdicts.map((v) => v.leg));
        provenOps.set(key, cur);
      }
    }
  }

  // pass 2 — inheritance: a fleet-mate of a proven operator INHERITS the
  // qualification, with the three boundaries load-bearing
  for (const c of candidates) {
    const v = verdicts.get(c.imo)!;
    if (v.status === "proven") continue;
    const key = operatorKey(c);
    if (!key || !provenOps.has(key)) continue;
    if (c.blocked_presence) continue; // presence in a blocked port seeds nothing (X40.5d.3)
    const proof = provenOps.get(key)!;
    const legs: RiskGateVerdict[] = v.legs.map((l) => {
      const controllerFresh = c.operator_as_of != null && now.getTime() - Date.parse(c.operator_as_of) < cfg.continuity_days * 86_400_000;
      if (!controllerFresh) {
        return { leg: l.leg, status: "inherited_unverified" as const, basis: `controller record ${c.operator_as_of ? `stale (${c.operator_as_of.slice(0, 10)})` : "absent"} — a sale or manager change breaks inheritance (X40.5c boundary 1)`, inherited_via: `${proof.display} / sister: ${proof.vessel}` };
      }
      return { leg: l.leg, status: "inherited" as const, basis: `the decision sits with the owner, not the hull — inherits via ${proof.display} (sister ${proof.vessel} proven ${proof.legs.join("+")}); per-hull sanctions screening is NEVER inherited (boundary 2)`, inherited_via: `${proof.display} / sister: ${proof.vessel}` };
    });
    const statuses = new Set(legs.map((l) => l.status));
    verdicts.set(c.imo, {
      status: statuses.has("inherited_unverified") ? "inherited_unverified" : "inherited",
      legs,
      note: `inherits via ${proof.display} / sister: ${proof.vessel}`,
    });
  }

  return { verdicts, proven_operators: provenOps };
}

/* ── X40.5d — the dwell quarantine ── */

/** The static-position check on every candidate: dwell beyond the limit at
 *  one spot = laid-up/trapped/under-arrest — quarantine regardless of any
 *  other signal. NEW CHALLENGE and PANDA ("discharging Mykolaiv, free in
 *  days") are the shape this exists to kill. */
export function dwellQuarantine(daysStationary: number | null | undefined, cfg: X40Config = x40Config()): string | null {
  if (daysStationary == null) return null; // no dwell evidence is NOT evidence of motion — the trim/readiness layers carry that
  if (daysStationary > cfg.dwell_quarantine_d) {
    return `dwell ${Math.round(daysStationary)} d > ${cfg.dwell_quarantine_d} d at one spot — laid-up/trapped/under-arrest, quarantine (X40.5d)`;
  }
  return null;
}
