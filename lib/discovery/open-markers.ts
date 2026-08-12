/**
 * X14.2b — destination-text OPEN MARKERS (2026-07-29, crystallized from the
 * live PHRYGIA case per X18.4: known insight → deterministic layer, never
 * left to the investigation tier).
 *
 * An AIS destination free-text carrying "TO ORDER"-class strings is an
 * explicit SELF-DECLARED OPEN signal — the strongest non-verbal
 * advertisement a vessel makes. It classifies as `open_signal` in the state
 * ladder regardless of corridor evidence, lifting the vessel out of the cold
 * bucket into willingness-unknown-but-OPEN ranking. Without this rule a
 * literally-open vessel broadcasting her openness sinks to Wave 3 unseen —
 * the live near-miss that produced this section.
 *
 * The list is a CURATED, GROWING dictionary (like port ranges): variants,
 * misspellings and non-English equivalents accrue as they are met — every
 * entry cites the vessel/date it was learned from. Matching is deliberately
 * phrase-anchored: a bare "ORDER" substring would misfire on port names.
 */

export interface OpenMarker {
  pattern: RegExp;
  /** the canonical label reported downstream */
  label: string;
  /** provenance: vessel + date the variant was learned from */
  learnedFrom: string;
}

export const OPEN_MARKERS: OpenMarker[] = [
  {
    pattern: /\bto[\s_-]?orders?\b/i,
    label: "TO ORDER",
    learnedFrom: "PHRYGIA, live Danube screening 2026-07-29 — the X14.2b origin case: ballast + destination 'TOORDER', invisible to every corridor rule",
  },
  {
    pattern: /\bfor[\s_-]?orders?\b/i,
    label: "FOR ORDERS",
    learnedFrom: "dictionary seed 2026-07-29 (standard AIS broadcast phrasing); pre-existing as a no-destination guard since the X14.3 ladder",
  },
  {
    pattern: /\bawait(?:ing)?[\s_-]?orders?\b/i,
    label: "AWAITING ORDERS",
    learnedFrom: "dictionary seed 2026-07-29",
  },
  {
    // WHOLE-TEXT only — a bare "ORDER" substring would misfire on port names
    // (the dictionary's phrase-anchor rule); the entire destination broadcast
    // being exactly "ORDER" is the same self-declared open signal, spelt down.
    pattern: /^\s*orders?\s*$/i,
    label: "ORDER",
    learnedFrom: "live Novo/Bizerte run a966840e (2026-08-11) — X46.3: bare 'ORDER' AIS destinations quarantined as unresolved_discharge_port when the vessel was declaring herself open",
  },
];

/** The matched marker label, or null — null means "no self-declared open
 *  signal", never "closed". */
export function matchOpenMarker(destinationText: string | null | undefined): string | null {
  if (!destinationText || !destinationText.trim()) return null;
  for (const m of OPEN_MARKERS) if (m.pattern.test(destinationText)) return m.label;
  return null;
}
