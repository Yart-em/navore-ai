/**
 * X16.5 — the screening cascade: deterministic ring assignment, wide →
 * narrow. Every vessel keeps its ring on the shortlist; the ring is the
 * revealed-willingness read before any open-state or fit ranking.
 *
 * Ring 0 — already in the UA Danube system and idle: loadable in days,
 *          willingness proven by presence.
 * Ring 1 — inbound to discharge at UA/Danube ports (destination set):
 *          willingness proven by the voyage itself.
 * Ring 2 — Black Sea / Marmara, idle or ballasting: 1–3 day ballast,
 *          ranked by UA-call recency (≤30 d > ≤60 d > older).
 * Ring 3 — East Med, discharging / idle / ballasting: willingness from
 *          history only.
 * Ring 4 — the rest: cold, fit-only.
 *
 * X16.6a — the risky-destination willingness gate. For destinations on the
 * NAMED RISK LIST ONLY (UA, RU today): a vessel with no prior call to that
 * destination class on record is not a persuasion target. HARD SCOPE RULE:
 * this gate NEVER generalizes to ordinary ports — a Panamax that never
 * called Mersin will happily call Mersin. The gate is keyed to the risk list
 * by construction, so it cannot drift into a general familiarity filter.
 */

import { riverSegment } from "@/lib/engine/routing/river-segments";

/** The UA Danube system: the X13.4 river ports + Sulina roads. */
export const DANUBE_SYSTEM_PORTS = new Set(["UAREN", "UAIZM", "UAUST", "ROSUL", "ROSULINE"]);

/**
 * UA-CREDIT ports (X23.7) — the set that proves WILLINGNESS. X23's own
 * finding: every one of the 35 callers in twelve months called Reni, Izmail
 * or Ust-Dunaysk — NOT one deep-sea port. Sulina is Romanian territory: a
 * vessel at the roads is waiting FOR the river (strong signal, and it earns
 * the Danube-system ring/trajectory above), but it is NOT a Ukrainian call,
 * and it must never earn the +100/+60 willingness credit or pass the X16.6a
 * gate as "prior UA call on record".
 */
export const UA_CREDIT_PORTS = new Set(["UAREN", "UAIZM", "UAUST"]);

/** The Danube corridor: RO/MD river berths that are the TRADE AREA (trajectory
 *  danube_system, rings' danube checks) but never UA CREDIT (X23.7). One set,
 *  exported — a local copy in the registry would drift (verify round N6). */
export const DANUBE_CORRIDOR_PORTS = new Set(["ROGAL", "ROBRA", "ROTUL", "MDGIU"]);

/** Black Sea / Marmara basin ports the cascade treats as Ring 2 territory
 *  (by routing-artifact code; free-text areas resolve upstream). */
export const BLACK_SEA_MARMARA_PORTS = new Set(["ROCND", "UAODS", "UAYUZ", "UAMPW", "UABER", "RUNVS", "BGVAR", "TRIST", "TRAMB", "TRHAY", "TRTEK"]);

/** The named risk-destination list for X16.6a (UA + RU today). KEYED, never
 *  a threshold — extending it is a code decision, not a config one. */
export const RISK_DESTINATION_CLASSES = new Set(["UA", "RU"]);

export type Ring = 0 | 1 | 2 | 3 | 4;

export interface RingInput {
  /** where she is now (port code if at anchor, else basin text) */
  currentPort: string | null;
  currentBasin: string | null;
  /** ladder state from X14.3, plus X14.2b's self-declared open signal */
  state: "discharging" | "open" | "departed_ballast" | "underway" | "unknown" | "open_signal";
  /** the X14.2b marker label when the vessel broadcasts one on ANY state —
   *  a dwelt-open or discharging broadcaster never ranks cold either */
  open_marker?: string | null;
  /** AIS destination (resolved code or text), when known */
  destination: string | null;
  /** ballast distance to the target load area, nm, when computed */
  ballastNm: number | null;
  /** the vessel's last call to the risk-destination class, if the ledger has one */
  lastRiskCallAt: string | null;
  now: Date;
}

