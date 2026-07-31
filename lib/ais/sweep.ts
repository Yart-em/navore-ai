import { supabaseAdmin } from "@/lib/supabase-admin";
import { defaultProvider, AisNotConfigured, anchorTiles, type AisProvider, type DiscoveredVessel, type SweepAnchor, type SweepArea } from "@/lib/ais/provider";
import { keepsForDryCargo, verifiedSweepParams, VERIFIED_VENDOR_PARAMS } from "@/lib/ais/vendor-filters";

/**
 * X14.1 — the discovery sweep. The AIS layer was a VERIFIER (per-IMO polling
 * of inbox-introduced vessels); this is the DISCOVERER: radius-50 anchor
 * queries tiling the named watched basins (the Datalastic surface is
 * vessel_inradius — verified 2026-07-28; there is no bounding-box endpoint,
 * and the 50 NM radius cap means a basin is tiled, not called once).
 * A discovered vessel lands as an `ais_discovered` registry stub — trackable
 * from that moment like any other.
 *
 * Budget doctrine: sweeps are CAPPED per run and the cap is a named constant
 * (the cockpit displays it via worker_runs stats). Anchors rotate by day
 * across the whole tile set, so every basin cycles over days rather than one
 * hot basin eating the whole credit budget every run. Skipped anchors are
 * logged by name — no silent caps.
 */

export const WATCHED_BASINS: SweepArea[] = [
  { key: "black-sea", latMin: 40, latMax: 47.5, lonMin: 27, lonMax: 42 },
  { key: "azov", latMin: 45, latMax: 47.5, lonMin: 34.5, lonMax: 40 },
  { key: "marmara", latMin: 40, latMax: 41.5, lonMin: 26, lonMax: 31 },
  { key: "danube-mouth", latMin: 44, latMax: 46.5, lonMin: 28, lonMax: 30.5 },
  { key: "caspian-gateway", latMin: 40, latMax: 43.5, lonMin: 47.5, lonMax: 51.5 },
  { key: "med-short-sea", latMin: 30.5, latMax: 41.5, lonMin: -6, lonMax: 37 },
];

/** Credit budget guard (X14.1): ANCHOR tiles per run, rotating by day. */
export const SWEEP_MAX_AREAS_PER_RUN = 3;

/** Every anchor across the watched basins, basin order preserved. */
export function allAnchors(basins: SweepArea[] = WATCHED_BASINS): SweepAnchor[] {
  return basins.flatMap(anchorTiles);
}

/** Today's anchor slice, rotating by day so every tile cycles. */
export function anchorsForRun(anchors: SweepAnchor[], cap: number, now: Date): { sweep: SweepAnchor[]; skipped: string[] } {
  const dayNumber = Math.floor(now.getTime() / 86_400_000);
  const start = dayNumber % anchors.length;
  const rotated = [...anchors.slice(start), ...anchors.slice(0, start)];
  return { sweep: rotated.slice(0, cap), skipped: rotated.slice(cap).map((a) => a.key) };
}

/**
 * One discovered vessel → registry stub. Match by IMO when present, else by
 * MMSI. Insert when absent; when matched, fill ONLY null identity fields and
 * touch updated_at — "ais_discovered" never downgrades a stronger
 * identity_confidence (e.g. "inbox_corroborated").
 */
/**
 * One discovered vessel → registry stub. IMO vessels live in `vessels`;
 * MMSI-only vessels live in `vessel_mmsi_stubs` (0055 — vessels.imo is a PK
 * with 12 FK dependents, so the MMSI lane is its own table, never a null-imo
 * row). Match before insert; when matched, fill ONLY null identity fields —
 * "ais_discovered" never downgrades a stronger identity_confidence.
 */
