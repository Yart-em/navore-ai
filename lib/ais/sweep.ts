import { supabaseAdmin } from "@/lib/supabase-admin";
import { defaultProvider, AisNotConfigured, anchorTiles, type AisProvider, type DiscoveredVessel, type SweepAnchor, type SweepArea } from "@/lib/ais/provider";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import { tileTouchesWater } from "@/lib/engine/routing";
import { keepsForDryCargo, verifiedSweepParams, VERIFIED_VENDOR_PARAMS } from "@/lib/ais/vendor-filters";
import { RESWEEP_OFFSETS_D } from "@/lib/engine/matching/x40-config";
import { ensureStatics } from "@/lib/ais/statics";
import { basinForPoint, recordBasinPresence } from "@/lib/ais/basin-fleets";
import { pool } from "@/lib/concurrency";
import { ensureReachRadius, portCoordsAny } from "@/lib/ais/reachability";
import { ensureReachBasins, type IsochroneRouteFn, type ReachBasinEntry } from "@/lib/ais/isochrone";

/**
 * X14.1 — the discovery sweep. The AIS layer was a VERIFIER (per-IMO polling
 * of inbox-introduced vessels); this is the DISCOVERER: radius-50 anchor
 * queries tiling the DOCTRINE circles (the Datalastic surface is
 * vessel_inradius — verified 2026-07-28; there is no bounding-box endpoint,
 * and the 50 NM radius cap means a circle is tiled, not called once).
 * A discovered vessel lands as an `ais_discovered` registry stub — trackable
 * from that moment like any other.
 *
 * X42.20(f): the WATCHED_BASINS constant is DEAD. The sweep reads
 * `sweep_geometry` rows (0089 — chokepoint/port/anchorage circles with
 * provenance) and nothing else; the six basins' coverage re-entered as
 * seeded rows ('migrated-from-WATCHED_BASINS') plus Atlantic Morocco (the
 * lonMin=-6 lesson), and the hex tiler demoted to what it was specced as —
 * the covering MECHANISM, never the driver. No hardcoded area constant
 * survives in lib/ais.
 *
 * Budget doctrine: sweeps are CAPPED per run and the cap is a named constant
 * (the cockpit displays it via worker_runs stats). Anchors rotate by day
 * across the whole tile set, so every circle cycles over days rather than one
 * hot circle eating the whole credit budget every run. Skipped anchors are
 * logged by name — no silent caps.
 */

/** A doctrine row the sweep drives from (0089). */
export interface SweepGeometryRow {
  kind: "chokepoint" | "port_circle" | "anchorage";
  key: string;
  label: string;
  lat: number;
  lon: number;
  radius_nm: number;
  priority: number;
  last_swept_at: string | null;
}

/** Credit budget guard (X14.1): ANCHOR tiles per run, rotating by day. */
export const SWEEP_MAX_AREAS_PER_RUN = 3;

/**
 * X50.3 — delta work only: STALENESS is the unit of spend. A tile whose
 * newest fix is younger than the position SLA is already covered by fresh
 * data — re-buying it from the vendor purchases what the book already holds.
 * A basin surfaced 2 h ago re-sweeps ONLY tiles whose newest fix is older
 * than this (~3 h, the ais cadence's own freshness horizon).
 */
export const POSITION_SLA_MS = 3 * 3600_000;

/**
 * X50.3 — the tiler's freshness partition. One boxed read of
 * `vessel_positions` (observed_at >= now − SLA) over the candidate set's
 * bounding box — SQL box + cutoff are ROW-REDUCTION ONLY; the exact
 * predicates re-run in memory (the circle-read doctrine: the store's filter
 * is a superset, never the truth). A tile with ANY fresh fix inside its
 * anchor disk is FRESH — skipped by the caller, counted as
 * `tiles_fresh_skipped`, never a silent skip. A tile with no fresh fix —
 * never swept, or swept before the SLA — is DUE (X44.5a: a never-swept tile
 * is always due). A read FAILURE fails OPEN: everything due, the degradation
 * named on the note — a dark freshness read must never starve coverage, and
 * a truncated read fails the same way (spend, never starvation).
 */
export async function partitionTilesByFixFreshness(
  db: ReturnType<typeof supabaseAdmin>,
  tiles: SweepAnchor[],
  now: Date,
): Promise<{ due: SweepAnchor[]; fresh: string[]; note: string | null }> {
  if (!tiles.length) return { due: [], fresh: [], note: null };
  const cutoffMs = now.getTime() - POSITION_SLA_MS;
  // the candidate set's bounding box, padded by the anchor disk
  let latMin = 90, latMax = -90, lonMin = 180, lonMax = -180;
  for (const t of tiles) {
    const pad = t.radiusNm / 60;
    const cosLat = Math.max(0.087, Math.abs(Math.cos((t.lat * Math.PI) / 180)));
    const lonPad = t.radiusNm / (60 * cosLat);
    latMin = Math.min(latMin, t.lat - pad); latMax = Math.max(latMax, t.lat + pad);
    lonMin = Math.min(lonMin, t.lon - lonPad); lonMax = Math.max(lonMax, t.lon + lonPad);
  }
  const fixes: { lat: number; lon: number; observed_at: string }[] = [];
  let note: string | null = null;
  try {
    const PAGE = 1000, MAX_PAGES = 20; // a 20k-fresh-fix ceiling bounds the read
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await db
        .from("vessel_positions")
        .select("lat, lon, observed_at")
        .gte("lat", latMin).lte("lat", latMax)
        .gte("lon", lonMin).lte("lon", lonMax)
        .gte("observed_at", new Date(cutoffMs).toISOString())
        .range(page * PAGE, page * PAGE + PAGE - 1);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as { lat: number; lon: number; observed_at: string }[];
      fixes.push(...rows);
      if (rows.length < PAGE) break;
      if (page === MAX_PAGES - 1) {
        note = `X50.3: the freshness read truncated at ${MAX_PAGES * PAGE} fresh fixes — tiles past the ceiling read as DUE and are re-bought (fail-open: spend, never starvation)`;
      }
    }
  } catch (e) {
    return {
      due: tiles, fresh: [],
      note: `X50.3: the freshness read FAILED (${(e as Error).message.slice(0, 120)}) — every candidate tile reads as DUE this run (fail-open: a dark freshness read never starves coverage)`,
    };
  }
  const freshKeys = new Set<string>();
  for (const f of fixes) {
    const lat = Number(f.lat), lon = Number(f.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const at = Date.parse(f.observed_at);
    if (!Number.isFinite(at) || at < cutoffMs) continue; // the exact cutoff, in memory — the store's gte is only row-reduction
    for (const tile of tiles) {
      if (freshKeys.has(tile.key)) continue;
      // the cheap box reject before the great-circle test
      if (Math.abs(lat - tile.lat) > tile.radiusNm / 60) continue;
      const cosLat = Math.max(0.087, Math.abs(Math.cos((tile.lat * Math.PI) / 180)));
      if (Math.abs(lon - tile.lon) > tile.radiusNm / (60 * cosLat)) continue;
      if (greatCircleNm([tile.lat, tile.lon], [lat, lon]) <= tile.radiusNm) freshKeys.add(tile.key);
    }
  }
  return {
    due: tiles.filter((t) => !freshKeys.has(t.key)),
    fresh: tiles.filter((t) => freshKeys.has(t.key)).map((t) => t.key),
    note,
  };
}

