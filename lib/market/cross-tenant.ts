import type { SupabaseClient } from "@supabase/supabase-js";
import { appendAuditLog } from "@/lib/audit";
import { normalizeName } from "@/lib/pipeline/normalize-name";
import { dwtIdentityBand, reduceRateClaims, type RateClaim } from "@/lib/market/identity";
import { nextSubsStatus as foldSubs } from "@/lib/market/release";

/**
 * X1.3 — the cross-tenant resolver pass. lib/pipeline/resolve.ts is per-tenant
 * noisy-OR, and the release worker's contribute() merges only on the EXACT
 * identity key (fixtureKey: vessel × route × laycan DAY). The same fixture
 * heard by N desks with a one-day laycan drift — or imo-linked at one desk and
 * name+dwt-band-keyed at another — lands as TWO market rows with the
 * corroboration split 1+1 instead of one row with corroboration_n=2.
 *
 * This GLOBAL (service-role) stage runs after a release batch that released
 * rows (chained from the release route, X42.35(c) doctrine): it groups
 * market_fixtures by (normalized vessel name + dwt band × route), clusters
 * laycan within ±2 days, and folds each cluster into ONE row —
 *   - rate claims UNIONED (deduped by attribution tag), both kept on
 *     conflict, disputed re-reduced, the lower-confidence claim never the
 *     headline and a disputed row never aggregates (the cell reads filter it);
 *   - market_contributions REPOINTED to the canonical row — a contributor on
 *     both rows counts ONCE;
 *   - corroboration_n recounted as DISTINCT contributors;
 *   - the absorbed row TOMBSTONED (merged_into/merged_at — named on the row,
 *     never deleted; every live read filters merged_into is null).
 *
 * Under-merging is the safe direction (identity.ts): a row without name, dwt
 * band, route or laycan is skipped (counted, loud); a name-only row inside a
 * window with TWO different imos is ambiguous — never guessed.
 */

/** Laycan drift tolerated between two hearings of one fixture. */
export const CROSS_TENANT_LAYCAN_WINDOW_DAYS = 2;
/** How far back the pass scans — the 35-day release window plus slack. */
export const CROSS_TENANT_SCAN_DAYS = 45;
const BATCH = 1000;

export type MarketFixtureRow = {
  id: string;
  identity_key: string;
  imo: number | null;
  vessel_name: string | null;
  dwt: number | null;
  vessel_class: string | null;
  rate_value: number | null;
  rate_basis: string | null;
  rate_claims: RateClaim[];
  load_port: string | null;
  disch_port: string | null;
  laycan_from: string | null;
  subs_status: string | null;
  corroboration_n: number;
  first_heard_at: string;
  release_at: string;
  is_released: boolean;
  released_at: string | null;
  sanctions_flag: boolean;
};

/** The merge-group key: name + dwt band × route, laycan deliberately OUT
 *  (the window clusters it). null = the row cannot fuzzy-key — loud skip. */
export function mergeGroupKey(r: Pick<MarketFixtureRow, "vessel_name" | "dwt" | "load_port" | "disch_port">): string | null {
  const name = r.vessel_name ? normalizeName(r.vessel_name) : "";
  const band = dwtIdentityBand(r.dwt);
  const load = r.load_port?.trim().toUpperCase();
  const disch = r.disch_port?.trim().toUpperCase();
  if (!name || !band || !load || !disch) return null;
  return `${name}:d${band}|${load}→${disch}`;
}

export interface MergeUnit {
  canonical: MarketFixtureRow;
  absorbed: MarketFixtureRow[];
  group: string;
}

/**
 * The merge PLAN, pure: group → laycan-window cluster → imo-compatible units.
 * Canonical = the highest-corroboration row, ties to the earliest heard.
 * Two rows carrying DIFFERENT imos are two different vessels — never one
 * fixture (fix #15 applies cross-tenant too).
 */
