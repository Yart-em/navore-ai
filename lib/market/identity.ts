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
import { createHash } from "crypto";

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
 * point and it applies cross-tenant too). No IMO and no DWT band → NO
 * identity: the row takes the loud skipped_no_key path instead of silently
 * collapsing two different vessels into one market row and falsely
 * corroborating each other. UNDER-merging is the safe direction.
 */
export function vesselKey(v: VesselRef): string | null {
  if (v.imo != null) return `imo:${v.imo}`;
  const n = v.name ? normalizeName(v.name) : "";
  if (!n) return null;
  const band = dwtIdentityBand(v.dwt);
  if (!band) return null; // name alone is a claim, not an identity (fix #15)
  return `name:${n}:d${band}`;
}

const leg = (load: string | null | undefined, disch: string | null | undefined): string | null => {
  if (!load || !disch) return null;
  return `${load.toUpperCase().trim()}→${disch.toUpperCase().trim()}`;
};

const day = (iso: string | null | undefined): string | null =>
  iso ? iso.slice(0, 10) : null;

/** fixture: vessel × route × laycan-from. Laycan unknown → NO key: two fixtures
 *  of one vessel on one route must never collapse into one row (over-merge
 *  corrupts the record). Dates circulate verbatim in fixture reports. */
export function fixtureKey(input: {
  vessel: VesselRef;
  load: string | null;
  disch: string | null;
  laycan_from?: string | null;
}): string | null {
  const v = vesselKey(input.vessel);
  const r = leg(input.load, input.disch);
  const laycan = day(input.laycan_from);
  if (!v || !r || !laycan) return null;
  return `fx|${v}|${r}|${laycan}`;
}

/** tonnage: vessel × open port/area × open date. An unknown open date keeps the
 *  "?" segment DELIBERATELY: a position at a port is one claim, and merging
 *  same-vessel same-port with the date unheard is the intended dedup — unlike
 *  fixtures, there is no "second position" to confuse it with. */
export function tonnageKey(input: {
  vessel: VesselRef;
  open_port: string | null;
  open_date?: string | null;
}): string | null {
  const v = vesselKey(input.vessel);
  if (!v || !input.open_port) return null;
  return `tn|${v}|${input.open_port.toUpperCase().trim()}|${day(input.open_date) ?? "?"}`;
}

/** cargo: commodity × qty band × route × laycan-from. Qty or laycan unknown →
 *  NO key: different-size stems must never merge into one. */
export function cargoKey(input: {
  commodity: string | null;
  qty_mt: number | null;
  load: string | null;
  disch: string | null;
  laycan_from?: string | null;
}): string | null {
  const r = leg(input.load, input.disch);
  const laycan = day(input.laycan_from);
  if (!input.commodity || !r || !laycan) return null;
  const qtyBand = input.qty_mt != null && input.qty_mt > 0 ? String(Math.floor(input.qty_mt / 5000) * 5) : null;
  if (!qtyBand) return null;
  return `cg|${normalizeName(input.commodity)}|q${qtyBand}|${r}|${laycan}`;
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
  /**
   * The P&C attribution TAG — a salted hash of the source row (see
   * attributionTag), NOT the raw private-plane id. When a contribution is
   * excluded at flip time, its claims strip by this tag. The raw id never
   * rides in a tenant-readable row (round-2 finding: it did).
   */
  src?: string;
}

/**
 * The attribution tag: opaque, deterministic per source row, computable on
 * both sides of the wall (the release worker writes it into claims; the flip
 * recomputes it from market_contributions to strip). Raw source ids stay in
 * the service-role side table only. Throws without ANON_SALT, like the
 * contributor hash it mirrors.
 */
export function attributionTag(sourceTable: string, sourceId: string): string {
  const salt = process.env.ANON_SALT;
  if (!salt) throw new Error("ANON_SALT not configured");
  return createHash("sha256").update(`${sourceTable}:${sourceId}:${salt}`).digest("hex").slice(0, 24);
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
 * array (visible, never aggregated). A dispute is a property of a same-basis
 * PAIR: any basis group whose claims spread beyond the tolerance flags the
 * row, whether or not the headline's own basis is the disagreeing one. Bases
 * compare case-normalized ("FIO" ≡ "fio") like every other key in this file.
 */
export function reduceRateClaims(claims: readonly RateClaim[]): RateHeadline {
  const normBasis = (b: string | null): string | null => (b ? b.trim().toLowerCase() : null);
  const withBasis = claims.filter((c) => c.rate != null && normBasis(c.basis));
  const sorted = [...withBasis].sort((a, b) => b.confidence - a.confidence);
  const headline = sorted[0] ?? null;

  let disputed = false;
  if (headline) {
    // Groups are built from the CONFIDENCE-SORTED list — the anchor is the
    // group's own highest-confidence claim, deterministic regardless of
    // contribution arrival order (round-2: insertion order decided the flag).
    const byBasis = new Map<string, RateClaim[]>();
    for (const c of sorted) {
      const k = normBasis(c.basis)!;
      if (!byBasis.has(k)) byBasis.set(k, []);
      byBasis.get(k)!.push(c);
    }
    for (const group of byBasis.values()) {
      const anchor = group[0]; // highest-confidence in the group (sorted)
      if (
        anchor.rate != null && anchor.rate !== 0 &&
        group.some(
          (c) => c.rate != null && Math.abs(c.rate - anchor.rate!) / Math.abs(anchor.rate!) > RATE_DISPUTE_TOLERANCE,
        )
      ) {
        disputed = true;
        break;
      }
    }
  }

  return {
    headline_rate: headline?.rate ?? null,
    headline_basis: headline ? normBasis(headline.basis) : null,
    disputed,
    aggregable: headline != null,
  };
}
