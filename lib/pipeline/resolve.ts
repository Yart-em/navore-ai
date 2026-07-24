import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * Zone 3: entity resolution → common-root dedup → noisy-OR corroboration.
 * Fully deterministic — NO LLM anywhere in this file (SOW F3/F4).
 *
 * Rules baked in:
 *   - Entity resolution: alias registry + exact registry match only;
 *     confidence < 0.9 → alias row for the human merge queue, NEVER a silent link
 *   - Common-root detection: identical subject+value+day facts collapse to ONE
 *     logical source before weighting (5 brokers forwarding 1 circular ≠ 5 sources)
 *   - Corroboration: noisy-OR per facet, tier-weighted, never averaged
 *   - ±3σ outliers → quarantined (only computed with n≥3 numeric values)
 *   - own-origin and already-quarantined evidence never feeds facets
 */

const MERGE_CONFIDENCE = 0.9;
const WINDOW_DAYS = 14;
const TIER_WEIGHT: Record<number, number> = { 0: 0.4, 1: 1.0, 2: 0.7 }; // telemetry | direct | broker

interface EvidenceRow {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  imo: number | null;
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

/** Common-root signature: same normalized subject + same value + same day = one source. */
function rootSignature(r: EvidenceRow): string {
  const p = r.payload ?? {};
  const day = r.observed_at.slice(0, 10);
  const subj = normalizeName(String(p.subject ?? ""));
  const val = p.value != null ? String(p.value) : "noval";
  return `${r.fact_type}|${subj}|${val}|${day}`;
}

export interface ResolveStats {
  resolved_imo: number;
  merge_queue: number;
  facets_upserted: number;
  outliers_quarantined: number;
  errors: string[];
}

export async function runResolveBatch(): Promise<ResolveStats> {
  const db = supabaseAdmin();
  const stats: ResolveStats = { resolved_imo: 0, merge_queue: 0, facets_upserted: 0, outliers_quarantined: 0, errors: [] };

  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const { data: rows, error } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, observed_at, base_confidence, is_own_origin, quarantined")
    .gte("observed_at", since);
  if (error) throw new Error(`evidence fetch failed: ${error.message}`);

  const usable = (rows ?? []).filter((r) => !r.is_own_origin && !r.quarantined) as EvidenceRow[];

  // ---------- 1. Entity resolution (deterministic, never silent below 0.9) ----------
  const unresolved = usable.filter((r) => !r.imo && typeof r.payload?.subject === "string" && r.payload.subject);
  const subjects = [...new Set(unresolved.map((r) => normalizeName(String(r.payload.subject))))];

  const aliasByName = new Map<string, { imo: number | null; confidence: number }>();
  if (subjects.length > 0) {
    const { data: aliases } = await db.from("vessel_aliases").select("alias, imo, confidence");
    for (const a of aliases ?? []) aliasByName.set(normalizeName(a.alias), { imo: a.imo, confidence: a.confidence });

    const { data: registry } = await db.from("vessels").select("imo, name");
    const registryByName = new Map((registry ?? []).map((v) => [normalizeName(v.name), v.imo]));

    for (const subject of subjects) {
      if (aliasByName.has(subject)) continue;
      const imo = registryByName.get(subject) ?? null;
      const confidence = imo ? MERGE_CONFIDENCE : 0.5; // exact registry match | unknown → merge queue
      await db.from("vessel_aliases").upsert(
        { alias: subject, imo, confidence, source: imo ? "registry-exact" : "extractor" },
        { onConflict: "alias,imo", ignoreDuplicates: true },
      );
      aliasByName.set(subject, { imo, confidence });
      if (!imo) stats.merge_queue++;
    }
  }

  for (const r of unresolved) {
    const match = aliasByName.get(normalizeName(String(r.payload.subject)));
    if (match?.imo && match.confidence >= MERGE_CONFIDENCE) {
      await db.from("evidence").update({ imo: match.imo }).eq("id", r.id);
      r.imo = match.imo;
      stats.resolved_imo++;
    }
  }

  // ---------- 2. Common-root dedup + 3. noisy-OR corroboration ----------
  const groups = new Map<string, EvidenceRow[]>(); // tenant|fact_type|subject_key → rows
  for (const r of usable) {
    const key = subjectKey(r.imo, (r.payload?.subject as string) ?? null);
    if (!key) continue;
    const gk = `${r.tenant_id}|${r.fact_type}|${key}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk)!.push(r);
  }

  for (const [gk, members] of groups) {
    const [tenantId, factType, sKey] = gk.split("|");

    // common-root: collapse identical signatures to one logical source (keep max confidence)
    const roots = new Map<string, EvidenceRow>();
    for (const r of members) {
      const sig = rootSignature(r);
      const existing = roots.get(sig);
      if (!existing || (r.base_confidence ?? 0) > (existing.base_confidence ?? 0)) roots.set(sig, r);
    }
    const logicalSources = [...roots.values()];

    // ±3σ outlier quarantine (numeric values only, n≥3)
    const numeric = logicalSources.filter((r) => typeof r.payload?.value === "number");
    if (numeric.length >= 3) {
      const vals = numeric.map((r) => r.payload.value as number);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
      if (sd > 0) {
        for (const r of numeric) {
          if (Math.abs((r.payload.value as number) - mean) > 3 * sd) {
            await db.from("evidence").update({ quarantined: true }).eq("id", r.id);
            stats.outliers_quarantined++;
            roots.delete(rootSignature(r));
          }
        }
      }
    }

    // noisy-OR: combined = 1 − Π(1 − cᵢ·w_tier) — copies never counted
    const tier = 2; // v0: broker-report default; payload.source_tier overrides when extractors emit it
    let product = 1;
    for (const r of roots.values()) {
      const c = Math.min(Math.max(r.base_confidence ?? 0.5, 0), 1);
      const t = (r.payload?.source_tier as number) ?? tier;
      product *= 1 - c * (TIER_WEIGHT[t] ?? TIER_WEIGHT[2]);
    }
    const combined = Math.round((1 - product) * 1000) / 1000;

    const times = members.map((r) => r.observed_at).sort();
    const imo = sKey.startsWith("imo:") ? Number(sKey.slice(4)) : null;

    const { error: upErr } = await db.from("evidence_facets").upsert(
      {
        tenant_id: tenantId,
        fact_type: factType,
        subject_key: sKey,
        imo,
        combined_confidence: combined,
        n_logical_sources: roots.size,
        n_evidence: members.length,
        window_from: times[0],
        window_to: times[times.length - 1],
        computed_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,fact_type,subject_key" },
    );
    if (upErr) stats.errors.push(`${gk}: ${upErr.message}`);
    else stats.facets_upserted++;
  }

  await db.from("audit_log").insert({
    actor: "worker:resolve",
    tool_call: { window_days: WINDOW_DAYS, stats },
  });

  return stats;
}
