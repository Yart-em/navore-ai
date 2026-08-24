import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

/**
 * The anonymizer — the ONLY door from the private plane to the shared plane
 * (SOW F3, §4.3). Review fixes baked in:
 *   - #5  contributor_hash sent as PostgREST bytea "\\x<hex>" — a raw Node
 *         Buffer JSON-serializes wrong and EVERY insert would have failed
 *   - #9  starvation cursor: evidence.anonymized_at, ordered by observed_at;
 *         re-runs never re-fetch the same 500-row backlog
 *   - #6  loud warning when zero cells aggregate (market_cell_id pipeline)
 *   - class-grain snapshots write vessel_class explicitly (no arbitrary cell)
 *
 * X55.6: this plane (market_observations / market_index_snapshots) is on
 * LIFE-SUPPORT. The 2026-07-26 pivot made the identified `market_*` released
 * plane + `signals_models` the model; the level-reading consumers were
 * repointed there (registry market_read / timing_verdict level /
 * run_cargo_matching / signals_impact). What still reads here — the dated
 * series consumers (timing_verdict momentum, cellTrendFeeds, backtest's
 * realized level, the watcher's cell-move trail) — carries a "repoint
 * pending" comment naming what's missing. This worker and its cron retire
 * with the LAST consumer, and the plane grows NO new consumers until then.
 *
 * Starvation, round two (#4): the #9 cursor only advanced for rows that were
 * published or explicitly dropped. `skipped_no_class` rows kept anonymized_at
 * NULL, so they stayed candidates forever. Once vessels-without-a-class
 * outnumbered BATCH, the oldest-first window filled entirely with rows that
 * could never publish and fresh evidence never got anonymized at all — the
 * exact failure #9 was supposed to end, re-entering through a different door.
 *
 * The cursor now advances for EVERY terminal outcome, and rows parked for a
 * recoverable reason carry `anonymize_skip_reason` so phase 0 can re-open them
 * when the reason lifts. "Skipped" is a park, not a discard.
 */

const PUBLISHABLE_FACT_TYPES = ["quote", "open_tonnage", "fixture_report", "cargo_order"];
const DELAY_HOURS = 24;
export const K_MIN = 3;
const METHOD_VERSION = "index-v0.2";
const BATCH = 500;
const REOPEN_BATCH = 2000;

/**
 * The k-anonymity gate (SOW §4.3), as a pure function: a snapshot publishes
 * only when at least K_MIN DISTINCT contributors stand behind it. Exported so
 * the eval harness scores THIS rule, never a re-implementation of it.
 */
export function kAnonymityPass(contributorHashes: Iterable<string>): boolean {
  return new Set(contributorHashes).size >= K_MIN;
}

/**
 * Why a candidate got a terminal anonymized_at without being published.
 * Only NO_CLASS is recoverable — the vessel may gain a class later — so only it
 * is re-opened. NOT_NUMERIC is a statement about the fact itself and will never
 * become publishable.
 */
const SKIP_NO_CLASS = "no_vessel_class";
const SKIP_NOT_NUMERIC = "not_numeric";

export interface PublicationInput {
  imo: number | null;
  vessel_class: string | null;
}
export interface PublicationOutcome {
  decision: "publish" | "park";
  reason: string | null;
}

/**
 * The class gate, as a pure function: a candidate PARKS (recoverable) only
 * when it HAS an imo and the registry has no vessel_class. A row with no imo
 * publishes with a null class — the gate is class-based, not identity-based.
 * Exported so the eval harness scores THIS rule, never a re-implementation.
 */
export function publicationDecision({ imo, vessel_class }: PublicationInput): PublicationOutcome {
  if (imo != null && !vessel_class) {
    return { decision: "park", reason: SKIP_NO_CLASS };
  }
  return { decision: "publish", reason: null };
}

function dwtBucket(dwt: number | null | undefined): string | null {
  if (!dwt) return null;
  // X13.1: the ladder extends down to barges and coasters — labels name
  // their exact edges (the "55-65k spanning to <67k" lesson, applied downward).
  if (dwt < 3000) return "<3k";           // barge_pusher
  if (dwt < 7500) return "3-7.5k";        // sea_river (river-capable subset of coasters)
  if (dwt < 10000) return "7.5-10k";      // coaster (upper band)
  if (dwt < 28000) return "10-28k";       // small_handy
  if (dwt < 40000) return "28-40k";
  if (dwt < 55000) return "40-55k";
  if (dwt < 67000) return "55-67k"; // labels must match edges (was "55-65k" spanning to <67k)
  if (dwt < 85000) return "67-85k";
  return ">85k";
}

function contributorHashHex(tenantId: string): string {
  const salt = process.env.ANON_SALT;
  if (!salt) throw new Error("ANON_SALT not configured");
  return `\\x${createHash("sha256").update(`${tenantId}:${salt}`).digest("hex")}`;
}