export function planMerges(rows: MarketFixtureRow[]): { units: MergeUnit[]; skipped_no_key: number; ambiguous_identity: number } {
  const groups = new Map<string, MarketFixtureRow[]>();
  let skipped = 0;
  for (const r of rows) {
    const k = mergeGroupKey(r);
    if (!k || !r.laycan_from || !Number.isFinite(Date.parse(r.laycan_from))) { skipped++; continue; }
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const units: MergeUnit[] = [];
  let ambiguous = 0;
  const windowMs = CROSS_TENANT_LAYCAN_WINDOW_DAYS * 86_400_000;
  for (const [group, members] of groups) {
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => Date.parse(a.laycan_from!) - Date.parse(b.laycan_from!));
    // single-link clusters: a row joins the open cluster while it sits within
    // the window of the cluster's FIRST (anchor) laycan
    const clusters: MarketFixtureRow[][] = [];
    let cur: MarketFixtureRow[] = [];
    let anchor = -Infinity;
    for (const r of sorted) {
      const t = Date.parse(r.laycan_from!);
      if (cur.length === 0) { cur = [r]; anchor = t; continue; }
      if (t - anchor <= windowMs) cur.push(r);
      else { clusters.push(cur); cur = [r]; anchor = t; }
    }
    if (cur.length) clusters.push(cur);

    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const imos = new Set(cluster.map((r) => r.imo).filter((i): i is number => i != null));
      const buckets = new Map<string, MarketFixtureRow[]>();
      if (imos.size <= 1) {
        buckets.set(imos.size === 1 ? `imo:${[...imos][0]}` : "name-only", cluster);
      } else {
        for (const r of cluster) {
          if (r.imo != null) {
            const b = buckets.get(`imo:${r.imo}`) ?? [];
            b.push(r);
            buckets.set(`imo:${r.imo}`, b);
          } else {
            ambiguous++; // name-only across two imo units — never guessed
          }
        }
      }
      for (const unit of buckets.values()) {
        if (unit.length < 2) continue;
        const canonical = [...unit].sort((a, b) =>
          (b.corroboration_n - a.corroboration_n) || (Date.parse(a.first_heard_at) - Date.parse(b.first_heard_at)),
        )[0];
        units.push({ canonical, absorbed: unit.filter((r) => r !== canonical), group });
      }
    }
  }
  return { units, skipped_no_key: skipped, ambiguous_identity: ambiguous };
}

export interface CrossTenantStats {
  scanned: number;
  groups: number;
  units_merged: number;
  rows_absorbed: number;
  contributions_repointed: number;
  contributions_deduped: number;
  disputes_flagged: number;
  skipped_no_key: number;
  ambiguous_identity: number;
  errors: string[];
}

