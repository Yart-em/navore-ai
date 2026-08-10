/**
 * X42.33(b) — STATICS-ON-SIGHT. The 1,197-row "unresolved" pile on the
 * Mundra run was STARVATION, not ambiguity: sweeps (vessel_inradius) return
 * no dwt, statics live behind vessel_info (1 credit), and nothing ever
 * called it. Datalastic credits are unlimited (Artem, 2026-08-07) — the
 * frugality design inverts to fetch-on-sight: EVERY discovered hull the
 * registry can't size gets vessel_info NOW, and the answer writes BACK to
 * the registry (X42.22 doctrine extended from identity to statics: pay
 * once, know forever).
 *
 * X42.34(S2): the trigger WIDENED from dwt-null to ANY missing static
 * (dwt / summer_draft_m / built_year) — the Mundra session proved
 * summer_draft_m never fills for already-sized hulls, so every candidate
 * priced on assumed design draft and no port-draft check ever ran. The
 * statics_checked_at marker (0094) bounds it: a vendor-miss hull is checked
 * ONCE, never re-pounded; a dwt-less hull re-checks after 30 days (dwt is
 * load-bearing; a vendor that gains her later fills her).
 *
 * Write doctrine mirrors the sweep's stub rule: match by IMO before insert;
 * a matched row gets ONLY its null fields filled — statics never downgrade
 * a stronger stored value. The only ceiling is the shared vendor pool
 * (X42.33-l), which vendorFetch enforces.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { pool } from "@/lib/concurrency";
import { DatalasticProvider, type VesselStatics } from "@/lib/ais/provider";

/** X42.34(S2): a dwt-less hull re-checks after this — never sooner. */
export const STATICS_RECHECK_DWT_MS = 30 * 86_400_000;

export interface StaticsStats {
  checked: number;
  /** already sized in the registry — no vendor call spent */
  already_static: number;
  fetched: number;
  written: number;
  /** the vendor carries nothing for the hull (404 / statics-free envelope) */
  vendor_miss: number;
  /** X44.6: needed a call, never got one — the stage's time budget ran out
   *  first. These are NOT misses and are never stamped: they stay unchecked so
   *  the next slice picks them up. Loud by construction. */
  deferred: number;
  errors: string[];
  /** the fetched statics by imo — the caller merges them in-memory even on a
   *  dry run (a dry run never WRITES, but its own fleet rows still size) */
  resolved: Map<number, VesselStatics>;
}

export function emptyStaticsStats(): StaticsStats {
  return { checked: 0, already_static: 0, fetched: 0, written: 0, vendor_miss: 0, deferred: 0, errors: [], resolved: new Map() };
}

/**
 * Ensure every imo in the list has registry statics. Fetches vessel_info for
 * the ones missing (or dwt-null) and writes dwt / built_year /
 * summer_draft_m back — NULL-fill only. `fetchOne` is the test seam and the
 * ShipFinder-shaped future; production default is Datalastic vessel_info.
 */