/** X42.20(f): one doctrine circle → ≤50 nm tiles. The hex tiler covers the
 *  circle's bounding box and the great-circle filter keeps what the circle
 *  actually covers — the mechanism, never the driver. */
export function circleTiles(row: { key: string; lat: number; lon: number; radius_nm: number }): SweepAnchor[] {
  const latSpan = row.radius_nm / 60;
  // longitude degrees shrink with latitude; the guard keeps a polar circle sane
  const cosLat = Math.max(0.087, Math.abs(Math.cos((row.lat * Math.PI) / 180)));
  const lonSpan = row.radius_nm / (60 * cosLat);
  const box: SweepArea = {
    key: row.key,
    // CLAMPED at the poles: order 3's 6,000 nm circle centred at -35° put
    // tiles at latitude -135, and every one of them was a vendor 400
    // ("lat must be no less than -90") counted as swept coverage.
    latMin: Math.max(-89.5, row.lat - latSpan), latMax: Math.min(89.5, row.lat + latSpan),
    lonMin: row.lon - lonSpan, lonMax: row.lon + lonSpan,
  };
  return anchorTiles(box)
    .filter((a) => greatCircleNm([row.lat, row.lon], [a.lat, a.lon]) <= row.radius_nm)
    // LAND-DROP (Artem's "only 42 vessels?" catch): a reachability circle
    // over Orlivka covers most of inland Europe, and a tile whose whole disk
    // is land can only ever return an empty sea — it is not coverage, it is
    // latency. The routing artifact's water raster answers in-process for
    // free. A coastal-clipping tile is KEPT (its rim water is real).
    .filter((a) => tileTouchesWater(a.lat, a.lon));
}

/** The doctrine anchors: every enabled geometry row, priority order, tiled. */
export async function geometryAnchors(db: ReturnType<typeof supabaseAdmin>): Promise<{ anchors: SweepAnchor[]; rows: SweepGeometryRow[] }> {
  const { data, error } = await db
    .from("sweep_geometry")
    .select("kind, key, label, lat, lon, radius_nm, priority, last_swept_at")
    .eq("enabled", true)
    .order("priority", { ascending: true })
    .limit(500);
  if (error) throw new Error(`sweep_geometry fetch: ${error.message}`);
  const rows = (data ?? []) as SweepGeometryRow[];
  return { anchors: rows.flatMap(circleTiles), rows };
}

/** Today's anchor slice, rotating by day so every tile cycles. */
export function anchorsForRun(anchors: SweepAnchor[], cap: number, now: Date): { sweep: SweepAnchor[]; skipped: string[] } {
  const dayNumber = Math.floor(now.getTime() / 86_400_000);
  const start = dayNumber % anchors.length;
  const rotated = [...anchors.slice(start), ...anchors.slice(0, start)];
  return { sweep: rotated.slice(0, cap), skipped: rotated.slice(cap).map((a) => a.key) };
}

/**
 * X42.20(b): the tiles an ORDER-commissioned sweep still needs — the order's
 * circle minus what a FRESH standing sweep already covered (a geometry row
 * whose circle contains the tile center and was swept within the freshness
 * window). The standing layer's coverage is never re-bought on the order's
 * budget.
 */
export function uncoveredTiles(
  orderTiles: SweepAnchor[],
  doctrine: SweepGeometryRow[],
  now: Date,
  freshMs = 24 * 3600_000,
): { tiles: SweepAnchor[]; covered: string[] } {
  const fresh = doctrine.filter((r) => r.last_swept_at && now.getTime() - Date.parse(r.last_swept_at) <= freshMs);
  const tiles: SweepAnchor[] = [];
  const covered: string[] = [];
  for (const t of orderTiles) {
    const hit = fresh.find((r) => greatCircleNm([r.lat, r.lon], [t.lat, t.lon]) <= r.radius_nm);
    if (hit) covered.push(`${t.key} (covered by fresh ${hit.key})`);
    else tiles.push(t);
  }
  return { tiles, covered };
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
  // X42.33(c): pooled tiles overlap at circle edges — a same-vessel race
  // loser is the winner's row standing, never an error
  if (error) {
    if (error.code === "23505") stats.stubs_updated++;
    else stats.errors.push(`vessels insert ${v.imo}: ${error.message}`);
  }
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
  /** anchors whose vendor call FAILED (429 storm, 400, network) — these are
   *  NOT coverage. Eight consecutive 200-tile slices once advanced order 3's
   *  coverage 5%→12% while buying nothing: every call was an instant 429,
   *  every tile was marked swept, and the cursor never went back. A failed
   *  tile stays out of sweep_log so the chain re-buys it. */
  failed_anchors: string[];
  /** anchors never STARTED — the slice's time budget ran out first; they stay
   *  un-cursored and the chain re-buys them (a deferral is not a failure) */
  deferred_anchors: string[];
  errors: string[];
  budget_cap: number;
  /** X50.3: tiles the tiler SKIPPED because their newest fix is inside the
   *  POSITION_SLA_MS window — counted, never a silent skip (the gates_inert
   *  doctrine). They are NOT swept and NOT newly covered — they were already
   *  covered by fresh data, and the coverage math reads them via the union. */
  tiles_fresh_skipped: number;
  /** doctrine rows driving this run (0 = the table drives nothing — named) */
  geometry_rows?: number;
  /** X42.33(b): statics-on-sight — discovered hulls the registry couldn't
   *  size, fetched via vessel_info and written back (pay once, know forever) */
  statics_fetched?: number;
  statics_written?: number;
  /** X44.7: hulls seen in a basin for the FIRST time this run (the
   *  sweep-vs-book diff — the one-time statics queue's intake) */
  basin_newcomers?: number;
}

export function emptySweepStats(): SweepStats {
  return {
    basins_swept: [], basins_skipped_budget: [], vessels_discovered: 0,
    stubs_inserted: 0, stubs_updated: 0, positions_upserted: 0, skipped_mmsi_only: 0,
    filtered_out_type: 0, vendor_filters: [], failed_anchors: [], deferred_anchors: [], errors: [], budget_cap: SWEEP_MAX_AREAS_PER_RUN,
    tiles_fresh_skipped: 0,
  };
}