/** The pass itself — service-role only (the market plane's writer side). */
export async function runCrossTenantMerge(
  db: SupabaseClient,
  now: Date = new Date(),
): Promise<CrossTenantStats> {
  const stats: CrossTenantStats = {
    scanned: 0, groups: 0, units_merged: 0, rows_absorbed: 0,
    contributions_repointed: 0, contributions_deduped: 0, disputes_flagged: 0,
    skipped_no_key: 0, ambiguous_identity: 0, errors: [],
  };
  const since = new Date(now.getTime() - CROSS_TENANT_SCAN_DAYS * 86_400_000).toISOString();
  const { data, error } = await db
    .from("market_fixtures")
    .select("id, identity_key, imo, vessel_name, dwt, vessel_class, rate_value, rate_basis, rate_claims, load_port, disch_port, laycan_from, subs_status, corroboration_n, first_heard_at, release_at, is_released, released_at, sanctions_flag, merged_into")
    .is("merged_into", null)
    .gte("first_heard_at", since)
    .order("first_heard_at", { ascending: false })
    .limit(BATCH);
  if (error) {
    stats.errors.push(`market_fixtures scan: ${error.message}`);
    await appendAuditLog(db, "worker:release:cross-tenant", { stats });
    return stats;
  }
  const rows = ((data ?? []) as unknown as MarketFixtureRow[]).map((r) => ({
    ...r,
    rate_claims: Array.isArray(r.rate_claims) ? r.rate_claims : [],
  }));
  stats.scanned = rows.length;
  if (rows.length >= BATCH) {
    stats.errors.push(`scan hit the ${BATCH}-row cap — the oldest rows in the window wait for the next pass (loud, never silent)`);
  }

  const plan = planMerges(rows);
  stats.groups = new Set(rows.map((r) => mergeGroupKey(r)).filter(Boolean)).size;
  stats.skipped_no_key = plan.skipped_no_key;
  stats.ambiguous_identity = plan.ambiguous_identity;

  for (const unit of plan.units) {
    const { canonical, absorbed } = unit;
    // claims: union, deduped by attribution tag (the same source never
    // contributes twice); src-less legacy claims keep one copy per exact shape
    const claims: RateClaim[] = [];
    const seenClaim = new Set<string>();
    for (const c of [canonical, ...absorbed].flatMap((r) => r.rate_claims)) {
      const k = c.src ?? `legacy:${c.rate}:${c.basis}:${c.heard_at}`;
      if (seenClaim.has(k)) continue;
      seenClaim.add(k);
      claims.push(c);
    }
    const reduced = reduceRateClaims(claims);
    if (reduced.disputed) stats.disputes_flagged++;
    const all = [canonical, ...absorbed];
    const minIso = (xs: (string | null)[]): string | null =>
      xs.filter((x): x is string => !!x && Number.isFinite(Date.parse(x))).sort()[0] ?? null;
    const patch: Record<string, unknown> = {
      rate_claims: claims,
      disputed: reduced.disputed,
      aggregable: reduced.aggregable,
      rate_value: reduced.headline_rate ?? canonical.rate_value,
      rate_basis: reduced.headline_basis ?? canonical.rate_basis,
      // the merge never erases what the rows know — nulls fill, never overwrite
      imo: canonical.imo ?? all.find((r) => r.imo != null)?.imo ?? null,
      dwt: canonical.dwt ?? all.find((r) => r.dwt != null)?.dwt ?? null,
      vessel_class: canonical.vessel_class ?? all.find((r) => r.vessel_class != null)?.vessel_class ?? null,
      first_heard_at: minIso(all.map((r) => r.first_heard_at)) ?? canonical.first_heard_at,
      release_at: minIso(all.map((r) => r.release_at)) ?? canonical.release_at,
      is_released: all.some((r) => r.is_released),
      released_at: minIso(all.map((r) => r.released_at)),
      sanctions_flag: all.some((r) => r.sanctions_flag),
      subs_status: all.reduce<string | null>((cur, r) => foldSubs(cur, r.subs_status ?? null), null),
    };

    // contributions: repoint to the canonical, a contributor on both rows
    // counts ONCE (the unique (table, row, contributor) constraint is the
    // backstop; the JS fold counts distinct hashes — the same number)
    const { data: canonicalContribs, error: cErr } = await db
      .from("market_contributions")
      .select("id, contributor_hash, excluded_at")
      .eq("market_table", "market_fixtures")
      .eq("market_row_id", canonical.id);
    if (cErr) { stats.errors.push(`contributions read ${canonical.id}: ${cErr.message} — unit skipped (fail closed)`); continue; }
    const canonicalHashes = new Set((canonicalContribs ?? []).map((c) => c.contributor_hash as string));
    let liveCount = (canonicalContribs ?? []).filter((c) => c.excluded_at == null).length;

    const absorbedIds: string[] = [];
    for (const a of absorbed) {
      const { data: aContribs, error: aErr } = await db
        .from("market_contributions")
        .select("id, contributor_hash, excluded_at")
        .eq("market_table", "market_fixtures")
        .eq("market_row_id", a.id);
      if (aErr) { stats.errors.push(`contributions read ${a.id}: ${aErr.message} — unit skipped (fail closed)`); continue; }
      let movedAll = true;
      for (const c of aContribs ?? []) {
        if (canonicalHashes.has(c.contributor_hash as string)) {
          // the same desk corroborated both hearings — it counts once
          const { error: dErr } = await db.from("market_contributions").delete().eq("id", c.id);
          if (dErr) { stats.errors.push(`contribution dedupe ${c.id}: ${dErr.message}`); movedAll = false; continue; }
          stats.contributions_deduped++;
          continue;
        }
        const { error: uErr } = await db.from("market_contributions").update({ market_row_id: canonical.id }).eq("id", c.id);
        if (uErr) { stats.errors.push(`contribution repoint ${c.id}: ${uErr.message}`); movedAll = false; continue; }
        stats.contributions_repointed++;
        canonicalHashes.add(c.contributor_hash as string);
        if (c.excluded_at == null) liveCount++;
      }
      if (!movedAll) continue; // a partially-moved row is NOT tombstoned — retry next pass
      absorbedIds.push(a.id as string);
    }
    if (!absorbedIds.length) continue;

    patch.corroboration_n = liveCount;
    const { error: upErr } = await db.from("market_fixtures").update(patch).eq("id", canonical.id);
    if (upErr) { stats.errors.push(`canonical update ${canonical.id}: ${upErr.message}`); continue; }
    for (const id of absorbedIds) {
      const { error: tErr } = await db.from("market_fixtures")
        .update({ merged_into: canonical.id, merged_at: now.toISOString() })
        .eq("id", id);
      if (tErr) stats.errors.push(`tombstone ${id}: ${tErr.message}`);
      else stats.rows_absorbed++;
    }
    stats.units_merged++;
  }

  await appendAuditLog(db, "worker:release:cross-tenant", { stats });
  return stats;
}