/** Exported for tests. */
export { dwtBucket, contributorHashHex };

export interface AnonymizeStats {
  candidates: number;
  published: number;
  skipped_no_class: number;
  /** Rows parked for a missing vessel class whose vessel has since gained one. */
  reopened: number;
  snapshots_written: number;
  cells_suppressed: number;
  warnings: string[];
  errors: string[];
}

export async function runAnonymizer(): Promise<AnonymizeStats> {
  const db = supabaseAdmin();
  const stats: AnonymizeStats = { candidates: 0, published: 0, skipped_no_class: 0, reopened: 0, snapshots_written: 0, cells_suppressed: 0, warnings: [], errors: [] };

  /** Advance the cursor. Errors go to stats — a stalled cursor starves the queue. */
  const closeCandidate = async (id: string, reason: string | null): Promise<boolean> => {
    const { error: updErr } = await db
      .from("evidence")
      .update({ anonymized_at: new Date().toISOString(), anonymize_skip_reason: reason })
      .eq("id", id);
    if (updErr) {
      stats.errors.push(`${id}: cursor update failed: ${updErr.message}`);
      return false;
    }
    return true;
  };

  // --- Phase 0: re-open rows parked on a missing vessel class ---
  // A vessel gains a class when the registry seed lands or an operator fills it
  // in. Its parked evidence has to come back into the queue at that point, or
  // "park" quietly means "discard".
  const { data: parked, error: parkedErr } = await db
    .from("evidence")
    .select("id, imo")
    .eq("anonymize_skip_reason", SKIP_NO_CLASS)
    .not("imo", "is", null)
    .limit(REOPEN_BATCH);
  if (parkedErr) {
    stats.errors.push(`parked fetch failed: ${parkedErr.message}`);
  } else if ((parked ?? []).length > 0) {
    const parkedImos = [...new Set((parked ?? []).map((p) => p.imo as number))];
    const { data: classedVessels, error: classedErr } = await db
      .from("vessels")
      .select("imo")
      .in("imo", parkedImos)
      .not("vessel_class", "is", null);
    if (classedErr) {
      stats.errors.push(`parked vessel lookup failed: ${classedErr.message}`);
    } else {
      const classed = new Set((classedVessels ?? []).map((v) => v.imo as number));
      const reopen = (parked ?? []).filter((p) => classed.has(p.imo as number)).map((p) => p.id as string);
      if (reopen.length > 0) {
        const { error: reopenErr } = await db
          .from("evidence")
          .update({ anonymized_at: null, anonymize_skip_reason: null })
          .in("id", reopen);
        if (reopenErr) stats.errors.push(`re-open failed: ${reopenErr.message}`);
        else stats.reopened = reopen.length;
      }
    }
  }

  // --- Phase 1: private → shared (cursor + delay queue) ---
  const cutoff = new Date(Date.now() - DELAY_HOURS * 3600_000).toISOString();
  const { data: candidates, error } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, market_cell_id, observed_at")
    .in("fact_type", PUBLISHABLE_FACT_TYPES)
    .eq("is_own_origin", false)
    .eq("quarantined", false)
    .is("anonymized_at", null)              // fix #9: never re-fetch the backlog
    .lte("observed_at", cutoff)
    .order("observed_at", { ascending: true })
    .limit(BATCH);
  if (error) throw new Error(`candidate fetch failed: ${error.message}`);
  stats.candidates = candidates?.length ?? 0;

  const imos = [...new Set((candidates ?? []).map((c) => c.imo).filter(Boolean))];
  const vesselByImo = new Map<number, { vessel_class: string | null; dwt: number | null }>();
  if (imos.length > 0) {
    const { data: vs } = await db.from("vessels").select("imo, vessel_class, dwt").in("imo", imos);
    for (const v of vs ?? []) vesselByImo.set(v.imo, v);
  }

  for (const c of candidates ?? []) {
    const p = (c.payload ?? {}) as Record<string, unknown>;
    if (typeof p.value !== "number") {
      // free-text-only facts never cross the wall — terminal, never re-opened
      await closeCandidate(c.id, SKIP_NOT_NUMERIC);
      continue;
    }
    const vessel = c.imo ? vesselByImo.get(c.imo) : null;
    const pubDecision = publicationDecision({ imo: c.imo, vessel_class: vessel?.vessel_class ?? null });
    if (pubDecision.decision === "park") {
      // Park, do not abandon: the cursor advances so this row stops occupying a
      // slot in every future oldest-first batch, and the reason lets phase 0
      // bring it back the moment the vessel gains a class.
      await closeCandidate(c.id, pubDecision.reason!);
      stats.skipped_no_class++;
      continue;
    }

    const { error: insErr } = await db.from("market_observations").insert({
      fact_type: c.fact_type,
      vessel_class: vessel?.vessel_class ?? null,
      dwt_bucket: dwtBucket(vessel?.dwt),
      market_cell_id: c.market_cell_id,
      value: p.value,
      unit: p.unit ?? null,
      currency: p.currency ?? null,
      observed_on: c.observed_at.slice(0, 10),
      source_tier: 2,
      contributor_hash: contributorHashHex(c.tenant_id),
      publish_after: new Date(new Date(c.observed_at).getTime() + DELAY_HOURS * 3600_000).toISOString(),
      source_evidence_id: c.id,
    });
    if (insErr) {
      if (insErr.code === "23505") {
        // Already published by an earlier run (mo_source_evidence_uidx) — the
        // cursor simply never caught up. Terminal.
        await closeCandidate(c.id, null);
        continue;
      }
      stats.errors.push(`${c.id}: ${insErr.message}`);
      // Leave anonymized_at NULL: this one deserves a retry, unlike a park.
    } else {
      stats.published++;
      await closeCandidate(c.id, null);
    }
  }

  if (stats.skipped_no_class > 0) {
    stats.warnings.push(
      `${stats.skipped_no_class} candidate(s) parked with no vessel_class. They are out of the ` +
      `oldest-first window and will be re-opened automatically once the vessel gains a class — ` +
      `a persistently large number means the vessel registry seed is missing (checklist 5.1).`,
    );
  }

  // --- Phase 2: index snapshots with hierarchical k-anonymity ---
  const now = new Date().toISOString();
  const { data: obs } = await db
    .from("market_observations")
    .select("market_cell_id, vessel_class, value, observed_on, contributor_hash")
    .lte("publish_after", now)
    .not("market_cell_id", "is", null)
    .not("value", "is", null);

  if ((obs ?? []).length === 0) {
    stats.warnings.push(
      "ZERO publishable observations with market_cell_id — index is empty. " +
      "Check: resolver cell-resolution warning, evidence volume, 24h delay.",
    );
  }

  const byCell = new Map<number, NonNullable<typeof obs>>();
  for (const o of obs ?? []) {
    const k = o.market_cell_id as number;
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k)!.push(o);
  }

  const { data: cells } = await db.from("market_cells").select("id, vessel_class, base_half_life_hours");
  const cellInfo = new Map((cells ?? []).map((c) => [c.id, c]));

  const writeSnapshot = async (
    cellId: number | null, vesselClass: string | null,
    rows: NonNullable<typeof obs>, grain: string,
  ) => {
    const contributors = new Set(rows.map((r) => String(r.contributor_hash)));
    const published = kAnonymityPass(contributors);
    const halfLife = (cellId ? cellInfo.get(cellId)?.base_half_life_hours : null) ?? 96;
    let wSum = 0, vSum = 0;
    const weights = rows.map((r) => {
      const ageH = (Date.now() - new Date(r.observed_on).getTime()) / 3600_000;
      return Math.exp(-Math.LN2 * ageH / halfLife);
    });
    rows.forEach((r, i) => { wSum += weights[i]; vSum += (r.value as number) * weights[i]; });
    const level = wSum > 0 ? vSum / wSum : null;
    const m2 = level != null
      ? rows.reduce((a, r, i) => a + weights[i] * ((r.value as number) - level) ** 2, 0) / (wSum || 1)
      : null;

    const { error: sErr } = await db.from("market_index_snapshots").insert({
      market_cell_id: cellId,
      vessel_class: vesselClass,
      level: level != null ? Math.round(level * 1000) / 1000 : null,
      spread: m2 != null ? Math.round(Math.sqrt(m2) * 1000) / 1000 : null,
      grain,
      n_observations: rows.length,
      n_contributors: contributors.size,
      effective_half_life_hours: halfLife,
      is_published: published,
      method_version: METHOD_VERSION,
    });
    if (sErr) stats.errors.push(`snapshot ${grain}: ${sErr.message}`);
    else { stats.snapshots_written++; if (!published) stats.cells_suppressed++; }
  };

  for (const [cellId, rows] of byCell) {
    await writeSnapshot(cellId, cellInfo.get(cellId)?.vessel_class ?? null, rows, "cell");
  }
  // class grain: pool across cells of the same vessel class
  const byClass = new Map<string, NonNullable<typeof obs>>();
  for (const [cellId, rows] of byCell) {
    const cls = cellInfo.get(cellId)?.vessel_class;
    if (!cls) continue;
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls)!.push(...rows);
  }
  for (const [cls, rows] of byClass) {
    await writeSnapshot(null, cls, rows, "class");
  }

  await appendAuditLog(db, "worker:anonymize", { stats });
  return stats;
}
