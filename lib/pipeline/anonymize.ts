import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * The anonymizer — the ONLY door from the private plane to the shared plane
 * (SOW F3, §4.3). Deterministic code; wall rules enforced mechanically:
 *
 *   identity → vessel class + DWT bucket (via IMO registry lookup)
 *   companies / free text / subjects → dropped (never leave the private plane)
 *   timestamps → dates (observed_on), never times
 *   own-origin + quarantined → skipped
 *   private observations → publish_after = observed_at + 24h
 *   contributor identity → salted hash (ANON_SALT), used only for k-counting
 *
 * Index publication follows HIERARCHICAL k-anonymity: publish at the coarsest
 * grain with ≥3 distinct contributors. v0 grains: cell → vessel class
 * (route/basin grains arrive when region mapping is populated — documented).
 * Nothing cross-tenant below k=3 at any grain. The private plane has no n-gate.
 */

const PUBLISHABLE_FACT_TYPES = ["quote", "open_tonnage", "fixture_report", "cargo_order"];
const DELAY_HOURS = 24;
const K_MIN = 3;
const METHOD_VERSION = "index-v0.1";

function dwtBucket(dwt: number | null | undefined): string | null {
  if (!dwt) return null;
  if (dwt < 40000) return "<40k";
  if (dwt < 55000) return "40-55k";
  if (dwt < 67000) return "55-65k";
  if (dwt < 85000) return "65-85k";
  return ">85k";
}

function contributorHash(tenantId: string): Buffer {
  const salt = process.env.ANON_SALT;
  if (!salt) throw new Error("ANON_SALT not configured");
  return createHash("sha256").update(`${tenantId}:${salt}`).digest();
}

export interface AnonymizeStats {
  candidates: number;
  published: number;
  skipped_no_class: number;
  snapshots_written: number;
  cells_suppressed: number;
  errors: string[];
}

export async function runAnonymizer(): Promise<AnonymizeStats> {
  const db = supabaseAdmin();
  const stats: AnonymizeStats = { candidates: 0, published: 0, skipped_no_class: 0, snapshots_written: 0, cells_suppressed: 0, errors: [] };

  // --- Phase 1: private → shared (delay queue) ---
  const cutoff = new Date(Date.now() - DELAY_HOURS * 3600_000).toISOString();
  const { data: candidates, error } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, market_cell_id, observed_at")
    .in("fact_type", PUBLISHABLE_FACT_TYPES)
    .eq("is_own_origin", false)
    .eq("quarantined", false)
    .lte("observed_at", cutoff)
    .limit(500);
  if (error) throw new Error(`candidate fetch failed: ${error.message}`);
  stats.candidates = candidates?.length ?? 0;

  // vessel class lookup for IMO-tagged rows
  const imos = [...new Set((candidates ?? []).map((c) => c.imo).filter(Boolean))];
  const vesselByImo = new Map<number, { vessel_class: string | null; dwt: number | null }>();
  if (imos.length > 0) {
    const { data: vs } = await db.from("vessels").select("imo, vessel_class, dwt").in("imo", imos);
    for (const v of vs ?? []) vesselByImo.set(v.imo, v);
  }

  for (const c of candidates ?? []) {
    const p = (c.payload ?? {}) as Record<string, unknown>;
    if (typeof p.value !== "number") continue; // free-text-only facts never cross the wall
    const vessel = c.imo ? vesselByImo.get(c.imo) : null;
    if (c.imo && !vessel?.vessel_class) { stats.skipped_no_class++; continue; } // can't strip identity safely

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
      contributor_hash: contributorHash(c.tenant_id),
      publish_after: new Date(new Date(c.observed_at).getTime() + DELAY_HOURS * 3600_000).toISOString(),
      source_evidence_id: c.id,
    });
    if (insErr) {
      if (insErr.code === "23505") continue; // already anonymized — idempotent
      stats.errors.push(`${c.id}: ${insErr.message}`);
    } else stats.published++;
  }

  // --- Phase 2: index snapshots with hierarchical k-anonymity ---
  const now = new Date().toISOString();
  const { data: obs } = await db
    .from("market_observations")
    .select("market_cell_id, vessel_class, value, observed_on, contributor_hash")
    .lte("publish_after", now)
    .not("market_cell_id", "is", null)
    .not("value", "is", null);

  const byCell = new Map<number, typeof obs>();
  for (const o of obs ?? []) {
    const k = o.market_cell_id as number;
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k)!.push(o);
  }

  const { data: cells } = await db.from("market_cells").select("id, vessel_class, base_half_life_hours");
  const cellInfo = new Map((cells ?? []).map((c) => [c.id, c]));

  const writeSnapshot = async (cellId: number, rows: NonNullable<typeof obs>, grain: string) => {
    const contributors = new Set(rows.map((r) => (r.contributor_hash as Buffer).toString("hex")));
    const published = contributors.size >= K_MIN;
    const halfLife = cellInfo.get(cellId)?.base_half_life_hours ?? 96;
    // recency-weighted level (decay weights, same function family as SQL decayed_score)
    let wSum = 0, vSum = 0, m2 = 0;
    const weights = rows.map((r) => {
      const ageH = (Date.now() - new Date(r.observed_on).getTime()) / 3600_000;
      return Math.exp(-Math.LN2 * ageH / halfLife);
    });
    rows.forEach((r, i) => { wSum += weights[i]; vSum += (r.value as number) * weights[i]; });
    const level = wSum > 0 ? vSum / wSum : null;
    if (level != null) {
      const mean = level;
      m2 = rows.reduce((a, r, i) => a + weights[i] * ((r.value as number) - mean) ** 2, 0) / (wSum || 1);
    }
    const { error: sErr } = await db.from("market_index_snapshots").insert({
      market_cell_id: cellId,
      level: level != null ? Math.round(level * 1000) / 1000 : null,
      spread: level != null ? Math.round(Math.sqrt(m2) * 1000) / 1000 : null,
      grain,
      n_observations: rows.length,
      n_contributors: contributors.size,
      effective_half_life_hours: halfLife,
      is_published: published,
      method_version: METHOD_VERSION,
    });
    if (sErr) stats.errors.push(`snapshot ${cellId}/${grain}: ${sErr.message}`);
    else { stats.snapshots_written++; if (!published) stats.cells_suppressed++; }
  };

  for (const [cellId, rows] of byCell) {
    await writeSnapshot(cellId, rows!, "cell");
  }
  // class grain: pool across cells of the same vessel class
  const byClass = new Map<string, NonNullable<typeof obs>>();
  for (const [cellId, rows] of byCell) {
    const cls = cellInfo.get(cellId)?.vessel_class;
    if (!cls) continue;
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls)!.push(...rows!);
  }
  for (const rows of byClass.values()) {
    const cellIds = [...new Set(rows.map((r) => r.market_cell_id as number))];
    await writeSnapshot(cellIds[0], rows, "class"); // representative cell; grain column carries meaning
  }

  await db.from("audit_log").insert({ actor: "worker:anonymize", tool_call: { stats } });
  return stats;
}
