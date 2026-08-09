/**
 * Range/area port grammar (Market-Execution-SOW X2.6): "Continent",
 * "Skaw–Passero", "USG", "ECSA", "WCI"… are MEMBERSHIP claims over port sets,
 * not port names — an "open Skaw–Passero" position must match Rotterdam
 * without anyone hard-coding that pair. Membership is decided by lat/lon
 * boxes over the routing artifact's port table (curated, deterministic,
 * testable), never by fuzzy name matching.
 *
 * A range position is less precise than a port: the funnel prices it from the
 * NEAREST member (best case, kept + flagged "nearest-member assumption"),
 * never drops it, and never invents a point in the middle of the range.
 *
 * Boxes are deliberately coarse — they classify ports the artifact already
 * carries; they are not a geography engine. Adding a range = one entry here
 * plus a golden case. Unresolvable free text stays kept-and-flagged upstream.
 */

import { knownPorts } from "@/lib/engine/routing";

interface Box {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export interface PortRange {
  /** Canonical key, e.g. "skaw-passero". */
  key: string;
  /** Normalized aliases the market actually types. */
  aliases: string[];
  boxes: Box[];
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const PORT_RANGES: PortRange[] = [
  {
    // Skaw (57.7N 10.6E) → Cape Passero (36.7N 15.1E): the Baltic, North Sea,
    // Channel, Iberia and the Western Mediterranean west of Sicily.
    key: "skaw-passero",
    aliases: ["skaw passero", "skaw-passero", "skaw/passero", "skawpassero", "skaw cape passero"],
    boxes: [
      { latMin: 48, latMax: 71, lonMin: -11, lonMax: 31 }, // N Europe + Baltic
      { latMin: 36.5, latMax: 48, lonMin: -10, lonMax: 15.6 }, // Iberia + W Med to Passero
    ],
  },
  {
    // "Continent" in broker shorthand: N France (Le Havre) → Hamburg range.
    key: "continent",
    aliases: ["continent", "cont", "nwe", "north west europe", "le havre hamburg", "le havre-hamburg range"],
    boxes: [{ latMin: 48.5, latMax: 56.5, lonMin: -2, lonMax: 10.5 }],
  },
  {
    key: "usg",
    aliases: ["usg", "us gulf", "us gulf coast", "gulf coast", "usgc"],
    boxes: [{ latMin: 25, latMax: 31.5, lonMin: -98, lonMax: -82 }],
  },
  {
    key: "ecsa",
    aliases: ["ecsa", "east coast south america", "east coast of south america", "samer east coast"],
    boxes: [{ latMin: -40, latMax: 5, lonMin: -62, lonMax: -30 }],
  },
  {
    key: "wci",
    aliases: ["wci", "west coast india", "west coast of india", "india west coast"],
    boxes: [{ latMin: 8, latMax: 24, lonMin: 68, lonMax: 74 }],
  },
  {
    // The first live turn-trace: tonnage_search("Black Sea") fell through the
    // grammar and searched GLOBAL — the answer was headed "25 open vessels
    // (global)" for a Danube coaster ask. The basin this desk works most was
    // not in its own range grammar.
    key: "black_sea",
    aliases: ["black sea", "blacksea", "black-sea", "bsea", "blk sea", "sulina", "danube", "danube mouth", "west black sea"],
    boxes: [{ latMin: 40.9, latMax: 47.4, lonMin: 27.3, lonMax: 41.8 }],
  },
  {
    key: "east_med",
    aliases: ["east med", "eastern med", "east mediterranean", "eastern mediterranean", "emed"],
    boxes: [{ latMin: 30.5, latMax: 37.5, lonMin: 22, lonMax: 36.5 }],
  },
];

let rangeByAlias: Map<string, PortRange> | null = null;
function aliasIndex(): Map<string, PortRange> {
  if (!rangeByAlias) {
    rangeByAlias = new Map();
    for (const r of PORT_RANGES) for (const a of r.aliases) rangeByAlias.set(a, r);
  }
  return rangeByAlias;
}

/** Free text → the range it names, or null (the caller's port path still applies). */
export function matchRange(text: string | null | undefined): PortRange | null {
  if (!text) return null;
  return aliasIndex().get(norm(text)) ?? null;
}

/** UN/LOCODEs of the routing-artifact ports inside a range. */
export function rangeMemberPorts(range: PortRange): string[] {
  return knownPorts()
    .filter((p) =>
      range.boxes.some(
        (b) => p.lat >= b.latMin && p.lat <= b.latMax && p.lon >= b.lonMin && p.lon <= b.lonMax,
      ),
    )
    .map((p) => p.code)
    .sort();
}

/**
 * One resolver for position text: a named range (member port codes), a single
 * port, or null — unresolvable text is kept-and-flagged upstream, never
 * guessed here.
 */
export function resolvePositionText(
  text: string | null | undefined,
  matchPort: (t: string | null | undefined) => string | null,
): { kind: "range"; range: PortRange; codes: string[] } | { kind: "port"; code: string } | null {
  const range = matchRange(text);
  if (range) {
    const codes = rangeMemberPorts(range);
    if (codes.length) return { kind: "range", range, codes };
    return null; // a range with zero members in the artifact is a curation bug — loud, not guessed
  }
  const code = matchPort(text);
  return code ? { kind: "port", code } : null;
}