/** The per-anchor engine, shared by the standing sweep and the X42.20(b)
 *  order-commissioned sweep: one inradius call per anchor, the client-side
 *  dry-cargo boundary ALWAYS applied, stub-first-then-position (the FK
 *  demands the order), every failure named. X42.33(b): after the anchors,
 *  every discovered IMO hull the registry can't size gets vessel_info —
 *  statics-on-sight, written back (unlimited credits; the pool is the ceiling).
 *  X42.33(c): anchors run POOLED (6-wide; vendorFetch's global pool is the
 *  real ceiling) — a full-circle commissioned sweep is hundreds of tiles and
 *  sequential anchors were the wall-clock sink. */
export async function sweepAnchors(
  provider: AisProvider,
  anchors: SweepAnchor[],
  db: ReturnType<typeof supabaseAdmin>,
  stats: SweepStats,
  opts: { smallTonnageOnly?: boolean; vendorParams?: Record<string, string>;
    /** wall-clock budget for the whole anchor set. A tile CAP is not a TIME
     *  cap: after the cursor reset the first 120 tiles were the Danube mouth
     *  and the coastal anchorages — hundreds of vessels each, per-vessel
     *  stub+position writes — and the "~50 s" inline slice ran 290 s and
     *  died at the platform ceiling (both 2026-08-10 morning runs). Anchors
     *  not STARTED before the deadline go to deferred_anchors: not swept,
     *  not cursored, the chain re-buys them. */
    budgetMs?: number } = {},
): Promise<void> {
  const sweptImos: number[] = [];
  /** X44.7: imo → the discovered row (the book's basin pass reads positions from it) */
  const imoToVessel = new Map<number, DiscoveredVessel>();
  /** X42.33(c) widened: pooled tiles OVERLAP at circle edges, and the dedupe
   *  was IMO-only — an IMO-less hull (MMSI-only coasters, exactly the small
   *  tonnage this desk works) was counted once per overlapping tile. Every
   *  identity dedupes: imo when present, else mmsi. */
  const seenIdentity = new Set<string>();
  const deadline = opts.budgetMs != null ? Date.now() + opts.budgetMs : Infinity;
  await pool(anchors, 6, async (anchor) => {
    // a provider-level failure poisons every anchor alike — say it once
    if (stats.errors.some((e) => e.includes("is not configured"))) return;
    if (Date.now() >= deadline) { stats.deferred_anchors.push(anchor.key); return; }
    let batch;
    try {
      batch = await provider.areaSweep!(anchor, { smallTonnageOnly: opts.smallTonnageOnly, vendorParams: opts.vendorParams, ...(deadline !== Infinity ? { deadlineMs: deadline } : {}) });
    } catch (e) {
      if (e instanceof AisNotConfigured) { stats.errors.push(e.message); return; }
      stats.errors.push(`anchor ${anchor.key}: ${(e as Error).message}`);
      stats.failed_anchors.push(anchor.key);
      return;
    }
    stats.errors.push(...batch.errors);
    if (Date.now() >= deadline + 30_000) {
      // the fetch itself outlived the budget by the grace — writing thousands
      // of rows now would drag the slice further past the platform ceiling;
      // the tile defers whole and the chain re-buys it
      stats.deferred_anchors.push(anchor.key);
      return;
    }
    const anchorImoVessels: DiscoveredVessel[] = [];
    const anchorMmsiVessels: DiscoveredVessel[] = [];
    if (batch.errors.length > 0 && batch.vessels.length === 0) {
      // the call reached the vendor and bought NOTHING with an error attached
      // (429, 400, malformed envelope) — that is a failure, not an empty sea
      stats.failed_anchors.push(anchor.key);
      return;
    }
    stats.basins_swept.push(anchor.key);

    for (const v of batch.vessels) {
      // the client-side dry-cargo boundary — the correctness boundary,
      // ALWAYS applied, even over a vendor-filtered pull (belt and braces:
      // a vendor filter that drifts can only waste credits, never coverage)
      // the identity dedupe runs FIRST: every counter below counts SHIPS,
      // never sightings — an edge-overlap duplicate must not inflate the
      // filtered count any more than the discovered one
      const identity = v.imo != null ? `i:${v.imo}` : v.mmsi != null ? `m:${v.mmsi}` : null;
      if (identity != null) {
        if (seenIdentity.has(identity)) continue; // an edge-overlap duplicate, not a second ship
        seenIdentity.add(identity);
      }
      // X46.1(a): the dry-cargo boundary is UNCONDITIONAL now — the vendor's
      // type= param is probe-rejected, so the client gate on type_specific is
      // the ONLY type filter and it runs on EVERY sweep (a cruise ship ranked
      // in the Orlivka normal cohort got here through a commissioned sweep,
      // which passed no opts at all)
      if (!keepsForDryCargo(v)) {
        stats.filtered_out_type++;
        continue;
      }
      // "discovered" = kept by the boundary, NOT necessarily registered —
      // a failed stub upsert is named in errors, never double-counted
      stats.vessels_discovered++;
      if (v.imo == null && v.mmsi == null) {
        stats.errors.push(`${v.name ?? "unknown"}: no IMO and no MMSI — cannot register an identity-less vessel`);
        continue;
      }
      if (v.imo == null) {
        // BULKED TOO (2026-08-10): "a handful per anchor" was the inland
        // ring talking. The Marmara ring is a SWARM of MMSI-only small craft,
        // and per-vessel lookup-then-insert became the last unbounded write
        // path — six anchors of it ate 290 s with every other guard green.
        anchorMmsiVessels.push(v);
        stats.skipped_mmsi_only++;
      } else {
        sweptImos.push(v.imo);
        imoToVessel.set(v.imo, v);
        anchorImoVessels.push(v);
      }
    }
    // MMSI stubs, bulk: one insert with ignoreDuplicates — an existing stub
    // keeps its values (the null-confidence patch was a nicety; the identity
    // ledger owns upgrades). Deadline-guarded like everything else.
    if (anchorMmsiVessels.length > 0 && Date.now() < deadline + 30_000) {
      const nowIso2 = new Date().toISOString();
      const mmsiRows = anchorMmsiVessels.map((v) => ({
        mmsi: v.mmsi!, name: v.name ?? `mmsi ${v.mmsi}`,
        identity_confidence: "ais_discovered", updated_at: nowIso2,
      }));
      for (let ci = 0; ci < mmsiRows.length; ci += 400) {
        const { data: ins, error } = await db.from("vessel_mmsi_stubs")
          .upsert(mmsiRows.slice(ci, ci + 400), { onConflict: "mmsi", ignoreDuplicates: true })
          .select("mmsi");
        if (error) stats.errors.push(`mmsi stub bulk (${anchor.key}): ${error.message}`);
        else stats.stubs_inserted += (ins ?? []).length;
      }
    }
    // ── BULK WRITES, per anchor. The per-vessel path was two round-trips per
    // ship; a dense Danube-mouth anchor returns THOUSANDS of ships and one
    // anchor became 10+ minutes of serial writes — the 05:37/05:40/05:52
    // starts all died there (stamps: +9 s "band derived", then the 300 s
    // kill). Stub FIRST, positions second (the FK order), chunked at 400.
    if (anchorImoVessels.length > 0) {
      const CHUNK = 400;
      const nowIso = new Date().toISOString();
      const stubRows = anchorImoVessels.map((v) => ({
        imo: v.imo!, name: v.name ?? `imo ${v.imo}`, dwt: v.dwt,
        // X46.1(a): the type tag persists — S3 and the statics buyer gate on
        // it without a vendor call (null-fill via ignoreDuplicates as today)
        type_text: v.typeText ?? null, type_specific: v.typeSpecific ?? null,
        identity_kind: "imo", identity_confidence: "ais_discovered", updated_at: nowIso,
      }));
      for (let ci = 0; ci < stubRows.length; ci += CHUNK) {
        // ignoreDuplicates: an existing row keeps every value it has — the
        // "never downgrade" doctrine holds; the null-fill nicety moves to the
        // statics stage, which owns particulars anyway
        const { data: ins, error } = await db.from("vessels")
          .upsert(stubRows.slice(ci, ci + CHUNK), { onConflict: "imo", ignoreDuplicates: true })
          .select("imo");
        if (error) stats.errors.push(`stub bulk upsert (${anchor.key}): ${error.message}`);
        else {
          stats.stubs_inserted += (ins ?? []).length;
          stats.stubs_updated += stubRows.slice(ci, ci + CHUNK).length - (ins ?? []).length;
        }
      }
      // positions: grouped by FIELD SHAPE, because a bulk row set is uniform —
      // a vessel without a draught must OMIT the key, not null it (a null
      // would erase a pro-captured draught; round-2 LOW made this rule)
      const buckets = new Map<string, Record<string, unknown>[]>();
      for (const v of anchorImoVessels) {
        const posRow: Record<string, unknown> = {
          imo: v.imo, ts: v.observedAt, geo: `(${v.lon},${v.lat})`,
          lat: v.lat, lon: v.lon, observed_at: v.observedAt,
          source: `ais_discovered:${provider.source}`,
        };
        if (v.draughtM != null) posRow.draught_m = v.draughtM;
        if (v.destinationText != null) posRow.destination_text = v.destinationText;
        const shape = `${v.draughtM != null ? "d" : ""}${v.destinationText != null ? "t" : ""}`;
        (buckets.get(shape) ?? buckets.set(shape, []).get(shape)!).push(posRow);
      }
      for (const rows of buckets.values()) {
        for (let ci = 0; ci < rows.length; ci += CHUNK) {
          const { error } = await db.from("vessel_positions").upsert(rows.slice(ci, ci + CHUNK), { onConflict: "imo,ts" });
          if (error) stats.errors.push(`position bulk upsert (${anchor.key}): ${error.message}`);
          else stats.positions_upserted += rows.slice(ci, ci + CHUNK).length;
        }
      }
    }
  });

  // X44.7: THE BOOK — every swept hull's presence accrues to her basin's
  // persistent fleet (nearest watched circle); newcomers are the
  // sweep-vs-book diff, counted, and the S2 statics stage below sizes them
  // on first appearance anyway
  const basinObs: { imo: number; basin: string; at: string }[] = [];
  for (const imo of sweptImos) {
    const v = imoToVessel.get(imo);
    if (!v) continue;
    try {
      const basin = await basinForPoint(db, v.lat, v.lon);
      if (basin) basinObs.push({ imo, basin, at: v.observedAt });
    } catch (e) {
      stats.errors.push(`basin lookup ${imo}: ${(e as Error).message.slice(0, 100)}`);
    }
  }
  if (basinObs.length) {
    const book = await recordBasinPresence(db, basinObs);
    stats.basin_newcomers = book.newcomers.length;
    stats.errors.push(...book.errors.slice(0, 5));
  }

  // X42.33(b): statics-on-sight — after the anchors, size every discovered
  // hull the registry can't. Skipped (named) when the provider has no
  // vessel_info surface; vendor misses count, never throw the sweep.
  if (sweptImos.length) {
    const staticsBudget = deadline === Infinity ? undefined : Math.max(0, deadline - Date.now());
    if (staticsBudget !== undefined && staticsBudget < 5_000) {
      stats.errors.push(`statics-on-sight SKIPPED — the slice's budget is spent (${sweptImos.length} hull(s) stay unsized this slice; the enrich phase owns them)`);
    } else if (provider.vesselInfo) {
      const st = await ensureStatics(db, sweptImos, { fetchOne: (imo) => provider.vesselInfo!(imo), ...(staticsBudget !== undefined ? { budgetMs: staticsBudget } : {}) });
      stats.statics_fetched = st.fetched;
      stats.statics_written = st.written;
      stats.errors.push(...st.errors.slice(0, 10));
    } else {
      stats.errors.push(`statics-on-sight: provider ${provider.source} has no vessel_info — ${sweptImos.length} swept hulls keep registry-only sizing (named, X42.33b)`);
    }
  }
}

