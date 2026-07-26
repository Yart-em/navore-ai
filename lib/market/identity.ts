/**
 * Cross-tenant identity (Market-Execution-SOW X1.3): the same fixture heard
 * by five desks must become ONE market row with corroboration_n=5, not five
 * rows. Identity keys are exact-bucket strings; the merge policy is
 * deliberately conservative — UNDER-merging is the safe direction (two rows
 * where one would do), over-merging corrupts the record (one row that is
 * really two fixtures). A fuzzy near-miss pass can come later as a
 * comparator; it must never widen silently.
 *
 * Rate claims are NOT part of the key: conflicting rates for the same
 * fixture are both kept and flagged `disputed`, and the lower-confidence one
 * never aggregates into cells (X1.3). The rate-basis rule applies on the
 * shared plane too (§2.6a, X0): a basis-unknown rate is stored, shown with
 * its basis note, and never aggregated.
 */

import { normalizeName } from "@/lib/pipeline/normalize-name";

export interface VesselRef {
  imo: number | null;
  name?: string | null;
  dwt?: number | null;
}

/** 5,000-dwt identity bands (thousands, so 56732 → "55"). */
export function dwtIdentityBand(dwt: number | null | undefined): string | null {
  if (dwt == null || dwt <= 0) return null;
  return String(Math.floor(dwt / 5000) * 5);
}

/**
 * "imo:9123456" when the resolver linked one; otherwise name + dwt band —
 * never the raw name alone (two vessels share names; that is fix #15's whole
 * point and it applies cross-tenant too).
 */
export function vesselKey(v: VesselRef): string | null {
  if (v.imo != null) return `imo:${v.imo}`;
  const n = v.name ? normalizeName(v.name) : "";
  if (!n) return null;
  const band = dwtIdentityBand(v.dwt);
  return `name:${n}${band ? `:d${band}` : ""}`;
}

const leg = (load: string | null | undefined, disch: string | null | undefined): string | null => {
  if (!load || !disch) return null;
  return `${load.toUpperCase().trim()}→${disch.toUpperCase().trim()}`;
};

const day = (iso: string | null | undefined): string =>
  iso ? iso.slice(0, 10) : "?";

/** fixture: vessel × route × laycan-from (dates circulate verbatim in fixture reports). */
export function fixtureKey(input: {
  vessel: VesselRef;
  load: string | null;
  disch: string | null;
  laycan_from?: string | null;
}): string | null {
  const v = vesselKey(input.vessel);
  const r = leg(input.load, input.disch);
  if (!v || !r) return null;
  return `fx|${v}|${r}|${day(input.laycan_from)}`;
}

/** tonnage: vessel × open port/area × open date. */
export function tonnageKey(input: {
  vessel: VesselRef;
  open_port: string | null;
  open_date?: string | null;
}): string | null {
  const v = vesselKey(input.vessel);
  if (!v || !input.open_port) return null;
  return `tn|${v}|${input.open_port.toUpperCase().trim()}|${day(input.open_date)}`;
}

/** cargo: commodity × qty band × route × laycan-from. */
export function cargoKey(input: {
  commodity: string | null;
  qty_mt: number | null;
  load: string | null;
  disch: string | null;
  laycan_from?: string | null;
}): string | null {
  const r = leg(input.load, input.disch);
  if (!input.commodity || !r) return null;
  const qtyBand = input.qty_mt != null && input.qty_mt > 0 ? String(Math.floor(input.qty_mt / 5000) * 5) : "?";
  return `cg|${normalizeName(input.commodity)}|q${qtyBand}|${r}|${day(input.laycan_from)}`;
}

/** nego: route × size class × laycan month (X1: keyed to exactly these). */
export function negoKey(input: {
  load: string | null;
  disch: string | null;
  size_class: string | null;
  laycan_from?: string | null;
}): string | null {
  const r = leg(input.load, input.disch);
  if (!r || !input.size_class) return null;
  const month = input.laycan_from ? input.laycan_from.slice(0, 7) : "?";
  return `ng|${r}|${normalizeName(input.size_class)}|${month}`;
}

/* ───────────────────────── rate claims (X1.3) ───────────────────────── */

export interface RateClaim {
  rate: number | null;
  basis: string | null;
  /** The resolver's confidence in the underlying evidence (0–1). */
  confidence: number;
  heard_at: string;
}

export interface RateHeadline {
  headline_rate: number | null;
  headline_basis: string | null;
  /** Two claims with the SAME known basis differ beyond tolerance: both kept. */
  disputed: boolean;
  /** §2.6a on the shared plane: only a known-basis headline may aggregate. */
  aggregable: boolean;
}

export const RATE_DISPUTE_TOLERANCE = 0.03;

/**
 * Fold all rate claims into the row's headline. The headline is the
 * highest-confidence KNOWN-BASIS claim; basis-less claims are kept in the
 * array (visible, never aggregated). Disputed means the market genuinely
 * disagrees — both rates stay on the row, the flag does the talking.
 */
export function reduceRateClaims(claims: readonly RateClaim[]): RateHeadline {
  const withBasis = claims.filter((c) => c.rate != null && c.basis);
  const sorted = [...withBasis].sort((a, b) => b.confidence - a.confidence);
  const headline = sorted[0] ?? null;

  let disputed = false;
  if (headline) {
    disputed = withBasis.some(
      (c) =>
        c.basis === headline.basis &&
        c.rate != null &&
        headline.rate != null &&
        headline.rate !== 0 &&
        Math.abs(c.rate - headline.rate) / Math.abs(headline.rate) > RATE_DISPUTE_TOLERANCE,
    );
  }

  return {
    headline_rate: headline?.rate ?? null,
    headline_basis: headline?.basis ?? null,
    disputed,
    aggregable: headline != null,
  };
}
