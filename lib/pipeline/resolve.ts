import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

/**
 * Zone 3: entity resolution → common-root dedup → noisy-OR corroboration.
 * Fully deterministic — NO LLM (SOW F3/F4). Review fixes baked in:
 *   - #8  σ computed per (unit, currency) partition — never mixed units
 *   - #15 exact-name link requires DWT corroboration (±10%); without it the
 *         match is capped at 0.85 → human merge queue, never auto-linked
 *   - #6  market_cell resolution (vessel_class → seeded class cell) with LOUD
 *         logging when nothing resolves — the index must not be silently empty
 */

const MERGE_CONFIDENCE = 0.9;
const DWT_REQUIRED_CONFIDENCE = 0.85; // without DWT corroboration → merge queue
const WINDOW_DAYS = 14;
const TIER_WEIGHT: Record<number, number> = { 0: 0.4, 1: 1.0, 2: 0.7 };

interface EvidenceRow {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  imo: number | null;
  market_cell_id: number | null;
  observed_at: string;
  base_confidence: number | null;
  is_own_origin: boolean;
  quarantined: boolean;
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function subjectKey(imo: number | null, subject: string | null): string | null {
  if (imo) return `imo:${imo}`;
  if (subject) return `name:${normalizeName(subject)}`;
  return null;
}

function rootSignature(r: EvidenceRow): string {
  const p = r.payload ?? {};
  const day = r.observed_at.slice(0, 10);
  const subj = normalizeName(String(p.subject ?? ""));
  const val = p.value != null ? String(p.value) : "noval";
  const unit = p.unit != null ? String(p.unit) : "nou nit";
  return `${r.fact_type}|${subj}|${val}|${unit}|${day}`;
}

/** Exported for tests — the corroboration math, pure. */
export function noisyOr(items: { confidence: number; weight: number }[]): number {
  let product = 1;
  for (const { confidence, weight } of items) {
    product *= 1 - Math.min(Math.max(confidence, 0), 1) * weight;
  }
  return Math.round((1 - product) * 1000) / 1000;
}

export interface ResolveStats {
  resolved_imo: number;
  merge_queue: number;
  cells_resolved: number;
  facets_upserted: number;
  outliers_quarantined: number;
  warnings: string[];
  errors: string[];
}

export async function runResolveBatch(): Promise<ResolveStats> {
  const db = supabaseAdmin();
  const stats: ResolveStats = { resolved_imo: 0, merge_queue: 0, cells_resolved: 0, facets_upserted: 0, outliers_quarantined: 0, warnings: [], errors: [] };

  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const { data: rows, error } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, market_cell_id, observed_at, base_confidence, is_own_origin, quarantined")
    .gte("observed_at", since);
  if (error) throw new Error(`evidence fetch failed: ${error.message}`);

  const usable = (rows ?? []).filter((r) => !r.is_own_origin && !r.quarantined) as EvidenceRow[];

  // ---------- 1. Entity resolution ----------
  const unresolved = usable.filter((r) => !r.imo && typeof r.payload?.subject === "string" && r.payload.subject);
  const subjects = [...new Set(unresolved.map((r) => normalizeName(String(r.payload.subject))))];

  const aliasByName = new Map<string, { imo: number | null; confidence: number }>();
  const { data: aliases } = await db.from("vessel_aliases").select("alias, imo, confidence");
  for (const a of aliases ?? []) aliasByName.set(normalizeName(a.alias), { imo: a.imo, confidence: a.confidence });

  const { data: registry } = await db.from("vessels").select("imo, name, dwt, vessel_class");
  const registryByName = new Map((registry ?? []).map((v) => [normalizeName(v.name), v]));
  const vesselByImo = new Map((registry ?? []).map((v) => [v.imo, v]));

  if (subjects.length > 0 && (registry ?? []).length === 0) {
    stats.warnings.push("vessel registry is EMPTY — resolution cannot run; procure the registry seed (checklist 5.1)");
  }

  for (const subject of subjects) {
    if (aliasByName.has(subject)) continue;
    const match = registryByName.get(subject);
    if (!match) {
      await db.from("vessel_aliases").upsert(
        { alias: subject, imo: null, confidence: 0.5, source: "extractor" },
        { onConflict: "alias", ignoreDuplicates: true },
      );
      aliasByName.set(subject, { imo: null, confidence: 0.5 });
      stats.merge_queue++;
      continue;
    }
    // fix #15: exact name alone is NOT enough (two vessels share names).
    // DWT corroboration (±10%) earns 0.9; without it cap at 0.85 → merge queue.
    const payloadDwt = unresolved.find(
      (r) => normalizeName(String(r.payload.subject)) === subject && r.payload.unit === "dwt" && typeof r.payload.value === "number",
    )?.payload.value as number | undefined;
    const dwtAgrees =
      payloadDwt != null && match.dwt != null &&
      Math.abs(payloadDwt - match.dwt) / match.dwt <= 0.1;
    const confidence = dwtAgrees ? MERGE_CONFIDENCE : DWT_REQUIRED_CONFIDENCE;
    await db.from("vessel_aliases").upsert(
      { alias: subject, imo: match.imo, confidence, source: dwtAgrees ? "registry-name+dwt" : "registry-name-only" },
      { onConflict: "alias,imo", ignoreDuplicates: true },
    );
    aliasByName.set(subject, { imo: match.imo, confidence });
    if (confidence < MERGE_CONFIDENCE) stats.merge_queue++;
  }

  for (const r of unresolved) {
    const match = aliasByName.get(normalizeName(String(r.payload.subject)));
    if (match?.imo && match.confidence >= MERGE_CONFIDENCE) {
      await db.from("evidence").update({ imo: match.imo }).eq("id", r.id);
      r.imo = match.imo;
      stats.resolved_imo++;
    }
  }

  // ---------- 1b. Market-cell resolution (fix #6) ----------
  const { data: classCells } = await db.from("market_cells").select("id, vessel_class").is("route_id", null);
  const cellByClass = new Map((classCells ?? []).map((c) => [c.vessel_class, c.id]));
  if (cellByClass.size === 0) {
    stats.warnings.push("NO class-level market_cells seeded — index/decay half of Zone 3 is unpopulated");
  }
  for (const r of usable) {
    if (r.imo && !r.market_cell_id) {
      const cls = vesselByImo.get(r.imo)?.vessel_class;
      const cellId = cls ? cellByClass.get(cls) : undefined;
      if (cellId) {
        await db.from("evidence").update({ market_cell_id: cellId }).eq("id", r.id);
        stats.cells_resolved++;
      }
    }
  }

  // ---------- 2. Common-root dedup + 3. noisy-OR corroboration ----------
  const groups = new Map<string, EvidenceRow[]>();
  for (const r of usable) {
    const key = subjectKey(r.imo, (r.payload?.subject as string) ?? null);
    if (!key) continue;
    const gk = `${r.tenant_id}|${r.fact_type}|${key}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk)!.push(r);
  }

  for (const [gk, members] of groups) {
    const [tenantId, factType, sKey] = gk.split("|");

    const roots = new Map<string, EvidenceRow>();
    for (const r of members) {
      const sig = rootSignature(r);
      const existing = roots.get(sig);
      if (!existing || (r.base_confidence ?? 0) > (existing.base_confidence ?? 0)) roots.set(sig, r);
    }

    // fix #8: σ per (unit, currency) partition — never across units
    const byUnit = new Map<string, EvidenceRow[]>();
    for (const r of roots.values()) {
      if (typeof r.payload?.value !== "number") continue;
      const uk = `${r.payload.unit ?? "?"}|${r.payload.currency ?? "?"}`;
      if (!byUnit.has(uk)) byUnit.set(uk, []);
      byUnit.get(uk)!.push(r);
    }
    for (const partition of byUnit.values()) {
      if (partition.length < 3) continue;
      const vals = partition.map((r) => r.payload.value as number);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
      if (sd === 0) continue;
      for (const r of partition) {
        if (Math.abs((r.payload.value as number) - mean) > 3 * sd) {
          await db.from("evidence").update({ quarantined: true }).eq("id", r.id);
          roots.delete(rootSignature(r));
          stats.outliers_quarantined++;
        }
      }
    }

    const combined = noisyOr(
      [...roots.values()].map((r) => ({
        confidence: r.base_confidence ?? 0.5,
        weight: TIER_WEIGHT[(r.payload?.source_tier as number) ?? 2] ?? TIER_WEIGHT[2],
      })),
    );

    const times = members.map((r) => r.observed_at).sort();
    const imo = sKey.startsWith("imo:") ? Number(sKey.slice(4)) : null;
    const cellId = imo ? (cellByClass.get(vesselByImo.get(imo)?.vessel_class ?? "") ?? null) : null;

    const { error: upErr } = await db.from("evidence_facets").upsert(
      {
        tenant_id: tenantId, fact_type: factType, subject_key: sKey, imo,
        market_cell_id: cellId,
        combined_confidence: combined,
        n_logical_sources: roots.size,
        n_evidence: members.length,
        window_from: times[0], window_to: times[times.length - 1],
        computed_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,fact_type,subject_key" },
    );
    if (upErr) stats.errors.push(`${gk}: ${upErr.message}`);
    else stats.facets_upserted++;
  }

  if (stats.facets_upserted > 0 && stats.cells_resolved === 0) {
    stats.warnings.push("facets upserted but ZERO market cells resolved — index will stay empty; check vessel_class values against market_cells seed");
  }

  await appendAuditLog(db, "worker:resolve", { window_days: WINDOW_DAYS, stats });
  return stats;
}
