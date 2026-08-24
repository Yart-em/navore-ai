/**
 * Range/area port grammar (Market-Execution-SOW X2.6): "Continent",
 * "Skaw–Passero", "USG", "ECSA", "WCI"… are MEMBERSHIP claims over port sets,
 * not port names — an "open Skaw–Passero" position must match Rotterdam
 * without anyone hard-coding that pair. Membership was once decided by
 * lat/lon boxes over the routing artifact's 178-port table; X55.10 (X47.E2
 * wins) moves it to the GAZETTEER `ports` table — the artifact is demoted to
 * the static code-alias baseline (artifact-port-baseline.ts) and keeps one
 * job: routability. The boxes still decide; only the port pool they classify
 * changed (and they stay deliberately coarse — not a geography engine).
 *
 * The member SET never shrinks silently: every baseline (baked-artifact)
 * member inside the boxes is audited against the gazetteer set — known under
 * the same code (a member), known under another code at the same point (a
 * member, the artifact code riding as an ALIAS for stored-code matching), or
 * not known at all (NAMED in `unknown`/`note`, never dropped quietly).
 *
 * A range position is less precise than a port: the funnel prices it from the
 * NEAREST member (best case, kept + flagged "nearest-member assumption"),
 * never drops it, and never invents a point in the middle of the range.
 * Adding a range = one entry here plus a golden case. Unresolvable free text
 * stays kept-and-flagged upstream.
 */

import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import { ARTIFACT_PORT_BASELINE } from "./artifact-port-baseline";
import { loadGazetteer, type GazetteerIndex, type GazetteerPoint, type GazetteerReader } from "./gazetteer";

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

/** One member of a range — gazetteer identity, coordinates carried (the
 *  router's coordinate-snap prices members the baked graph never heard). */
export interface RangeMember {
  code: string;
  name: string | null;
  lat: number;
  lon: number;
}

export interface RangeMembership {
  range: PortRange;
  /** the members' gazetteer UN/LOCODEs, sorted — the membership truth */
  codes: string[];
  members: RangeMember[];
  /** member code → coordinates (pricing reads the snap through this) */
  memberCoords: Record<string, { lat: number; lon: number }>;
  /** artifact-era code → member unlocode, where the gazetteer keys the same
   *  port differently (E2's UAREN/UARNI class), derived by POSITION */
  aliases: Record<string, string>;
  /** codes ∪ alias keys, sorted — the set to MATCH stored codes against
   *  (facets and port_calls rows written in the artifact era) */
  matchCodes: string[];
  /** baseline members the gazetteer does not know — NAMED, never dropped */
  unknown: { code: string; name: string }[];
  note: string | null;
}

/** The alias join: a baseline port and a gazetteer row this close are the
 *  same place — port reference points drift by metres between sources, never
 *  by miles. Deterministic: nearest wins, ties break by code. */
export const ALIAS_JOIN_NM = 5;

const inBoxes = (boxes: Box[], lat: number, lon: number): boolean =>
  boxes.some((b) => lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax);

/**
 * Range membership over a gazetteer index (the pure core — tests drive it
 * with gazetteerIndexOf fakes; production gets the index from loadGazetteer).
 * Members are the gazetteer's coord-carrying rows inside the boxes; the
 * frozen artifact baseline is consulted ONLY to audit the set (anti-shrink +
 * aliases), never to answer membership.
 */
export function rangeMembershipOf(range: PortRange, gaz: GazetteerIndex): RangeMembership {
  const members = gaz.withCoords
    .filter((p) => inBoxes(range.boxes, p.lat, p.lon))
    .sort((a, b) => a.code.localeCompare(b.code));
  const memberByCode = new Map(members.map((m) => [m.code, m]));
  const aliases: Record<string, string> = {};
  const unknown: { code: string; name: string }[] = [];
  for (const b of ARTIFACT_PORT_BASELINE) {
    if (!inBoxes(range.boxes, b.lat, b.lon)) continue; // not this range's baseline member
    if (memberByCode.has(b.code)) continue; // the gazetteer knows it AS this code — a direct member
    // the E2 split-code class: the gazetteer keys the same place differently
    let best: GazetteerPoint | null = null;
    let bestNm = ALIAS_JOIN_NM;
    for (const m of members) {
      const nm = greatCircleNm([b.lat, b.lon], [m.lat, m.lon]);
      if (nm <= bestNm && (best == null || nm < bestNm || (nm === bestNm && m.code < best.code))) {
        best = m;
        bestNm = nm;
      }
    }
    if (best) aliases[b.code] = best.code;
    else unknown.push({ code: b.code, name: b.name });
  }
  const codes = members.map((m) => m.code);
  const matchCodes = [...new Set([...codes, ...Object.keys(aliases)])].sort();
  const note = unknown.length
    ? `${range.key}: ${unknown.length} baseline member(s) the gazetteer does not know — ${unknown
        .map((u) => `${u.code} (${u.name})`)
        .join(", ")} — named, never silently absent (X55.10)`
    : null;
  return {
    range,
    codes,
    members,
    memberCoords: Object.fromEntries(members.map((m) => [m.code, { lat: m.lat, lon: m.lon }])),
    aliases,
    matchCodes,
    unknown,
    note,
  };
}

/** The canonical membership read: the gazetteer `ports` table decides. */
export async function rangeMembership(db: GazetteerReader, range: PortRange): Promise<RangeMembership> {
  return rangeMembershipOf(range, await loadGazetteer(db));
}

/**
 * One resolver for position text: a named range (member port codes), a single
 * port, or null — unresolvable text is kept-and-flagged upstream, never
 * guessed here. The range rung needs the gazetteer index (X55.10); without it
 * a range text resolves to null (the unverifiable path names it upstream),
 * never to the demoted artifact.
 */
export function resolvePositionText(
  text: string | null | undefined,
  matchPort: (t: string | null | undefined) => string | null,
  gaz?: GazetteerIndex | null,
): { kind: "range"; range: PortRange; codes: string[]; memberCoords: Record<string, { lat: number; lon: number }>; note: string | null } | { kind: "port"; code: string } | null {
  const range = matchRange(text);
  if (range) {
    if (!gaz) return null; // membership is the gazetteer's now — cold index, no answer (never the artifact)
    const m = rangeMembershipOf(range, gaz);
    if (m.codes.length) return { kind: "range", range, codes: m.codes, memberCoords: m.memberCoords, note: m.note };
    return null; // a range with zero members in the gazetteer is a curation bug — loud, not guessed
  }
  const code = matchPort(text);
  return code ? { kind: "port", code } : null;
}