async function upsertDiscoveredStub(
  db: ReturnType<typeof supabaseAdmin>,
  v: DiscoveredVessel,
  stats: SweepStats,
): Promise<void> {
  if (v.imo == null && v.mmsi == null) {
    stats.errors.push(`${v.name ?? "unknown"}: no IMO and no MMSI — cannot register an identity-less vessel`);
    return;
  }

  // ── MMSI-only: the stubs table (0055) ──
  if (v.imo == null) {
    const found = await db.from("vessel_mmsi_stubs").select("mmsi, identity_confidence").eq("mmsi", v.mmsi!).maybeSingle();
    if (found.error) { stats.errors.push(`mmsi stub lookup ${v.mmsi}: ${found.error.message}`); return; }
    if (found.data) {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if ((found.data as { identity_confidence: string | null }).identity_confidence == null) patch.identity_confidence = "ais_discovered";
      const { error } = await db.from("vessel_mmsi_stubs").update(patch).eq("mmsi", v.mmsi!);
      if (error) stats.errors.push(`mmsi stub update ${v.mmsi}: ${error.message}`);
      else stats.stubs_updated++;
      return;
    }
    const { error } = await db.from("vessel_mmsi_stubs").insert({
      mmsi: v.mmsi!,
      name: v.name ?? `mmsi ${v.mmsi}`,
      dwt: v.dwt,
      vessel_class: null, // never guessed from AIS type text
      identity_confidence: "ais_discovered",
      updated_at: new Date().toISOString(),
    });
    if (error) stats.errors.push(`mmsi stub insert ${v.mmsi}: ${error.message}`);
    else stats.stubs_inserted++;
    return;
  }

  // ── IMO: the main registry ──
  const found = await db.from("vessels").select("imo, mmsi, identity_confidence").eq("imo", v.imo).maybeSingle();
  if (found.error) { stats.errors.push(`vessels lookup ${v.imo}: ${found.error.message}`); return; }

  if (found.data) {
    const row = found.data as { imo: number; mmsi: number | null; identity_confidence: string | null };
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (row.mmsi == null && v.mmsi != null) patch.mmsi = v.mmsi;
    if (row.identity_confidence == null) patch.identity_confidence = "ais_discovered";
    const { error } = await db.from("vessels").update(patch).eq("imo", row.imo);
    if (error) stats.errors.push(`vessels update ${row.imo}: ${error.message}`);
    else stats.stubs_updated++;
    return;
  }

  const { error } = await db.from("vessels").insert({
    imo: v.imo,
    mmsi: v.mmsi,
    name: v.name ?? `imo ${v.imo}`,
    vessel_class: null, // never guessed from AIS type text — class comes from the registry lane or stays unknown
    dwt: v.dwt,
    identity_kind: "imo",
    identity_confidence: "ais_discovered",
    updated_at: new Date().toISOString(),
  });
  if (error) stats.errors.push(`vessels insert ${v.imo}: ${error.message}`);
  else stats.stubs_inserted++;
}

export interface SweepStats {
  basins_swept: string[];
  basins_skipped_budget: string[];
  vessels_discovered: number;
  stubs_inserted: number;
  stubs_updated: number;
  positions_upserted: number;
  skipped_mmsi_only: number;
  /** dropped by the client-side dry-cargo boundary (smallTonnageOnly runs) —
   *  the count IS the coverage belief, so it is always named */
  filtered_out_type: number;
  /** vendor params actually sent (probe-verified only) or the honest "none" */
  vendor_filters: string[];
  errors: string[];
  budget_cap: number;
}