export interface RingAssignment {
  ring: Ring;
  reason: string;
  /** X14.2b: the ring came from the self-declared-open lift, not the basin
   *  cascade — the shortlist and the wave logic read the distinction */
  via_open_marker?: boolean;
}

/** Floored at 0: a future call is skew, not recency (same clamp as X23). */
const daysSince = (iso: string, now: Date): number => {
  const d = (now.getTime() - Date.parse(iso)) / 86_400_000;
  // a future call is skew, not recency — beyond every tier
  return d < 0 ? Infinity : d;
};

/** Free-text Danube names → codes. Evidence payloads and AIS destinations
 *  state the beachhead ports as TEXT ("Izmail", "Sulina roads") — matchPortCode
 *  cannot help (the routing artifact carries no river ports; they are fixed
 *  segments, X13.4), so without this every text-stated Danube port sorts cold. */
const DANUBE_TEXT_TO_CODE: Record<string, string> = {
  reni: "UAREN",
  izmail: "UAIZM", ismail: "UAIZM",
  "ust-dunaysk": "UAUST", "ust-dunaisk": "UAUST", "ust dunaysk": "UAUST", kiliia: "UAUST", kiliya: "UAUST", kilia: "UAUST",
  sulina: "ROSUL", "sulina roads": "ROSULINE", "sulina roadstead": "ROSULINE", "sulina anchorage": "ROSULINE",
  // X23.7 corridor: Danube-correlated RO/MD berths (never UA credit, but
  // trajectory "danube_system" — a ballaster here is coming TO the trade)
  galati: "ROGAL", "galati romania": "ROGAL", braila: "ROBRA", tulcea: "ROTUL",
  giurgiulesti: "MDGIU", "md giu": "MDGIU", giurgiulest: "MDGIU",
};

/** A code passes through (case-normalized); known free text maps; anything
 *  else stays uppercased text — the basin checks downstream still apply.
 *  EXPORTED for trajectory resolution (X23: "SULINA"/"GALATI" text must
 *  resolve before any strike decision). */
export const danubeCode = (s: string | null): string | null => {
  if (!s) return null;
  const up = s.trim().toUpperCase();
  if (DANUBE_SYSTEM_PORTS.has(up) || riverSegment(up) != null) return up;
  return DANUBE_TEXT_TO_CODE[s.trim().toLowerCase()] ?? up;
};