export async function runAisDiscoverySweep(
  provider?: AisProvider,
  opts: { smallTonnageOnly?: boolean; now?: Date; db?: ReturnType<typeof supabaseAdmin> } = {},
): Promise<SweepStats> {
  provider = provider ?? (await defaultProvider());
  const now = opts.now ?? new Date();
  const stats = emptySweepStats();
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

  const db = opts.db ?? supabaseAdmin();
  // X42.20(f): the DOCTRINE drives the sweep — geometry rows and nothing else
  const { anchors, rows } = await geometryAnchors(db);
  stats.geometry_rows = rows.length;
  if (anchors.length === 0) {
    stats.errors.push("sweep_geometry has no enabled rows — nothing swept. The doctrine table is the sweep's only source (the old basin constants are deleted); seed rows or enable one.");
    return stats;
  }
  const { sweep, skipped } = anchorsForRun(anchors, SWEEP_MAX_AREAS_PER_RUN, now);
  stats.basins_skipped_budget = skipped;

  // X50.3: the SLA check rides the tiler — a slice tile whose newest fix is
  // inside POSITION_SLA_MS is skipped (counted, named), never re-bought. The
  // freed slot is NOT backfilled out of rotation: every tile cycles by day,
  // and the run's spend stays proportional to what is STALE.
  const freshPart = await partitionTilesByFixFreshness(db, sweep, now);
  stats.tiles_fresh_skipped += freshPart.fresh.length;
  if (freshPart.note) stats.errors.push(freshPart.note);
  if (freshPart.fresh.length) {
    stats.errors.push(
      `X50.3: ${freshPart.fresh.length} of ${sweep.length} slice tile(s) fresh-skipped — their newest fix is inside the ${POSITION_SLA_MS / 3600_000} h position SLA, so the standing sweep does not re-buy them: ${freshPart.fresh.join(", ")}`,
    );
  }
  const dueSweep = sweep.filter((a) => !freshPart.fresh.includes(a.key));

  await sweepAnchors(provider, dueSweep, db, stats, { smallTonnageOnly: opts.smallTonnageOnly, vendorParams });

  // stamp the doctrine: a row whose tiles were swept is FRESH — the
  // order-commissioned sweep (X42.20b) never re-buys fresh coverage.
  // X50.3: a fresh-SKIPPED tile's row is not stamped — nothing was swept.
  const sweptRowKeys = [...new Set(dueSweep.map((a) => a.key.split("#")[0]))];
  if (sweptRowKeys.length) {
    const { error } = await db.from("sweep_geometry").update({ last_swept_at: now.toISOString() }).in("key", sweptRowKeys);
    if (error) stats.errors.push(`last_swept_at stamp: ${error.message}`);
  }
  return stats;
}

