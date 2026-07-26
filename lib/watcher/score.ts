import { resolveRegion } from "@/lib/market-cells";
import type { WatchEvent } from "./detect";

/**
 * F10 watcher — RELEVANCE + SEVERITY + THROTTLE. All pure; the orchestrator
 * owns I/O. The SOW example is the contract: the same event must score ~0.9
 * for a desk with two active stems at the port and ~0.05 for a desk that
 * never trades the basin.
 */

// A detected event is material by construction (it passed a detector
// threshold), so the send bar sits where a WATCHED-PORT hit on a minimal event
// still lands — below it, a real change at a port a desk watches would be
// silently dropped (the dead-band the sim found). USG-vs-Alexandria separation
// still holds: a non-hit is 0.05, far under this.
export const SEND_THRESHOLD = 0.5;

export interface ProfileFootprint {
  deskId: string;
  tenantId: string;
  /** trade lanes as region names, e.g. {load:"ECSA", disch:"Med"} */
  lanes: { load: string | null; disch: string | null }[];
  watchedPorts: string[];   // free text or unlocodes, matched via resolveRegion + exact
  watchedCells: number[];
  /** active inquiries: port texts as the desk wrote them */
  activeInquiries: { loadPort: string | null; dischPort: string | null }[];
  /** active inquiries: their BASINS, pre-resolved by the profile worker
   *  (load_region/disch_region) — no label parse, no re-resolution. */
  inquiryRegions: string[];
}

/** Split a "LOAD→DISCH" lane string into its two endpoints (either arrow form). */
function splitLane(s: string): { load: string | null; disch: string | null } {
  const parts = s.split(/→|->/);
  return { load: parts[0]?.trim() || null, disch: parts[1]?.trim() || null };
}

/**
 * Tolerant extraction from the client_profiles row. The producer (F9,
 * `lib/pipeline/client-profile.ts`) writes:
 *   lanes            [{lane:"EGALY→USNYC", n}]      — endpoints as UN/LOCODEs
 *   active_inquiries [{id, label:"EGALY→USNYC …"}]  — no structured ports
 *   watched_ports    ["EGALY", …]                    — UN/LOCODEs, not names
 * The endpoints here are RAW TOKENS (codes or names); `enrichProfile` resolves
 * them to the port names + basins the scorer matches on. Older `{load,disch}` /
 * `{load_port,disch_port}` shapes are still read for back-compat.
 */
export function parseProfile(row: {
  desk_id: string;
  tenant_id: string;
  lanes: unknown;
  watched_ports: unknown;
  watched_cells: unknown;
  active_inquiries: unknown;
}): ProfileFootprint {
  const lanes: ProfileFootprint["lanes"] = [];
  if (Array.isArray(row.lanes)) {
    for (const l of row.lanes) {
      if (typeof l === "string") { lanes.push(splitLane(l)); continue; }
      if (l && typeof l === "object") {
        const o = l as Record<string, unknown>;
        if (typeof o.lane === "string") { lanes.push(splitLane(o.lane)); continue; }
        lanes.push({
          load: typeof o.load === "string" ? o.load : typeof o.load_region === "string" ? o.load_region : null,
          disch: typeof o.disch === "string" ? o.disch : typeof o.disch_region === "string" ? o.disch_region : null,
        });
      }
    }
  }
  const inquiries: ProfileFootprint["activeInquiries"] = [];
  const inquiryRegions = new Set<string>();
  if (Array.isArray(row.active_inquiries)) {
    for (const q of row.active_inquiries) {
      if (q && typeof q === "object") {
        const o = q as Record<string, unknown>;
        // The profile worker pre-resolves the basins (load_region/disch_region)
        // — read them, don't re-parse the label (the parse can go away).
        for (const k of ["load_region", "disch_region"] as const) {
          const r = o[k];
          if (typeof r === "string" && r.trim()) inquiryRegions.add(r.trim());
        }
        if (typeof o.load_port === "string" || typeof o.disch_port === "string") {
          inquiries.push({
            loadPort: typeof o.load_port === "string" ? o.load_port : null,
            dischPort: typeof o.disch_port === "string" ? o.disch_port : null,
          });
        } else if (typeof o.label === "string") {
          // "EGALY→USNYC 50000mt laycan 07-12" → take the leading lane token
          const head = o.label.split(/\s/)[0];
          const { load, disch } = splitLane(head);
          if (load || disch) inquiries.push({ loadPort: load, dischPort: disch });
        }
      }
    }
  }
  return {
    deskId: row.desk_id,
    tenantId: row.tenant_id,
    lanes,
    watchedPorts: Array.isArray(row.watched_ports) ? row.watched_ports.filter((p): p is string => typeof p === "string") : [],
    watchedCells: Array.isArray(row.watched_cells) ? row.watched_cells.filter((c): c is number => typeof c === "number" && Number.isInteger(c)) : [],
    activeInquiries: inquiries,
    inquiryRegions: [...inquiryRegions],
  };
}

const normPort = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Exact port-name match — event.portNames (enriched) vs a desk's port texts.
 *  No region widening here: same-basin-different-port is a weaker, separate
 *  tier (the sim showed widening inflated the 0.9/0.75 tiers to whole basins). */