export function assignRing(v: RingInput): RingAssignment {
  // Port codes are matched case-insensitively — callers pass both routing
  // codes (UAREN) and free text that was uppercased upstream or not.
  const cur = danubeCode(v.currentPort);
  const dest = danubeCode(v.destination);
  const danubeHere =
    (cur != null && (DANUBE_SYSTEM_PORTS.has(cur) || DANUBE_CORRIDOR_PORTS.has(cur) || riverSegment(cur) != null));
  const danubeBound =
    dest != null && (DANUBE_SYSTEM_PORTS.has(dest) || DANUBE_CORRIDOR_PORTS.has(dest) || riverSegment(dest) != null);

  // Ring 1 first — a vessel ALREADY COMING to the system outranks one sitting
  if (danubeBound && (v.state === "underway" || v.state === "departed_ballast")) {
    return { ring: 1, reason: `inbound to ${v.destination} — willingness proven by the voyage itself; opens_in from ETA + discharge pace` };
  }
  // departed_ballast inside the system is an in-system ballaster — she left a
  // Danube berth in ballast, which is the strongest idle signal there is.
  if (danubeHere && (v.state === "open" || v.state === "discharging" || v.state === "departed_ballast" || v.state === "unknown")) {
    return { ring: 0, reason: `in the UA Danube system at ${v.currentPort}, ${v.state === "open" ? "idle/open" : v.state} — loadable in days, willingness proven by presence` };
  }
  if (danubeBound) {
    // inbound but not provably underway — still Ring 1 on the destination
    return { ring: 1, reason: `destination ${v.destination} set — willingness proven by the voyage itself` };
  }

  const basin = (v.currentBasin ?? "").toLowerCase();
  const inBlackSea = basin.includes("black") || basin.includes("marmara") || basin.includes("azov") ||
    (cur != null && BLACK_SEA_MARMARA_PORTS.has(cur));
  // X14.2b FIRST among the basin tiers: a self-declared open vessel is lifted
  // out of the cold bucket into willingness-unknown-but-OPEN ranking —
  // open-now beats corridor-proven-but-employed for immediate stems. A
  // stronger ring (0/1) has already claimed her above if she earned one; the
  // basin, when known, rides the reason — the shortlist shows both facts.
  // The lift reads the marker on ANY state: a dwelt-open or discharging
  // broadcaster never ranks cold either (more evidence must never rank colder).
  if (v.state === "open_signal" || v.open_marker != null) {
    const where = inBlackSea ? " in the Black Sea / Marmara basin" : v.currentBasin ? ` in ${v.currentBasin}` : "";
    return {
      ring: 2,
      via_open_marker: true,
      reason: `self-declared open${where} — broadcasting "${v.open_marker ?? "TO ORDER"}" (X14.2b); willingness unknown, availability explicit; the shortlist shows both facts separately`,
    };
  }
  if (inBlackSea && (v.state === "open" || v.state === "departed_ballast" || v.state === "discharging" || v.state === "unknown")) {
    const recency = v.lastRiskCallAt ? `last UA call ${Math.round(daysSince(v.lastRiskCallAt, v.now))} d ago` : "no UA call on record";
    return { ring: 2, reason: `${v.currentBasin ?? v.currentPort}, ${v.state} — 1–3 day ballast; ${recency}` };
  }

  const inEastMed = basin.includes("east med") || basin.includes("e med") || basin.includes("levant") || basin.includes("aegean");
  if (inEastMed && v.state !== "underway") {
    return { ring: 3, reason: `East Med, ${v.state} — 3–6 day ballast; willingness from history only` };
  }

  return { ring: 4, reason: "cold list — fit only, no willingness evidence" };
}

/** Recency tier INSIDE ring 2 (≤30 d > ≤60 d > older > never). */
export function uaCallRecencyTier(lastCallAt: string | null, now: Date): "recent_30" | "recent_60" | "older" | "never" {
  if (!lastCallAt) return "never";
  const d = daysSince(lastCallAt, now);
  return d <= 30 ? "recent_30" : d <= 60 ? "recent_60" : "older";
}

export interface RiskGateResult {
  verdict: "pass" | "would_need_converting" | "no_data";
  reason: string;
}

/**
 * X16.6a: the risky-destination willingness gate. Only ever called for
 * destinations on RISK_DESTINATION_CLASSES — the caller's contract; this
 * function REFUSES to answer for anything else, by construction.
 */
export function riskDestinationGate(destinationClass: string, lastRiskCallAt: string | null, historyWindowDays: number | null): RiskGateResult {
  if (!RISK_DESTINATION_CLASSES.has(destinationClass.toUpperCase())) {
    // HARD SCOPE RULE: the gate must never become a general familiarity filter
    return { verdict: "pass", reason: `${destinationClass} is not on the named risk list — the gate does not apply (and never generalizes)` };
  }
  if (lastRiskCallAt) return { verdict: "pass", reason: `prior ${destinationClass} call on record (${lastRiskCallAt.slice(0, 10)})` };
  if (historyWindowDays == null) {
    return { verdict: "no_data", reason: `no call history on record — "no data ≠ never called"; flagged, not excluded, until the backfill covers the window` };
  }
  return { verdict: "would_need_converting", reason: `no ${destinationClass} call in ${historyWindowDays} d of history — operators who don't do this trade decided it at company level; listed separately, never silently dropped` };
}
