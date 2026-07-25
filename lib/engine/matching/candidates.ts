/**
 * Candidate assembly + enrichment for the matching funnel (SOW F4).
 *
 * Candidates come from the tenant's corroborated open-tonnage facets (never
 * raw messages), enriched from the reference plane: registry joins for
 * sanctions status and the fixture ledger for our own history with the vessel.
 * Port text is matched against the routing artifact's port table by exact
 * normalized name — no fuzzy guessing; an unmatched position stays
 * unverifiable (the funnel keeps it, flagged).
 */

import { knownPorts } from "@/lib/engine/routing";
import type { TonnageCandidate } from "./funnel";

export interface OpenTonnageRow {
  imo: number | null;
  vessel_name: string | null;
  dwt: number | null;
  vessel_class: string | null;
  current_score: number;
  last_seen_at: string;
}

export interface EvidencePayload {
  load_port?: string | null;
  subject?: string | null;
  laycan_from?: string | null;
}

// ---- port text → UN/LOCODE, exact normalized match only --------------------

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

let portByName: Map<string, string> | null = null;
function nameIndex(): Map<string, string> {
  if (!portByName) {
    portByName = new Map();
    for (const p of knownPorts()) {
      const key = norm(p.name);
      const prev = portByName.get(key);
      if (prev && prev !== p.code) {
        portByName.delete(key); // ambiguous name — neither wins, never a guess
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
  const t = norm(portText).replace(/^port of /, "");
  const idx = nameIndex();
  const direct = idx.get(t);
  if (direct) return direct;
  // "santos brazil" → drop the last token; "up river santos" → drop the first
  const tokens = t.split(" ");
  if (tokens.length > 1) {
    const dropLast = idx.get(tokens.slice(0, -1).join(" "));
    if (dropLast) return dropLast;
    const dropFirst = idx.get(tokens.slice(1).join(" "));
    if (dropFirst) return dropFirst;
  }
  return null;
}

/** Facet row + latest evidence payload → funnel candidate. */
export function toCandidate(
  row: OpenTonnageRow,
  latest: EvidencePayload | null,
  registry: { built_year?: number | null; draft_m?: number | null; geared?: boolean | null; grain_fitted?: boolean | null } | null,
): TonnageCandidate {
  return {
    imo: row.imo ?? undefined,
    name: row.vessel_name ?? latest?.subject ?? "unknown",
    dwt: row.dwt ?? 0,
    built_year: registry?.built_year ?? undefined,
    draft_m: registry?.draft_m ?? undefined,
    geared: registry?.geared ?? undefined,
    grain_fitted: registry?.grain_fitted ?? undefined,
    open_port: matchPortCode(latest?.load_port) ?? undefined,
    open_date: row.last_seen_at?.slice(0, 10),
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