/* ───────────────── X42.20(b): the order-commissioned sweep ───────────────── */

/**
 * X42.33(c): the per-invocation SLICE of a commissioned sweep. The old cap
 * (6) was a CREDIT guard — with unlimited credits (Artem, 2026-08-07) a
 * sliver of the circle labelled "swept" was the Mundra run's coverage lie
 * (6 of 11,584 tiles). The slice exists for maxDuration and the vendor pool,
 * never for credits: the route SELF-CHAINS until the whole circle is tiled,
 * resumable via the sweep_log tile cursor.
 */
export const COMMISSIONED_TILES_PER_SLICE = 200;
/** The retired credit guard — kept exported so old references fail loudly
 *  at compile time instead of silently reviving a sliver-as-coverage run. */
export const COMMISSIONED_MAX_TILES_PER_RUN = COMMISSIONED_TILES_PER_SLICE;

export interface CommissionedResult {
  order_id: string;
  kind: string;
  circle: { lat: number; lon: number; radius_nm: number } | null;
  /** X49.2: the basin circles this commission tiles when the order carries a
   *  complete isochrone set (null = the legacy radial circle, the named
   *  fallback). tiles counts this pass's tile set per basin, after the
   *  overlap drop — the union is the coverage truth. X50.1: a basin whose
   *  standing board is WARM carries warm:true and tiles:0 — the board
   *  carries the basin, the commission buys it nothing. */
  basins: { basin: string; radius_nm: number; tiles: number; warm?: boolean }[] | null;
  tiles_total: number;
  /** X42.33(c): cumulative truth — tiles swept across ALL this circle's
   *  slices (the cursor), and the coverage headline. A partial sweep NEVER
   *  reads as complete. */
  tiles_swept_total: number;
  coverage_pct: number;
  /** tiles still uncovered after this slice — the route chains while > 0 */
  remaining: number;
  covered_fresh: string[];
  swept: string[];
  deferred: string[];
  discovered: number;
  stats: SweepStats;
  notes: string[];
}

interface CommissionableOrder {
  id: string;
  tenant_id: string;
  load_port: string | null;
  laycan_to: string | null;
  laycan_from?: string | null;
  terms?: unknown;
  sweep_log?: unknown;
  reach_radius_nm?: number | null;
  reach_inputs?: unknown;
  /** X49.2: the persisted basin set (0118). Read here; (re)computed by
   *  ensureReachBasins on this commission path when missing/stale/partial. */
  reach_basins?: unknown;
}

/**
 * One order commissions one sweep: the order's reachability circle (X42.20a,
 * recomputed when dates moved) tiled by the hex machinery, minus what a FRESH
 * standing sweep already covered. X42.33(c): the WHOLE circle gets tiled —
 * each invocation sweeps one rate-bounded slice (200 tiles, the vendor pool
 * is the ceiling) and the route self-chains on the sweep_log cursor until
 * coverage is 100%; a partial sweep NEVER reads as complete (the coverage_pct
 * headline says the truth at every link). The ledger lands on the order row.
 */