function exactPortHit(eventNames: string[], deskPorts: (string | null)[]): boolean {
  if (eventNames.length === 0) return false;
  const desk = new Set(deskPorts.filter((p): p is string => !!p).map(normPort));
  return eventNames.some((n) => desk.has(normPort(n)));
}

const basinsOf = (deskPorts: (string | null)[]): Set<string> =>
  new Set(deskPorts.filter((p): p is string => !!p).map((p) => resolveRegion(p)).filter((r): r is string => !!r));

/** A desk lane BOTH of whose basins the event touches. This is how a route
 *  event (which carries two regions, no port) reaches a desk that trades the
 *  lane — the tier that used to be structurally undeliverable. */
function fullLaneMatch(eventRegions: Set<string>, lanes: ProfileFootprint["lanes"]): boolean {
  return lanes.some((l) => l.load != null && l.disch != null && eventRegions.has(l.load) && eventRegions.has(l.disch));
}

/**
 * Base relevance from footprint hit, scaled by event magnitude. Deterministic
 * tiers, strongest hit wins (matches against ENRICHED port names + regions,
 * never the raw unlocode):
 *   active-inquiry exact port   0.90  live business at this exact port
 *   watched cell                0.85
 *   full lane match             0.80  event's BOTH basins are a desk lane
 *                                      (route-risk / canal events land here)
 *   watched exact port          0.75
 *   active-inquiry basin        0.65  same basin as live business, other port
 *   nothing                     0.05
 * A single-region event on a lane you merely trade no longer auto-qualifies —
 * that flooded whole-basin desks with single-port noise. Final = base × (0.6 +
 * 0.4 × magnitude); ceiling is 0.90 (the SOW's "0.93" is aspirational — the
 * separation, not the exact number, is the contract). A miss is 0.05, always
 * below SEND_THRESHOLD, so another desk's feed is never reached.
 */
export function relevance(event: WatchEvent, fp: ProfileFootprint): number {
  const inquiryPorts = fp.activeInquiries.flatMap((q) => [q.loadPort, q.dischPort]);
  const eventRegions = new Set(event.regions);
  let base = 0.05;

  if (exactPortHit(event.portNames, inquiryPorts)) base = 0.9;
  else if (event.cellIds.some((c) => fp.watchedCells.includes(c))) base = 0.85;
  else if (fullLaneMatch(eventRegions, fp.lanes)) base = 0.8;
  else if (exactPortHit(event.portNames, fp.watchedPorts)) base = 0.75;
  // basin tier: the profile worker's pre-resolved regions first (typed, no
  // parse), with the raw-token re-resolution kept for rows that predate them
  else if ([...fp.inquiryRegions, ...basinsOf(inquiryPorts)].some((r) => eventRegions.has(r))) base = 0.65;

  const mag = Number.isFinite(event.magnitude) ? Math.min(Math.max(event.magnitude, 0), 1) : 0;
  return Math.round(base * (0.6 + 0.4 * mag) * 1000) / 1000;
}

/**
 * Severity 1..3, capped at 2 while single-source — "urgent" is earned by
 * corroboration, not volume (SOW: severity scaled to corroboration).
 */
export function severity(event: WatchEvent): { level: 1 | 2 | 3; label: string } {
  let level: 1 | 2 | 3 = event.magnitude >= 0.66 ? 3 : event.magnitude >= 0.33 ? 2 : 1;
  if (event.corroboration.singleSource && level > 2) level = 2;
  const label = event.corroboration.singleSource ? "single source, unconfirmed" : `${event.corroboration.nSources} sources`;
  return { level, label };
}

// ---------- throttling ----------

export interface ThrottlePrefs {
  muted: boolean;
  cooldownHours: number; // per desk × topic
  dailyCap: number;      // per desk, all topics
  quietFrom: number | null; // local hour 0-23, inclusive start
  quietTo: number | null;   // local hour 0-23, exclusive end
}

export const DEFAULT_PREFS: ThrottlePrefs = { muted: false, cooldownHours: 6, dailyCap: 10, quietFrom: 22, quietTo: 7 };

export interface ThrottleInput {
  prefs: ThrottlePrefs;
  /** last update this desk got on this topic, or null */
  lastSameTopicAt: Date | null;
  /** updates already sent to this desk in the local calendar day */
  sentToday: number;
  now: Date;
  /** desk-local hour 0..23 (caller resolves tz — keeps this pure) */
  localHour: number;
}

export type ThrottleDecision = { send: true } | { send: false; reason: "muted" | "cooldown" | "daily_cap" | "quiet_hours" };

export function inQuietHours(localHour: number, from: number | null, to: number | null): boolean {
  if (from == null || to == null || from === to) return false;
  return from < to ? localHour >= from && localHour < to : localHour >= from || localHour < to; // wraps midnight
}

export function throttle(input: ThrottleInput): ThrottleDecision {
  const { prefs } = input;
  if (prefs.muted) return { send: false, reason: "muted" };
  if (input.sentToday >= prefs.dailyCap) return { send: false, reason: "daily_cap" };
  if (
    input.lastSameTopicAt &&
    input.now.getTime() - input.lastSameTopicAt.getTime() < prefs.cooldownHours * 3600_000
  ) return { send: false, reason: "cooldown" };
  if (inQuietHours(input.localHour, prefs.quietFrom, prefs.quietTo)) return { send: false, reason: "quiet_hours" };
  return { send: true };
}
