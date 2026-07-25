import { resolveRegion } from "@/lib/market-cells";
import type { WatchEvent } from "./detect";

/**
 * F10 watcher — RELEVANCE + SEVERITY + THROTTLE. All pure; the orchestrator
 * owns I/O. The SOW example is the contract: the same event must score ~0.9
 * for a desk with two active stems at the port and ~0.05 for a desk that
 * never trades the basin.
 */

export const SEND_THRESHOLD = 0.6;

export interface ProfileFootprint {
  deskId: string;
  tenantId: string;
  /** trade lanes as region names, e.g. {load:"ECSA", disch:"Med"} */
  lanes: { load: string | null; disch: string | null }[];
  watchedPorts: string[];   // free text or unlocodes, matched via resolveRegion + exact
  watchedCells: number[];
  /** active inquiries: port texts as the desk wrote them */
  activeInquiries: { loadPort: string | null; dischPort: string | null }[];
}

/** Tolerant extraction from the client_profiles row — jsonb shapes may drift. */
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
      if (l && typeof l === "object") {
        const o = l as Record<string, unknown>;
        lanes.push({
          load: typeof o.load === "string" ? o.load : typeof o.load_region === "string" ? o.load_region : null,
          disch: typeof o.disch === "string" ? o.disch : typeof o.disch_region === "string" ? o.disch_region : null,
        });
      }
    }
  }
  const inquiries: ProfileFootprint["activeInquiries"] = [];
  if (Array.isArray(row.active_inquiries)) {
    for (const q of row.active_inquiries) {
      if (q && typeof q === "object") {
        const o = q as Record<string, unknown>;
        inquiries.push({
          loadPort: typeof o.load_port === "string" ? o.load_port : null,
          dischPort: typeof o.disch_port === "string" ? o.disch_port : null,
        });
      }
    }
  }
  return {
    deskId: row.desk_id,
    tenantId: row.tenant_id,
    lanes,
    watchedPorts: Array.isArray(row.watched_ports) ? row.watched_ports.filter((p): p is string => typeof p === "string") : [],
    watchedCells: Array.isArray(row.watched_cells) ? row.watched_cells.filter((c): c is number => typeof c === "number") : [],
    activeInquiries: inquiries,
  };
}

const normPort = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function portsTouch(eventPorts: string[], deskPorts: (string | null)[]): boolean {
  const deskExact = new Set(deskPorts.filter((p): p is string => !!p).map(normPort));
  const deskRegions = new Set(deskPorts.filter((p): p is string => !!p).map((p) => resolveRegion(p)).filter(Boolean));
  for (const ep of eventPorts) {
    if (deskExact.has(normPort(ep))) return true;
    const r = resolveRegion(ep);
    if (r && deskRegions.has(r)) return true;
  }
  return false;
}

/**
 * Base relevance from footprint hit, scaled by event magnitude. Deterministic
 * tiers, strongest hit wins:
 *   active inquiry port   0.9   (this desk has live business there)
 *   watched cell          0.85
 *   watched port          0.75
 *   lane-region touch     0.55  (their basin, not their live business)
 *   nothing               0.05
 * Final = base × (0.6 + 0.4 × magnitude): a big event in your basin outranks
 * a small one, but never reaches into another desk's feed.
 */
export function relevance(event: WatchEvent, fp: ProfileFootprint): number {
  let base = 0.05;
  const inquiryPorts = fp.activeInquiries.flatMap((q) => [q.loadPort, q.dischPort]);
  if (event.ports.length > 0 && portsTouch(event.ports, inquiryPorts)) base = 0.9;
  else if (event.cellIds.some((c) => fp.watchedCells.includes(c))) base = 0.85;
  else if (event.ports.length > 0 && portsTouch(event.ports, fp.watchedPorts)) base = 0.75;
  else {
    const laneRegions = fp.lanes.flatMap((l) => [l.load, l.disch]).filter((r): r is string => !!r);
    const eventRegions = event.ports.map((p) => resolveRegion(p)).filter((r): r is string => !!r);
    if (eventRegions.some((r) => laneRegions.includes(r))) base = 0.55;
  }
  return Math.round(base * (0.6 + 0.4 * Math.min(Math.max(event.magnitude, 0), 1)) * 1000) / 1000;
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