export async function ensureStatics(
  db: SupabaseClient,
  imos: number[],
  opts: {
    fetchOne?: (imo: number) => Promise<VesselStatics | null>;
    /** caller's persist gate — a dry run must not mutate the registry */
    persist?: boolean;
    /** X44.6 — the stage's WALL-CLOCK budget in ms. The Orlivka run proved an
     *  unbounded statics stage is a run-killer: once the circle read stopped
     *  truncating, `needed` went from ~500 hulls to thousands, the stage ran
     *  past the 300 s platform ceiling, and the whole run died writing NOTHING
     *  — no board at all, which reads to the desk exactly like an empty market.
     *  A bounded stage that names what it could not reach beats an unbounded
     *  one that reaches everything and dies. Pass the imos PRIORITY-ORDERED:
     *  the budget is spent from the front of the list. */
    budgetMs?: number;
  } = {},
): Promise<StaticsStats> {
  const stats = emptyStaticsStats();
  const unique = [...new Set(imos.filter((i) => Number.isFinite(i) && i > 0))];
  stats.checked = unique.length;
  if (!unique.length) return stats;
  const fetchOne = opts.fetchOne ?? ((imo: number) => new DatalasticProvider().vesselInfo(imo));
  const persist = opts.persist !== false;

  // what the registry already knows
  const known = new Map<number, { dwt: number | null; built_year: number | null; summer_draft_m: number | null; statics_checked_at: string | null }>();
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await db
      .from("vessels")
      .select("imo, dwt, built_year, summer_draft_m, statics_checked_at")
      .in("imo", unique.slice(i, i + 200));
    if (error) throw new Error(`statics registry read: ${error.message}`);
    for (const r of data ?? []) known.set(r.imo as number, r as never);
  }
  const needed = unique.filter((imo) => {
    const row = known.get(imo);
    if (!row) return true; // absent entirely — starvation
    // X42.34(S2): ANY missing static triggers — but a checked hull is not
    // re-pounded; only a dwt-less one re-checks, after 30 days
    const missing = row.dwt == null || row.summer_draft_m == null || row.built_year == null;
    if (!missing) { stats.already_static++; return false; }
    if (row.statics_checked_at == null) return true; // never checked
    const recheckable = row.dwt == null && Date.now() - Date.parse(row.statics_checked_at) > STATICS_RECHECK_DWT_MS;
    if (!recheckable) { stats.already_static++; return false; }
    return true;
  });

  const fetched = new Map<number, VesselStatics>();
  /** hulls whose call ERRORED (429/timeout/network) — an error is not an
   *  answer, and stamping it "checked" silenced the hull for 30 days. The 429
   *  storm did exactly that to 2,107 hulls, which is why the Orlivka board
   *  came back all handies: the coasters were unsized because a failed call
   *  had been recorded as the vendor's word. */
  const erred = new Set<number>();
  // X44.6 — spend the budget from the FRONT of the caller's ordering, and stop
  // starting work once it is gone. In-flight calls finish; unstarted hulls are
  // counted as deferred and left unstamped, so the next slice retries them.
  const deadline = opts.budgetMs != null ? Date.now() + opts.budgetMs : Infinity;
  const deferredImos: number[] = [];
  await pool(needed, 8, async (imo) => { // the vendor pool bounds the wire; this bounds the stage
    if (Date.now() >= deadline) { deferredImos.push(imo); return; }
    try {
      const s = await fetchOne(imo);
      if (s == null) { stats.vendor_miss++; return; }
      stats.fetched++;
      fetched.set(imo, s);
      stats.resolved.set(imo, s);
    } catch (e) {
      erred.add(imo);
      stats.errors.push(`statics ${imo}: ${(e as Error).message.slice(0, 120)}`);
    }
  });
  const deferredSet = new Set(deferredImos);
  stats.deferred = deferredSet.size;
  if (stats.deferred) {
    stats.errors.push(`statics budget exhausted after ${opts.budgetMs} ms — ${stats.deferred} hull(s) never asked; they stay UNCHECKED and re-queue on the next slice (X44.6)`);
  }
  if (!persist || !fetched.size) return stats;

  for (const [imo, s] of fetched) {
    const existing = known.get(imo);
    if (existing) {
      // NULL-fill only — a stored particular is never downgraded by the vendor
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString(), statics_checked_at: new Date().toISOString() };
      if (existing.dwt == null && s.dwt != null) patch.dwt = Math.round(s.dwt);
      if (existing.built_year == null && s.builtYear != null) patch.built_year = s.builtYear;
      if (existing.summer_draft_m == null && s.draughtMaxM != null) patch.summer_draft_m = s.draughtMaxM;
      const { error } = await db.from("vessels").update(patch).eq("imo", imo);
      if (error) stats.errors.push(`statics write ${imo}: ${error.message}`);
      else stats.written++;
    } else {
      const { error } = await db.from("vessels").insert({
        imo,
        name: s.name ?? `imo ${imo}`,
        dwt: s.dwt != null ? Math.round(s.dwt) : null,
        built_year: s.builtYear,
        summer_draft_m: s.draughtMaxM,
        identity_kind: "imo",
        identity_confidence: "ais_statics",
        statics_checked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      if (error) stats.errors.push(`statics insert ${imo}: ${error.message}`);
      else stats.written++;
    }
  }
  // X42.34(S2): a vendor MISS on a registry-known hull stamps the check —
  // never re-pounded on the next run (absent hulls leave no row to stamp;
  // the sweep's own stub insert is their row)
  if (persist) {
    // a DEFERRED hull was never asked — stamping her would be a lie that costs
    // her every future run (0094's marker means "the vendor answered")
    // stamp ONLY a true vendor ANSWER (an empty envelope is an answer; a 429
    // or timeout is not) — errored hulls stay unstamped and re-queue
    const missedKnown = needed.filter((imo) => known.has(imo) && !fetched.has(imo) && !deferredSet.has(imo) && !erred.has(imo));
    for (const imo of missedKnown) {
      const { error } = await db.from("vessels").update({ statics_checked_at: new Date().toISOString() }).eq("imo", imo).is("statics_checked_at", null);
      if (error) stats.errors.push(`statics miss-stamp ${imo}: ${error.message}`);
    }
  }
  return stats;
}
