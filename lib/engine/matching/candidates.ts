/**
 * Candidate assembly + enrichment for the matching funnel (SOW F4).
 *
 * Candidates come from the tenant's corroborated open-tonnage facets (never
 * raw messages), enriched from the reference plane: registry joins for
 * sanctions status and the fixture ledger for our own history with the vessel.
 * Port text is matched by exact normalized name against the DEMOTED artifact
 * port table (artifact-port-baseline.ts — X55.10: the gazetteer `ports` table
 * is canonical identity, resolvePlace carries it; this sync index is the
 * code-alias layer for stored artifact-era codes and desk spellings) — no
 * fuzzy guessing; an unmatched position stays unverifiable (the funnel keeps
 * it, flagged).
 */

import { knownPorts } from "@/lib/engine/routing";
import { RIVER_SEGMENTS } from "@/lib/engine/routing/river-segments";
import { ARTIFACT_PORT_BASELINE } from "./artifact-port-baseline";
import { resolvePositionText } from "./ranges";
import type { GazetteerIndex } from "./gazetteer";
import type { TonnageCandidate } from "./funnel";

export interface OpenTonnageRow {
  imo: number | null;
  vessel_name: string | null;
  dwt: number | null;
  vessel_class: string | null;
  current_score: number;
  last_seen_at: string;
  /** X42.11(c): the facet's identity key — a name-keyed facet carries its
   *  name here ("name:<normalized>") when the vessels join leaves
   *  vessel_name NULL. */
  subject_key?: string | null;
}

export interface EvidencePayload {
  load_port?: string | null;
  subject?: string | null;
  laycan_from?: string | null;
}

// ---- port text → UN/LOCODE, exact normalized match only --------------------

// Diacritics fold (Constanța→constanta, Gdańsk→gdansk): AIS destinations and
// evidence payloads carry the LOCAL spelling, the artifact the ASCII one —
// without the fold the correct spelling is the one that never matches.
const norm = (s: string): string =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

let portByName: Map<string, string> | null = null;
const poisonedNames = new Set<string>(); // 3+ ports share a name — it must never come back (never a guess)
function nameIndex(): Map<string, string> {
  if (!portByName) {
    portByName = new Map();
    // River segments are FIXED TARIFFED SEGMENTS (X13.4), not gridded ports —
    // but their NAMES must resolve to codes everywhere a port text is matched,
    // or the whole river chain (X19 draft binding included) silently
    // bypasses on the beachhead's own ports (bounty HIGH: "Izmail" matched
    // nothing and the Sulina bar never bound).
    for (const s of RIVER_SEGMENTS) {
      portByName.set(norm(s.name), s.code);
      // "Ust-Dunaysk/Kiliia" carries a slash — both halves resolve too
      for (const part of s.name.split("/")) {
        const key = norm(part);
        if (key && !portByName.has(key)) portByName.set(key, s.code);
      }
    }
    // X55.10: the name index rides the DEMOTED baseline (the artifact's port
    // table as static code-alias data), never the live routing artifact —
    // identity questions are the gazetteer's; the artifact answers only
    // routability (isRoutingPortCode below).
    for (const p of ARTIFACT_PORT_BASELINE) {
      const key = norm(p.name);
      if (poisonedNames.has(key)) continue;
      const prev = portByName.get(key);
      if (prev && prev !== p.code) {
        portByName.delete(key); // ambiguous name — neither wins, never a guess
        poisonedNames.add(key);
      } else {
        portByName.set(key, p.code);
      }
    }
  }
  return portByName;
}

/** Free-text port → UN/LOCODE, or null when not exactly identifiable. */
export function matchPortCode(portText: string | null | undefined): string | null {
  if (!portText) return null;
  // An already-resolved UN/LOCODE is an exact identity, not free text: the
  // index maps NAMES, so "SGSIN" (a code the artifact carries) used to miss
  // and return null while "singapore" resolved — the AIS lane feeds
  // dest_port_code FIRST, so every vendor-coded destination lost its
  // geography and rode into the ranking with no open port, no free date and
  // no breakeven. Codes are checked first, exact, never a guess (verified:
  // zero name/code collisions across the artifact's 178 ports).
  const asCode = portText.trim().toUpperCase().replace(/\s+/g, ""); // X42.34: "BD CGP" lost Chittagong to a SPACE — code checks are whitespace-tolerant
  if (isRoutingPortCode(asCode)) return asCode;
  const t = norm(portText).replace(/^port of /, "");
  const idx = nameIndex();
  const direct = idx.get(t);
  if (direct) return direct;
  // "santos brazil" → drop the last token; "up river santos" → drop the first.
  // When BOTH truncations hit and DIFFER ("santos rotterdam"), the text names
  // two ports — the honest answer is null, never an order-dependent guess.
  const tokens = t.split(" ");
  if (tokens.length > 1) {
    const dropLast = idx.get(tokens.slice(0, -1).join(" ")) ?? null;
    const dropFirst = idx.get(tokens.slice(1).join(" ")) ?? null;
    if (dropLast && dropFirst && dropLast !== dropFirst) return null;
    return dropLast ?? dropFirst;
  }
  return null;
}

