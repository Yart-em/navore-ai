/**
 * X42.18(b) — the deterministic fallback router. A planner failure must not
 * zero out all 28 capabilities: when the planner ladder is exhausted, this
 * keyword/entity router (NO LLM) fires the one obvious capability so the
 * turn still sources SOMETHING. Plan reuse (X20.2) stays the first resort;
 * this router is the floor — memory-only only when no rule matches.
 *
 * Every rule is deliberately narrow: a router that guesses is worse than the
 * degrade it exists to soften. Unextractable required args (a laycan window
 * is never invented) route to the read-class floor instead of the engine.
 */

import { matchPortCode } from "@/lib/engine/matching/candidates";
import type { RetrievalPlanT } from "./planner";

export interface FallbackRoute {
  ask_type: RetrievalPlanT["ask_type"];
  calls: { capability: string; args: Record<string, unknown>; why: string }[];
  /** which deterministic rule fired — carried into the plan outcome payload */
  rule: string;
}

/** Vessel-class words a desk actually types → the registry's class strings. */
const CLASS_WORDS: [RegExp, string][] = [
  [/\b(supra(?:max)?|ultramax)s?\b/i, "supramax"],
  [/\bhandy(?:size|max)?\b/i, "handysize"],
  [/\bpanamax|kamsarmax|post-?panamax\b/i, "panamax"],
  [/\bcoasters?\b|sea-?river\b/i, "coaster"],
  [/\bcapesize|cape\b/i, "capesize"],
  [/\bafra(?:max)?|suezmax|vlcc\b/i, "tanker"],
];

/** "mv X", "m/t X", "vessel X" → the vessel's name, when clearly marked.
 *  Vessel names are uppercase-ish tokens (1-4 of them); a following lowercase
 *  word ("dwt", "open") ends the name. */
function vesselNameOf(text: string): string | null {
  const m = text.match(/\b(?:m\/v|mv|m\/t|mts?|vessel)\s+([A-Z][A-Za-z0-9'-]*(?:\s+[A-Z][A-Za-z0-9'-]*){0,3})/i);
  if (!m) return null;
  const name = m[1].trim().replace(/[.,;:!?]+$/, "");
  return name.length >= 2 ? name : null;
}

/** Sliding 1–3 word windows through matchPortCode — only artifact-backed
 *  ports resolve, never a guess. Order of appearance preserved. */
function portsOf(text: string): string[] {
  const words = text.replace(/[(),;]/g, " ").split(/\s+/).filter(Boolean);
  const found: string[] = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = Math.min(3, words.length - i); n >= 1; n--) {
      const code = matchPortCode(words.slice(i, i + n).join(" "));
      if (code && !found.includes(code)) { found.push(code); i += n - 1; break; }
    }
  }
  return found;
}

/** "50,000 mt", "30k mt", "55000 metric tons" → a number, or null. */
function qtyOf(text: string): number | null {
  const m = text.match(/\b(\d{1,3}(?:[,.]\d{3})+|\d{4,6})\s*(?:k\s*)?(?:mt|m\/t|metric tons?|tons?|tdw|dwt)\b/i);
  if (!m) return null;
  let n = Number(m[1].replace(/[,.](?=\d{3}\b)/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  if (/\d\s*k\s*(?:mt|m\/t|metric|tons?)/i.test(m[0]) && n < 1000) n *= 1000;
  return n;
}

export function fallbackRoute(message: string): FallbackRoute | null {
  const text = message.trim();
  if (text.length < 3) return null;
  const why = "deterministic fallback router (X42.18b) — the planner ladder was exhausted; the one obvious capability fires";

  const imoM = text.match(/\b(\d{7})\b/);
  const imo = imoM ? Number(imoM[1]) : null;
  const reachAsk = /who can show|who can reach|reach(able)? (the )?(owner|operator)|who owns|who'?s the (owner|operator|manager)|owner of|operator of|contact for|who to (call|contact)/i.test(text);

  // "who can show" → regulatory_reachability
  if (reachAsk && imo) {
    return {
      ask_type: "counterparty_history", rule: "imo + reachability phrasing",
      calls: [{ capability: "regulatory_reachability", args: { imo }, why }],
    };
  }
  if (imo) {
    // vessel name/IMO → vessel_lookup + tonnage_search (the SOW's mapping,
    // verbatim): the lookup resolves the hull, the board read shows its lane
    return {
      ask_type: "tonnage_screening", rule: "bare IMO",
      calls: [
        { capability: "vessel_lookup", args: { imo }, why },
        { capability: "tonnage_search", args: { limit: 15 }, why },
      ],
    };
  }

  const vesselName = vesselNameOf(text);
  if (reachAsk && vesselName) {
    return {
      ask_type: "counterparty_history", rule: "vessel name + reachability phrasing",
      calls: [{ capability: "vessel_lookup", args: { name: vesselName }, why }],
    };
  }
  if (vesselName && /\b(open|opening|free|prompt|available)\b/i.test(text)) {
    // a tonnage order ("MV X 55k open Jorf Lasfar") → the inverse funnel
    const dwt = qtyOf(text);
    const ports = portsOf(text);
    return {
      ask_type: "match_run", rule: "vessel order (name + open)",
      calls: [{
        capability: "run_cargo_matching",
        args: { vessel_name: vesselName, ...(dwt ? { dwt } : {}), ...(ports[0] ? { open_port: ports[0] } : {}) },
        why,
      }],
    };
  }

  const qty = qtyOf(text);
  const ports = portsOf(text);
  const cls = CLASS_WORDS.find(([re]) => re.test(text));
  const cargoAsk = /\b(cargo|order|stem|grain|fert|clinker|coal|wheat|corn|soy|sugar|laycan|lay\/can)\b/i.test(text) || (qty != null && ports.length >= 2);

  if (cargoAsk && qty != null && ports.length >= 1) {
    // cargo-shaped — the engine needs a laycan window and the router never
    // invents dates, so the floor is the read-class board scoped to the lane
    return {
      ask_type: "tonnage_screening", rule: "cargo order (qty + port), dates not router-extractable",
      calls: [{
        capability: "tonnage_search",
        args: { area: ports[0], dwt_min: Math.round(qty * 0.6), dwt_max: Math.round(qty * 1.5), limit: 15 },
        why,
      }],
    };
  }
  if (cls) {
    // "any supras from turkey med to djib" — class + lane words, no numbers
    return {
      ask_type: "tonnage_screening", rule: "vessel-class phrasing",
      calls: [{
        capability: "tonnage_search",
        args: { vessel_class: cls[1], ...(ports[0] ? { area: ports[0] } : {}), limit: 15 },
        why,
      }],
    };
  }
  return null;
}
