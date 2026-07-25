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
 */

const PUBLISHABLE_FACT_TYPES = ["quote", "open_tonnage", "fixture_report", "cargo_order"];
const DELAY_HOURS = 24;
const K_MIN = 3;
const METHOD_VERSION = "index-v0.2";
const BATCH = 500;

function dwtBucket(dwt: number | null | undefined): string | null {
  if (!dwt) return null;
  if (dwt < 40000) return "<40k";
  if (dwt < 55000) return "40-55k";
  if (dwt < 67000) return "55-65k";
  if (dwt < 85000) return "65-85k";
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
  snapshots_written: number;
  cells_suppressed: number;
  warnings: string[];
  errors: string[];
}

export async function runAnonymizer(): Promise<AnonymizeStats> {
  const db = supabaseAdmin();
  const stats: AnonymizeStats = { candidates: 0, published: 0, skipped_no_class: 0, snapshots_written: 0, cells_suppressed: 0, warnings: [], errors: [] };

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
      await db.from("evidence").update({ anonymized_at: new Date().toISOString() }).eq("id", c.id);
      continue; // free-text-only facts never cross the wall
    }
    const vessel = c.imo ? vesselByImo.get(c.imo) : null;
    if (c.imo && !vessel?.vessel_class) { stats.skipped_no_class++; continue; }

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
        await db.from("evidence").update({ anonymized_at: new Date().toISOString() }).eq("id", c.id);
        continue;
      }
      stats.errors.push(`${c.id}: ${insErr.message}`);
    } else {
      stats.published++;
      await db.from("evidence").update({ anonymized_at: new Date().toISOString() }).eq("id", c.id);
    }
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
    const published = contributors.size >= K_MIN;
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