export async function runCommissionedSweep(
  db: ReturnType<typeof supabaseAdmin>,
  provider: AisProvider,
  order: CommissionableOrder,
  opts: { kind: string; now?: Date;
    /** X44.5(a): the LANE runs a slice of this sweep INLINE before composing —
     *  a smaller cap than the worker's, because the lane's 300 s must also fit
     *  resolution, enrichment and pricing. The cursor and the chain make the
     *  split safe: whatever the inline slice does not buy, the next slice does. */
    maxTiles?: number;
    /** wall-clock budget for the slice's vendor work — see sweepAnchors */
    budgetMs?: number;
    /** X49.2: the isochrone walk's route seam — production defaults to
     *  vendorSeaRouteNm (cache-first, buys allowed on THIS path); the tests
     *  drive fixtures through it */
    route?: IsochroneRouteFn;
    /** X50.1: basin keys whose STANDING BOARD is warm (the lane's board
     *  consult — positions inside the POSITION_SLA_MS). Their circles are
     *  never tiled: zero vendor buys for warm water, the board carries the
     *  basin's rows into the fleet assembly directly. Named on the notes
     *  and the ledger; the coverage % reads the COLD water only. */
    warmBasins?: string[] },
): Promise<CommissionedResult> {
  const now = opts.now ?? new Date();
  const stats = emptySweepStats();
  const notes: string[] = [];
  const base: CommissionedResult = {
    order_id: order.id, kind: opts.kind, circle: null, basins: null,
    tiles_total: 0, tiles_swept_total: 0, coverage_pct: 0, remaining: 0,
    covered_fresh: [], swept: [], deferred: [],
    discovered: 0, stats, notes,
  };
  if (!provider.areaSweep) {
    stats.errors.push(`provider ${provider.source} has no area endpoint — commissioned discovery is off (named, never faked)`);
    return base;
  }

  const swT0 = Date.now();
  const swStamp = (label: string) => console.log(`[sweep] +${((Date.now() - swT0) / 1000).toFixed(1)}s ${label}`);
  const reach = await ensureReachRadius(db, order, { now });
  swStamp("reach radius ensured");
  notes.push(...reach.notes);
  if (reach.radius_nm == null) return base;
  if (!order.load_port) { notes.push("no load_port — no circle"); return base; }
  const center = await portCoordsAny(db, order.load_port); // X42.27(c): gazetteer fallback — a centre for any port on earth
  if (!center) {
    notes.push(`load_port ${order.load_port} has no coordinates in the routing artifact — no circle, never a guessed center`);
    return base;
  }
  const circle = { ...center, radius_nm: reach.radius_nm };
  base.circle = circle;

  // X49.2: capture rides the basin-budget isochrone when the order carries a
  // COMPLETE set — one circle per basin the cancelling's budget reaches
  // through the chokepoint graph. The compute MAY spend vendor on this path
  // (the graph legs are bought once, ever, into the permanent sea_route_cache);
  // a dark vendor, a budget-cut partial field, or a pre-0118 row keeps the
  // legacy radial circle — the fallback is NAMED, never silent.
  const iso = await ensureReachBasins(db, order, { ...(opts.route ? { route: opts.route } : {}), now });
  notes.push(...iso.notes);
  swStamp("reach basins ensured");
  const circleSet: { key: string; lat: number; lon: number; radius_nm: number; basin: string | null }[] =
    iso.basins
      ? iso.basins.map((b: ReachBasinEntry) => ({ key: `order:${order.id}:${b.basin}`, lat: b.center.lat, lon: b.center.lon, radius_nm: b.radius_nm, basin: b.basin }))
      : [{ key: `order:${order.id}`, ...circle, basin: null }];
  if (iso.basins) {
    notes.push(`capture rides ${iso.basins.length} basin circle(s) — the X49.2 isochrone (${iso.basins.map((b) => `${b.basin} ${b.radius_nm} nm, remaining ${b.remaining_budget_nm.toLocaleString()} nm${b.via.length ? ` via ${b.via.join("→")}` : ""}`).join("; ")})`);
  } else if (iso.source === "radial_fallback" || iso.source === "unavailable") {
    notes.push(`capture rides the LEGACY radial circle (${Math.round(circle.radius_nm).toLocaleString()} nm from ${order.load_port}) — no complete reach_basins set (named fallback, X49.2)`);
  }

  // X50.1: a basin whose standing board is WARM is never re-tiled — the
  // board carries the basin's rows into the lane's fleet assembly directly,
  // so the commission buys ZERO tiles for it. Dropped BEFORE tiling: the
  // coverage % below reads the COLD water only, and the warm circles are
  // named on the notes and the ledger, never silently absent. (X50.3's
  // per-tile fresh-skip stays the backstop for cold basins' warm tiles.)
  const warmSet = new Set((opts.warmBasins ?? []).filter((k): k is string => typeof k === "string" && k.length > 0));
  const warmCircles = circleSet.filter((c) => c.basin != null && warmSet.has(c.basin));
  const coldCircleSet = circleSet.filter((c) => !(c.basin != null && warmSet.has(c.basin)));
  if (warmCircles.length) {
    notes.push(`X50.1: ${warmCircles.length} basin circle(s) ride their WARM standing boards — positions inside the ${POSITION_SLA_MS / 3600_000} h SLA, ZERO tiles bought for them here (${warmCircles.map((c) => `${c.basin} ${c.radius_nm} nm`).join("; ")}); the commission tiles only the cold water and the coverage % reads it`);
  }

  const tiles: SweepAnchor[] = [];
  const basinTileCount = new Map<string, number>();
  let overlapDropped = 0;
  const acceptedCircles: { lat: number; lon: number; radius_nm: number }[] = [];
  for (const c of coldCircleSet) {
    const cTiles = circleTiles(c);
    for (const t of cTiles) {
      // the union accounting (X49.2): a tile whose center an EARLIER circle
      // already covers is the same water — swept with it, counted ONCE; the
      // coverage % never double-counts basin overlaps
      if (acceptedCircles.some((a) => greatCircleNm([a.lat, a.lon], [t.lat, t.lon]) <= a.radius_nm)) { overlapDropped++; continue; }
      tiles.push(t);
      if (c.basin != null) basinTileCount.set(c.basin, (basinTileCount.get(c.basin) ?? 0) + 1);
    }
    acceptedCircles.push(c);
  }
  if (overlapDropped > 0) {
    notes.push(`${overlapDropped} tile(s) dropped as basin-circle overlap — the water is swept with the earlier circle and counted once (the union, X49.2)`);
  }
  if (iso.basins) {
    base.basins = iso.basins.map((b) => ({ basin: b.basin, radius_nm: b.radius_nm, tiles: basinTileCount.get(b.basin) ?? 0, ...(warmSet.has(b.basin) ? { warm: true } : {}) }));
  }
  swStamp(`order capture set tiled (${tiles.length} tiles across ${circleSet.length} circle(s) after land-drop${overlapDropped ? `, ${overlapDropped} overlap-dropped` : ""})`);
  base.tiles_total = tiles.length;
  const { rows } = await geometryAnchors(db);
  swStamp("geometry anchors read");
  const { tiles: needed, covered } = uncoveredTiles(tiles, rows, now);
  base.covered_fresh = covered;

  const priorLog = Array.isArray(order.sweep_log) ? (order.sweep_log as unknown[]) : [];
  // X42.33(c): the tile CURSOR — keys swept by earlier slices ride the
  // sweep_log, so a chained slice picks up exactly where the last stopped.
  // The circle is tiled WHOLE over the chain; coverage is cumulative.
  const sweptKeys = new Set<string>();
  for (const e of priorLog) {
    const tilesOf = (e as { tiles?: unknown }).tiles;
    if (Array.isArray(tilesOf)) for (const k of tilesOf) sweptKeys.add(String(k));
  }
  const uncursored = needed.filter((a) => !sweptKeys.has(a.key));
  // X50.3 — staleness is the unit of spend: a tile whose newest fix is inside
  // the POSITION_SLA_MS window is already covered by fresh data — skipped,
  // COUNTED (tiles_fresh_skipped), and read as coverage through the union;
  // never bought, and never cursored (a still-fresh tile skips again for free
  // next slice; a stale one is bought then). A basin surfaced 2 h ago pays
  // ZERO vendor sweep calls for the tiles the SLA covers.
  const freshPart = await partitionTilesByFixFreshness(db, uncursored, now);
  stats.tiles_fresh_skipped += freshPart.fresh.length;
  if (freshPart.note) notes.push(freshPart.note);
  if (freshPart.fresh.length) {
    notes.push(`X50.3: ${freshPart.fresh.length} tile(s) fresh-skipped — position data newer than the ${POSITION_SLA_MS / 3600_000} h SLA already covers them (counted, never re-bought; coverage reads the union): ${freshPart.fresh.slice(0, 5).join(", ")}${freshPart.fresh.length > 5 ? ` +${freshPart.fresh.length - 5} more` : ""}`);
  }
  const remaining = freshPart.due;
  const cap = opts.maxTiles ?? COMMISSIONED_TILES_PER_SLICE;
  const slice = remaining.slice(0, cap);
  base.deferred = remaining.slice(cap).map((a) => a.key);

  swStamp(`slice selected (${slice.length} tiles)`);
  await sweepAnchors(provider, slice, db, stats, opts.budgetMs != null ? { budgetMs: opts.budgetMs } : {});
  swStamp(`anchors swept (${stats.vessels_discovered} vessels, ${stats.deferred_anchors.length} deferred)`);
  const failed = new Set([...stats.failed_anchors, ...stats.deferred_anchors]);
  base.swept = slice.filter((a) => !failed.has(a.key)).map((a) => a.key);
  if (stats.deferred_anchors.length > 0) {
    notes.push(`${stats.deferred_anchors.length} tile(s) DEFERRED — the slice's ${Math.round((opts.budgetMs ?? 0) / 1000)} s budget ran out before they started (dense tiles carry hundreds of vessels each); not coverage, the chain re-buys them`);
  }
  if (failed.size > 0) {
    notes.push(`${failed.size} tile(s) FAILED at the vendor (429/400/network) — NOT counted as coverage; they stay un-cursored and the chain re-buys them (a failed call is not an empty sea)`);
  }
  base.discovered = stats.vessels_discovered;
  const sweptTotal = sweptKeys.size + base.swept.length;
  base.tiles_swept_total = sweptTotal;
  // X46.1(h): coverage is a UNION count, clamped at 100 — covered_fresh and
  // the cursor overlap (a tile freshly covered by the standing sweep can sit
  // in sweptKeys too), and the naive sum reported 105.3%
  // X50.3: fresh-skipped tiles join the union as COVERAGE (they were already
  // covered by fresh data) — never as newly swept: tiles_swept_total above
  // counts only what the vendor actually tiled.
  const unionCount = new Set([...covered, ...freshPart.fresh, ...sweptKeys, ...base.swept]).size;
  const rawPct = tiles.length > 0 ? ((covered.length + sweptTotal) / tiles.length) * 100 : 100;
  base.coverage_pct = tiles.length > 0 ? Math.min(100, Math.round((unionCount / tiles.length) * 1000) / 10) : 100;
  if (rawPct > 100) notes.push(`coverage clamped: naive ${Math.round(rawPct * 10) / 10}% double-counted re-tiled tiles — the union is the truth (${unionCount}/${tiles.length}, X46.1h)`);
  base.remaining = Math.max(0, remaining.length - slice.length) + failed.size;
  if (base.remaining > 0) {
    notes.push(`coverage ${base.coverage_pct}% (${unionCount}/${tiles.length} tiles) — ${base.remaining} remain; the chain continues (X42.33c: a partial sweep NEVER reads as complete)`);
  } else {
    notes.push(`coverage ${base.coverage_pct}% — the WHOLE ${iso.basins ? "basin capture set" : "reachability circle"} is tiled (${unionCount}/${tiles.length}; X42.33c)${warmCircles.length ? ` — the COLD water, that is; ${warmCircles.length} warm basin(s) rode the board and were never tiled (X50.1)` : ""}`);
  }

  // the ledger on the order row — register + T-5/T-2 all land here; the
  // cron's due-scan reads it to fire each re-sweep exactly once
  const entry = {
    at: now.toISOString(), kind: opts.kind,
    tiles: base.swept, covered_fresh: covered.length, deferred: base.deferred.length,
    tiles_swept_total: sweptTotal, coverage_pct: base.coverage_pct, remaining: base.remaining,
    discovered: stats.vessels_discovered, radius_nm: circle.radius_nm,
    // X50.3: what staleness was paid — tiles the SLA covered instead of the vendor
    fresh_skipped: freshPart.fresh.length,
    // X49.2: which capture object this slice tiled — the basin set or the
    // legacy radial circle (the named fallback)
    capture: iso.basins ? "basins" as const : "radius" as const,
    basin_count: iso.basins?.length ?? 0,
    // X50.1: which basins rode their warm standing board — zero tiles bought
    // for them by this commission, the board carried their rows
    warm_basins: warmCircles.map((c) => c.basin as string),
  };
  const { error } = await db.from("cargo_orders")
    .update({ sweep_log: [...priorLog, entry] })
    .eq("id", order.id);
  if (error) stats.errors.push(`sweep_log append: ${error.message}`);
  return base;
}