export async function runAisDiscoverySweep(
  provider?: AisProvider,
  opts: { smallTonnageOnly?: boolean; now?: Date; db?: ReturnType<typeof supabaseAdmin> } = {},
): Promise<SweepStats> {
  provider = provider ?? (await defaultProvider());
  const now = opts.now ?? new Date();
  const stats: SweepStats = {
    basins_swept: [], basins_skipped_budget: [], vessels_discovered: 0,
    stubs_inserted: 0, stubs_updated: 0, positions_upserted: 0, skipped_mmsi_only: 0,
    filtered_out_type: 0, vendor_filters: [], errors: [], budget_cap: SWEEP_MAX_AREAS_PER_RUN,
  };
  if (!provider.areaSweep) {
    stats.errors.push(`provider ${provider.source} has no area endpoint — discovery is off, the per-IMO verifier path is unaffected (named, never faked)`);
    return stats;
  }

  // X14.1 vendor-filter doctrine: probe-verified params are sent as a cost
  // optimization; the client-side boundary runs regardless. With an empty
  // verified registry the pull is unfiltered and the filter is client-side
  // ONLY — said out loud, because an empty registry must not read as a
  // vendor-side filtered pull.
  const vendorParams = opts.smallTonnageOnly ? verifiedSweepParams() : {};
  stats.vendor_filters = Object.keys(vendorParams).length
    ? Object.entries(vendorParams).map(([k, v]) => `${k}=${v}`)
    : opts.smallTonnageOnly
      ? [`none — client-side boundary only (${VERIFIED_VENDOR_PARAMS.length} probe-verified params adopted)`]
      : [];

  const { sweep, skipped } = anchorsForRun(allAnchors(), SWEEP_MAX_AREAS_PER_RUN, now);
  stats.basins_skipped_budget = skipped;

  const db = opts.db ?? supabaseAdmin();
  for (const anchor of sweep) {
    let batch;
    try {
      batch = await provider.areaSweep(anchor, { smallTonnageOnly: opts.smallTonnageOnly, vendorParams });
    } catch (e) {
      if (e instanceof AisNotConfigured) { stats.errors.push(e.message); return stats; }
      stats.errors.push(`anchor ${anchor.key}: ${(e as Error).message}`);
      continue;
    }
    stats.errors.push(...batch.errors);
    stats.basins_swept.push(anchor.key);

    for (const v of batch.vessels) {
      // the client-side dry-cargo boundary — the correctness boundary,
      // ALWAYS applied, even over a vendor-filtered pull (belt and braces:
      // a vendor filter that drifts can only waste credits, never coverage)
      if (opts.smallTonnageOnly && !keepsForDryCargo(v)) {
        stats.filtered_out_type++;
        continue;
      }
      // "discovered" = kept by the boundary, NOT necessarily registered —
      // a failed stub upsert is named in errors, never double-counted
      stats.vessels_discovered++;
      // stub FIRST, position second: vessel_positions.imo references
      // vessels(imo), so a first-discovery position before its stub is a
      // foreign-key violation by construction (round-1 MEDIUM). Exactly ONCE
      // per vessel — a duplicated call double-counts every stat (round-2).
      await upsertDiscoveredStub(db, v, stats);
      if (v.imo == null) {
        // positions are imo-keyed today — the stub still lands (X13.2 MMSI
        // lane); a synthetic key is FORBIDDEN (invented keys are worse)
        stats.skipped_mmsi_only++;
      } else {
        // last-writer-wins per payload column on the single-row table: a null
        // destination or kinematic must NOT erase a captured one — only the
        // fields the sweep actually knows are written (round-2 LOW)
        const posRow: Record<string, unknown> = {
          imo: v.imo,
          // 0074: both shapes (the 0001 columns and the code's)
          ts: v.observedAt,
          geo: `(${v.lon},${v.lat})`,
          lat: v.lat, lon: v.lon,
          observed_at: v.observedAt,
          source: `ais_discovered:${provider.source}`,
        };
        // inradius carries no draught — the key stays ABSENT (not null) so the
        // upsert never erases a pro-captured draught on the tracked fleet
        if (v.draughtM != null) posRow.draught_m = v.draughtM;
        if (v.destinationText != null) posRow.destination_text = v.destinationText;
        const { error } = await db.from("vessel_positions").upsert(posRow, { onConflict: "imo,ts" });
        if (error) stats.errors.push(`position upsert ${v.imo}: ${error.message}`);
        else stats.positions_upserted++;
      }
    }
  }
  return stats;
}
