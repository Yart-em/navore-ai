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

/** X44.11 layer 1 — which risk areas an ORDER touches, matched GEOMETRICALLY:
 *  the UN/LOCODE country prefix against area.countries, the order's
 *  coordinates against the area's boxes, routed corridor flags against
 *  transit corridors — and only then the port-name tokens, demoted to a hint.
 *  (The token-only version produced the live miss the SOW cites: Orlivka
 *  absent from the lists → a UA-load/Syria-discharge voyage triggered NO
 *  gate on either end.) */
export interface OrderRiskInput {
  load_port?: string;
  disch_port?: string;
  load_lat?: number | null;
  load_lon?: number | null;
  disch_lat?: number | null;
  disch_lon?: number | null;
  corridor_crossings?: string[];
}

/** The UN/LOCODE country prefix — "SYLTK" → "SY". Only a code-shaped string
 *  answers (5 alphanumerics, letters first); free text never does. */
function locodeCountry(port: string | undefined): string | null {
  if (!port) return null;
  const p = port.trim().toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}$/.test(p) ? p.slice(0, 2) : null;
}

function coordsInArea(area: RiskArea, lat: number | null | undefined, lon: number | null | undefined): boolean {
  if (lat == null || lon == null) return false;
  if (area.bbox && inBbox(lat, lon, area.bbox)) return true;
  return Object.values(area.port_boxes ?? {}).some((b) => inBbox(lat, lon, b));
}

export function orderRiskLegs(order: OrderRiskInput, areas: RiskArea[] = Object.values(RISK_AREAS)): RiskArea[] {
  const ends: { port?: string; lat?: number | null; lon?: number | null }[] = [
    { port: order.load_port, lat: order.load_lat, lon: order.load_lon },
    { port: order.disch_port, lat: order.disch_lat, lon: order.disch_lon },
  ];
  const crossings = (order.corridor_crossings ?? []).map((x) => x.toLowerCase());
  return areas.filter((area) => {
    if (area.type === "transit" && crossings.some((c) => c.includes("red_sea") || c.includes("gulf_of_aden") || c.includes("bab_el_mandeb") || c.includes("goa"))) {
      return true;
    }
    for (const end of ends) {
      if (!end.port && end.lat == null) continue;
      // geometric first: country prefix, then coordinates in the area's boxes
      const cc = locodeCountry(end.port);
      if (cc && (area.countries ?? []).includes(cc)) return true;
      if (coordsInArea(area, end.lat, end.lon)) return true;
      // tokens LAST — a hint for free-text ports the geometry can't see
      if (end.port && portMatches(area, end.port)) return true;
    }
    return false;
  });
}

/** X44.11 — the risk_areas TABLE is the authority; the const is the fallback.
 *  Proposed rows (seat nominations) load too — the gate labels their output.
 *  Any read failure degrades LOUDLY to the const, never to zero areas. */