/** X42.20(b)/X40.6: which commissioned re-sweeps are due NOW — active orders
 *  whose laycan_from is within an offset window and whose sweep_log has no
 *  entry of that kind yet. Each (order, kind) pair fires once, ever. */
export async function dueResweeps(
  db: ReturnType<typeof supabaseAdmin>,
  now: Date,
  limit = 5,
): Promise<{ order: CommissionableOrder; kind: string }[]> {
  const { data, error } = await db
    .from("cargo_orders")
    .select("id, tenant_id, load_port, laycan_from, laycan_to, terms, sweep_log, reach_radius_nm, reach_inputs, reach_basins, status")
    .eq("status", "active")
    .not("laycan_from", "is", null)
    .not("laycan_to", "is", null)
    .order("laycan_from", { ascending: true })
    .limit(200);
  if (error) throw new Error(`due-resweep scan: ${error.message}`);
  const out: { order: CommissionableOrder; kind: string }[] = [];
  for (const row of data ?? []) {
    const order = row as CommissionableOrder;
    const laycanFrom = Date.parse(order.laycan_from!);
    if (!Number.isFinite(laycanFrom)) continue;
    const log = Array.isArray(order.sweep_log) ? (order.sweep_log as { kind?: string }[]) : [];
    const daysToLaycan = (laycanFrom - now.getTime()) / 86_400_000;
    for (const offset of RESWEEP_OFFSETS_D) {
      const kind = `T-${offset}`;
      // due inside the window (T-offset, laycan]: past laycan the order is
      // dead anyway; before the window it is early, not due. Each kind once.
      if (daysToLaycan <= offset && daysToLaycan > -1 && !log.some((e) => e.kind === kind)) {
        out.push({ order, kind });
      }
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/* ───────────── X14.1c: the basin sweep — a NAME to the doctrine circles ───────────── */

/**
 * X14.1c — resolve a basin NAME to its sweep_geometry rows: the exact key
 * first ("danube_river"), then a case-insensitive contains over label AND key
 * (the ilike semantics, evaluated client-side so the filter is pinnable
 * against any store). Enabled rows only. `known` rides along so the caller's
 * refusal can NAME what exists — an empty answer is never a silent empty
 * sweep.
 */
export async function basinCircles(
  db: ReturnType<typeof supabaseAdmin>,
  basin: string,
): Promise<{ rows: SweepGeometryRow[]; matched: "key" | "label" | null; known: string[] }> {
  const { data, error } = await db
    .from("sweep_geometry")
    .select("kind, key, label, lat, lon, radius_nm, priority, last_swept_at")
    .eq("enabled", true)
    .order("priority", { ascending: true })
    .limit(500);
  if (error) throw new Error(`sweep_geometry fetch: ${error.message}`);
  const all = (data ?? []) as SweepGeometryRow[];
  const known = [...new Set(all.map((r) => `${r.label} (${r.key})`))];
  const q = basin.trim().toLowerCase();
  if (!q) return { rows: [], matched: null, known };
  const exact = all.filter((r) => r.key.toLowerCase() === q);
  if (exact.length) return { rows: exact, matched: "key", known };
  const byLabel = all.filter((r) => r.label.toLowerCase().includes(q) || r.key.toLowerCase().includes(q));
  return { rows: byLabel, matched: byLabel.length ? "label" : null, known };
}

export interface BasinSweepCircle {
  key: string;
  label: string;
  radius_nm: number;
  /** the cost math (X14.1c): points = the vendor inradius calls a COMPLETE
   *  hex cover of this circle takes; each returns ≈ the vessel records
   *  inside, capped 500/call — a dense circle truncates at the cap and the
   *  run notes say so, never "assumed empty" */
  points_total: number;
  /** points this call actually bought (1 per circle on monitoring) */
  points_this_call: number;
}

export interface BasinSweepResult {
  basin: string;
  resolved: boolean;
  matched: "key" | "label" | null;
  mode: "monitoring" | "census";
  /** the named refusal when the basin resolves to nothing — the sweep is
   *  NOT commissioned and this says why (never a silent empty run) */
  refusal: string | null;
  circles: BasinSweepCircle[];
  swept: string[];
  deferred: string[];
  discovered: number;
  stats: SweepStats;
  notes: string[];
}

/**
 * The basin variant of the commissioned sweep (X14.1c): runCommissionedSweep
 * is order-scoped (an order's reachability circle, its sweep_log cursor);
 * this sweeps the DOCTRINE rows directly — the circles a basin name resolves
 * to — through the same sweepAnchors engine, and fresh-stamps the rows so the
 * order-commissioned path's uncoveredTiles never re-buys what a basin sweep
 * just covered.
 *
 * monitoring = the cheap rotation: ONE point per circle, the day-rotation
 * walking each circle's tile set across calls (the standing sweep's own
 * doctrine). census = the complete hex cover of every resolved circle.
 */
export async function runBasinSweep(
  db: ReturnType<typeof supabaseAdmin>,
  provider: AisProvider,
  basin: string,
  mode: "monitoring" | "census",
  opts: { now?: Date; budgetMs?: number } = {},
): Promise<BasinSweepResult> {
  const now = opts.now ?? new Date();
  const stats = emptySweepStats();
  const notes: string[] = [];
  const base: BasinSweepResult = {
    basin, resolved: false, matched: null, mode, refusal: null,
    circles: [], swept: [], deferred: [], discovered: 0, stats, notes,
  };
  if (!provider.areaSweep) {
    base.refusal = `provider ${provider.source} has no area endpoint — basin sweeps are off, the per-IMO verifier path is unaffected (named, never faked)`;
    stats.errors.push(base.refusal);
    return base;
  }
  const { rows, matched, known } = await basinCircles(db, basin);
  if (!rows.length) {
    base.refusal = known.length
      ? `no basin "${basin.trim()}" in the sweep doctrine — known circles: ${known.slice(0, 12).join(", ")}${known.length > 12 ? ` (+${known.length - 12} more)` : ""}`
      : `no basin "${basin.trim()}" — sweep_geometry has NO enabled rows at all; the doctrine table is the sweep's only source (X42.20f), seed or enable rows first`;
    notes.push(base.refusal);
    return base;
  }
  base.resolved = true;
  base.matched = matched;
  if (matched === "label") notes.push(`"${basin.trim()}" resolved by label match to ${rows.map((r) => r.key).join(", ")} — a name is a lookup, the doctrine keys are the identity`);

  const anchors: SweepAnchor[] = [];
  for (const row of rows) {
    const tiles = circleTiles(row);
    const points = mode === "census" ? tiles : anchorsForRun(tiles, 1, now).sweep;
    base.circles.push({ key: row.key, label: row.label, radius_nm: row.radius_nm, points_total: tiles.length, points_this_call: points.length });
    anchors.push(...points);
  }
  if (!anchors.length) {
    notes.push(`the resolved circle(s) tiled to ZERO water points (land-only geometry) — nothing bought; review the geometry rows, never a guessed sweep`);
    return base;
  }

  // X50.3 — staleness is the unit of spend: a basin surfaced 2 h ago
  // re-sweeps ONLY points whose newest fix is older than the position SLA.
  // Fresh-skipped points are counted (tiles_fresh_skipped) and named, never
  // silently skipped, and they are NOT stamped swept (nothing was bought).
  const freshPart = await partitionTilesByFixFreshness(db, anchors, now);
  stats.tiles_fresh_skipped += freshPart.fresh.length;
  if (freshPart.note) notes.push(freshPart.note);
  const freshSet = new Set(freshPart.fresh);
  const due = anchors.filter((a) => !freshSet.has(a.key));
  if (freshPart.fresh.length) {
    // the per-circle cost math answers what THIS call buys — the due set
    for (const c of base.circles) c.points_this_call = due.filter((a) => a.basin === c.key).length;
    notes.push(`X50.3: ${freshPart.fresh.length} point(s) fresh-skipped — their newest fix is inside the ${POSITION_SLA_MS / 3600_000} h position SLA (counted, never re-bought): ${freshPart.fresh.slice(0, 5).join(", ")}${freshPart.fresh.length > 5 ? ` +${freshPart.fresh.length - 5} more` : ""}`);
  }
  if (!due.length) {
    notes.push(`X50.3: every resolved point is inside the position SLA — zero vendor calls; the basin's own fixes are fresher than ${POSITION_SLA_MS / 3600_000} h`);
    return base;
  }

  await sweepAnchors(provider, due, db, stats, opts.budgetMs != null ? { budgetMs: opts.budgetMs } : {});
  const failed = new Set([...stats.failed_anchors, ...stats.deferred_anchors]);
  base.swept = due.filter((a) => !failed.has(a.key)).map((a) => a.key);
  base.deferred = due.filter((a) => failed.has(a.key)).map((a) => a.key);
  base.discovered = stats.vessels_discovered;
  if (base.deferred.length) {
    notes.push(`${base.deferred.length} point(s) failed at the vendor or deferred past the budget — NOT coverage (a failed call is not an empty sea); re-fire the basin sweep to buy them`);
  }

  // the fresh stamp: swept doctrine rows are FRESH — the order-commissioned
  // sweep (X42.20b) never re-buys fresh coverage
  const sweptRowKeys = [...new Set(base.swept.map((k) => k.split("#")[0]))];
  if (sweptRowKeys.length) {
    const { error } = await db.from("sweep_geometry").update({ last_swept_at: now.toISOString() }).in("key", sweptRowKeys);
    if (error) stats.errors.push(`last_swept_at stamp: ${error.message}`);
  }
  return base;
}