/** Facet row + latest evidence payload → funnel candidate. The gazetteer
 *  index (X55.10) resolves RANGE text to its gazetteer member set — without
 *  it a range stays unverifiable upstream, never decided by the artifact. */
export function toCandidate(
  row: OpenTonnageRow,
  latest: EvidencePayload | null,
  registry: { built_year?: number | null; draft_m?: number | null; summer_draft_m?: number | null; geared?: boolean | null; grain_fitted?: boolean | null } | null,
  gaz?: GazetteerIndex | null,
): TonnageCandidate {
  // X2.6: the open position may be a port OR an area ("Skaw-Passero", "ECSA").
  const position = resolvePositionText(latest?.load_port, matchPortCode, gaz);
  // X2.2: the open date is the EXTRACTED open/ETA date (laycan_from in the
  // payload — previously declared and unused); last_seen_at is only the
  // fallback and is flagged "assumed" so nobody mistakes the day the email
  // arrived for the day the vessel opens.
  const extractedOpen = latest?.laycan_from?.slice(0, 10);
  return {
    imo: row.imo ?? undefined,
    name: row.vessel_name ?? latest?.subject ?? "unknown",
    dwt: row.dwt ?? null, // X2.1: unknown stays unknown — never coerced to 0
    vessel_class: row.vessel_class ?? undefined,
    built_year: registry?.built_year ?? undefined,
    // the registry's only draft column is summer_draft_m (0054); draft_m is
    // the legacy name. Either drives the river-cap check; neither is guessed.
    // X52.9.1 (X47.B.16): every value in summer_draft_m is the AIS-OBSERVED
    // max draught, not a registry summer draft — 0124's vessel_draught_observed
    // view exposes it under the honest name (draught_max_observed_m), and the
    // estimate intake flags a basis priced on it ASSUMED.
    draft_m: registry?.summer_draft_m ?? registry?.draft_m ?? undefined,
    geared: registry?.geared ?? undefined,
    grain_fitted: registry?.grain_fitted ?? undefined,
    open_port: position?.kind === "port" ? position.code : undefined,
    open_ports: position?.kind === "range" ? position.codes : undefined,
    // X55.10: gazetteer member coordinates ride the range — the funnel's
    // coordinate-snap prices members the baked graph never heard (X42.33n)
    ...(position?.kind === "range" ? { open_member_coords: position.memberCoords } : {}),
    open_position_kind: position?.kind,
    open_date: extractedOpen ?? row.last_seen_at?.slice(0, 10),
    open_date_source: extractedOpen ? "sourced" : "assumed",
    confidence: row.current_score,
  };
}

export interface Enrichment {
  sanctions_status: string;
  sanctions_checked_at: string | null;
  fixture_history: number;
  vessel_class: string | null;
}

/** Reference-plane enrichment for one survivor (deterministic joins only). */
export function enrichCandidate(
  registry: { sanctions_status?: string | null; sanctions_checked_at?: string | null; vessel_class?: string | null } | null,
  fixtureCount: number,
): Enrichment {
  return {
    sanctions_status: registry?.sanctions_status ?? "unknown",
    sanctions_checked_at: registry?.sanctions_checked_at ?? null,
    fixture_history: fixtureCount,
    vessel_class: registry?.vessel_class ?? null,
  };
}

let codeSet: Set<string> | null = null;
/** Is this a routing-artifact port CODE (TRISK ✓, garbled text ✗)? The strike
 *  rules ask "did the destination RESOLVE" — a code answer, not a name one.
 *  X55.10: this is the artifact's ONE surviving job — ROUTABILITY (baked graph
 *  membership), never identity; names, coordinates and range membership are
 *  the gazetteer's (resolvePlace, gazetteer.ts, ranges.ts). */
export function isRoutingPortCode(code: string | null | undefined): boolean {
  if (!code) return false;
  if (!codeSet) codeSet = new Set(knownPorts().map((p) => p.code));
  return codeSet.has(code);
}