export async function loadRiskAreas(
  db: { from: (t: string) => { select: (c: string) => { eq: (k: string, v: unknown) => PromiseLike<{ data: unknown; error: { message: string } | null }> } } },
): Promise<{ areas: RiskArea[]; note: string | null }> {
  try {
    const { data, error } = await db
      .from("risk_areas")
      .select("key, kind, area_type, gate_mode, countries, codes, excludes, sanctions, boxes, corridor_bbox, port_tokens, status")
      .eq("active", true);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    if (rows.length === 0) return { areas: Object.values(RISK_AREAS), note: "risk_areas table is EMPTY — matching on the code fallback (stale doctrine risk; re-seed the table)" };
    const areas = rows.map((r): RiskArea => {
      const boxes = (r.boxes ?? {}) as Record<string, [number, number, number, number]>;
      const kinds: ("war" | "piracy" | "sanctions")[] = [];
      if (r.kind === "war" || r.kind === "piracy" || r.kind === "sanctions") kinds.push(r.kind);
      if (r.sanctions === true && !kinds.includes("sanctions")) kinds.push("sanctions");
      return {
        key: String(r.key),
        type: r.area_type === "transit" ? "transit" : "call",
        order_ports: (r.port_tokens as string[] | null) ?? [],
        order_codes: (r.codes as string[] | null) ?? [],
        order_excludes: (r.excludes as string[] | null) ?? [],
        countries: (r.countries as string[] | null) ?? [],
        kinds,
        gate_mode: (r.gate_mode as RiskArea["gate_mode"]) ?? "gate",
        status: (r.status as RiskArea["status"]) ?? "confirmed",
        ...(Object.keys(boxes).length ? { port_boxes: boxes } : {}),
        ...(Array.isArray(r.corridor_bbox) && (r.corridor_bbox as number[]).length === 4
          ? { bbox: r.corridor_bbox as [number, number, number, number] }
          : {}),
      };
    });
    return { areas, note: null };
  } catch (e) {
    return { areas: Object.values(RISK_AREAS), note: `risk_areas read FAILED (${(e as Error).message.slice(0, 100)}) — matching on the code fallback, never zero gates` };
  }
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
  /** X45.1a — the COMMERCIAL-control plane: the inheritance keys of the
   *  hull's CURRENT commercial controllers (TC operators, time-charterers)
   *  alongside the registry controller. co:imo when the controlling company
   *  carries an IMO, co:domain on the verified domain otherwise — never the
   *  comms name. The caller resolves ONLY links inside their validity window,
   *  so a key's presence here IS the continuity proof for this plane (an
   *  expired TC link inherits nothing; it stays in history). */
  commercial_control?: { key: string; display: string }[];
  /** X48 — the GROUP plane: `grp:<head company id>` keys of the counterparty
   *  groups the hull's controlling companies belong to (the caller resolves
   *  parent_group pointers — entity-grade wiring, never name similarity).
   *  A key's presence IS the membership proof: the pointer is a deliberate,
   *  current fact, so no continuity window applies. WILLINGNESS inherits
   *  group-wide (the X40.5c doctrine lifted from fleets to groups); role,
   *  can_supply_tonnage, operational_status and fleet attribution NEVER do —
   *  this key feeds the willingness verdict and nothing else. */
  group?: { key: string; display: string }[];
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
 * X48: the inheritance planes are now three — registry, commercial-control
 * (X45.1a), and the counterparty GROUP (grp: keys from parent_group). A
 * proven group member seeds the whole group's WILLINGNESS exactly like a
 * proven hull seeds its fleet; role, can_supply_tonnage, operational_status
 * and fleet attribution are per-subsidiary facts and never inherit.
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
  /** X45.1a: EVERY inheritance key a candidate carries, registry plane first,
   *  then the commercial-control fleet (TC tonnage she is controlled by).
   *  The commercial keys arrive window-checked by the caller, so their
   *  presence IS that plane's continuity proof — a TC link past its validity
   *  window produced no key and inherits nothing. X48: the GROUP plane rides
   *  the same mechanism — a proven member seeds the whole group. */
  const inheritanceKeys = (c: GateCandidate): { key: string; display: string; plane: "registry" | "commercial_control" | "group" }[] => {
    const out: { key: string; display: string; plane: "registry" | "commercial_control" | "group" }[] = [];
    const primary = operatorKey(c);
    if (primary) out.push({ key: primary, display: c.operator ?? primary, plane: "registry" });
    for (const cc of c.commercial_control ?? []) {
      if (!cc.key || out.some((k) => k.key === cc.key)) continue;
      out.push({ key: cc.key, display: cc.display || cc.key, plane: "commercial_control" });
    }
    for (const g of c.group ?? []) {
      if (!g.key || out.some((k) => k.key === g.key)) continue;
      out.push({ key: g.key, display: g.display || g.key, plane: "group" });
    }
    return out;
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
      // a proven hull seeds EVERY plane she is keyed on — her registry
      // controller AND her current commercial controllers (X45.1a)
      for (const k of inheritanceKeys(c)) {
        const cur = provenOps.get(k.key) ?? { vessel: c.name, legs: [], display: k.display };
        cur.legs.push(...legVerdicts.map((v) => v.leg));
        provenOps.set(k.key, cur);
      }
    }
  }

  // pass 2 — inheritance: a fleet-mate of a proven operator INHERITS the
  // qualification, with the three boundaries load-bearing. X45.1a: the
  // fleet-mate relation spans BOTH planes — the registry fleet (owned/managed)
  // and the commercial-control fleet (TC tonnage), the first proven key wins.
  // X48: a THIRD plane — the counterparty GROUP (grp:<head>): a proven member
  // seeds the whole group's willingness; role/can_supply_tonnage never ride it.
  for (const c of candidates) {
    const v = verdicts.get(c.imo)!;
    if (v.status === "proven") continue;
    const match = inheritanceKeys(c).find((k) => provenOps.has(k.key));
    if (!match) continue;
    if (c.blocked_presence) continue; // presence in a blocked port seeds nothing (X40.5d.3)
    const proof = provenOps.get(match.key)!;
    const legs: RiskGateVerdict[] = v.legs.map((l) => {
      if (match.plane === "commercial_control") {
        // the caller window-checked the link: its presence IS the continuity
        // proof, so the registry plane's as_of staleness rule does not apply
        return { leg: l.leg, status: "inherited" as const, basis: `the decision sits with the controller, not the hull — inherits via ${proof.display} across the COMMERCIAL-CONTROL fleet (sister ${proof.vessel} proven ${proof.legs.join("+")}); the TC link is inside its validity window, which is this plane's continuity proof (X45.1a); per-hull sanctions screening is NEVER inherited (boundary 2)`, inherited_via: `${proof.display} / sister: ${proof.vessel}` };
      }
      if (match.plane === "group") {
        // X48: the parent_group pointer is a deliberate, current fact — its
        // presence IS the membership proof (no as_of rule, no window). The
        // group plane carries sanctions/risk WILLINGNESS only.
        return { leg: l.leg, status: "inherited" as const, basis: `the willingness decision sits with the group, not the subsidiary — inherits via ${proof.display} across the GROUP (sister ${proof.vessel} proven ${proof.legs.join("+")}); membership is the parent_group pointer, entity-wired and current (X48); role, can_supply_tonnage, operational_status and fleet attribution are per-subsidiary facts and NEVER inherit`, inherited_via: `${proof.display} / sister: ${proof.vessel} (group)` };
      }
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
