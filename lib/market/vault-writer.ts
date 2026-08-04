/**
 * X41 — the vault's write path: segment → verbatim check → dedup → anchor
 * pins → contradiction gate → land. And the read path: coordinate retrieval
 * that refuses silent proxying.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { segmentMarketReport } from "./segment";
import { divergentPairs, adjudicateContradictions } from "./contradict";
import { retrieve, syndicationDedup, evidenceTier, type Coords, type VaultRow } from "./vault";

export interface VaultLanding {
  rows_landed: number;
  rows_rejected_verbatim: number;
  rows_rejected_window: number;
  rows_quarantined: number;
  spread_relations: number;
  pairs_adjudicated: number;
  rejected: { reason: string }[];
  model_calls: number;
  errors: string[];
}

function decayClassFor(sourceType: string, warRisk: string | null, unit: string): string {
  if (unit === "$/ldt") return "recycling_ldt";
  if (warRisk && warRisk !== "none" && warRisk !== "unspecified") return "war_zone_coaster";
  if (sourceType === "index") return "index";
  return "generic";
}

/**
 * Land one report into the vault. sourceType for desk-originated rows
 * (own_negotiation/own_fixture/refusal) is set by the CALLER — a report email
 * is never a desk pin by default.
 */
export async function landReportToVault(
  db: SupabaseClient,
  tenantId: string,
  input: {
    text: string;
    source: string;
    received_at: string;
    message_id?: string;
    source_type_override?: string;
    /** X41.5: a triangulation lands as derived_estimate ONLY with its method
     *  and inputs attached — it can never later masquerade as an observation */
    derived?: { method: string; inputs: unknown } | null;
  },
  opts?: {
    /** injected gates for tests — the write path runs without a model */
    segmentImpl?: typeof segmentMarketReport;
    adjudicateImpl?: typeof adjudicateContradictions;
  },
): Promise<VaultLanding> {
  const stats: VaultLanding = {
    rows_landed: 0, rows_rejected_verbatim: 0, rows_rejected_window: 0, rows_quarantined: 0,
    spread_relations: 0, pairs_adjudicated: 0, rejected: [], model_calls: 0, errors: [],
  };
  const segment = opts?.segmentImpl ?? segmentMarketReport;
  const adjudicate = opts?.adjudicateImpl ?? adjudicateContradictions;
  const receivedAt = new Date(input.received_at);

  const seg = await segment(input.text, receivedAt);
  stats.model_calls++;
  // the stat names what it counts: verbatim rejections vs window rejections,
  // per ROW (a row failing both values is one rejection)
  stats.rows_rejected_verbatim = seg.rejected.filter((r) => r.reason.includes("verbatim")).length;
  stats.rows_rejected_window = seg.rejected.filter((r) => r.reason.includes("window")).length;
  stats.rejected = seg.rejected.map((r) => ({ reason: r.reason }));
  if (!seg.is_market_report && seg.rows.length === 0) return stats;

  // the vault rows, coordinates attached, never guessed
  const incoming: VaultRow[] = seg.rows.map((r) => ({
    source: input.source,
    source_type: input.source_type_override ?? r.source_type,
    value_lo: r.value_lo,
    value_hi: r.value_hi,
    unit: r.unit,
    segment: r.segment ?? "unspecified",
    basis_vessel: r.basis_vessel ?? null,
    load_basin: r.load_basin ?? "unspecified",
    discharge_basin: r.discharge_basin ?? "unspecified",
    parcel_band: r.parcel_band ?? "unspecified",
    cargo: r.cargo ?? "unspecified",
    war_risk_regime: r.war_risk_regime ?? "unspecified",
    effective_from: r.effective_from,
    effective_to: r.effective_to,
    scope_note: r.scope_note ?? (seg.report_scope_notes.length ? seg.report_scope_notes.join(" · ") : null),
    decay_class: decayClassFor(input.source_type_override ?? r.source_type, r.war_risk_regime, r.unit),
    ...(input.source_type_override === "derived_estimate" ? { derived: input.derived ?? null } : {}),
  }));

  // X41.6 — syndication dedup: one upstream print is ONE source, across the
  // whole vault, not just this landing. The key carries cargo/parcel/risk —
  // a wheat row and a corn row at the same rate are TWO observations.
  const upstreamOf = (r: VaultRow) =>
    `${r.source_type}|${r.segment}|${r.load_basin}|${r.discharge_basin}|${r.unit}|${r.value_lo}|${r.value_hi}|${r.effective_from}|${r.cargo}|${r.parcel_band}|${r.war_risk_regime}`;
  const { data: recent } = await db
    .from("market_benchmarks")
    .select("id, source, source_type, value_lo, value_hi, unit, segment, load_basin, discharge_basin, parcel_band, cargo, war_risk_regime, effective_from, effective_to, decay_class, scope_note, state")
    .eq("tenant_id", tenantId)
    .gte("effective_to", new Date(receivedAt.getTime() - 45 * 86_400_000).toISOString().slice(0, 10))
    .limit(500);
  const existing = (recent ?? []) as unknown as VaultRow[];
  const existingActive = existing.filter((r) => (r as unknown as { state?: string }).state !== "quarantined");
  const existingKeys = new Set(existingActive.map(upstreamOf));
  const freshIncoming = incoming.filter((r) => {
    if (existingKeys.has(upstreamOf(r))) {
      stats.rejected.push({ reason: `already on the vault from another source — syndication dedup (X41.6), skipped: ${r.source} ${r.value_lo}–${r.value_hi} ${r.unit}` });
      return false;
    }
    return true;
  });
  const deduped = syndicationDedup(freshIncoming.map((r) => ({ ...r, upstream: `${r.source_type}|${r.segment}|${r.load_basin}|${r.discharge_basin}` })));

  // X41.3/4 — competition only at matching coordinates. The K3 gate's first
  // hypothesis is a hidden coordinate mismatch (basin, parcel, unit, risk,
  // window); when the divergence is GENUINE the evidence hierarchy decides
  // the side deterministically — a desk pin (tier 0) is never quarantined by
  // anything, including this gate's model.
  const pairs = divergentPairs(existingActive, deduped);
  const { verdicts } = pairs.length ? await adjudicate(pairs) : { verdicts: [] };
  stats.model_calls += pairs.length ? 1 : 0;
  stats.pairs_adjudicated = pairs.length;

  const verdictByIdx = new Map(verdicts.map((v) => [v.pair_idx, v]));
  const quarantinedIncoming = new Set<VaultRow>();
  const spreads: { kind: string; ratio: number; as_of: string; note: string }[] = [];
  for (const [i, p] of pairs.entries()) {
    const v = verdictByIdx.get(i);
    if (!v) {
      stats.errors.push(`pair ${i}: no gate verdict — kept unadjudicated, loudly (X41.4)`);
      continue;
    }
    if (v.resolution === "split_keep_both") {
      // the mismatch was hidden — both rows keep, the spread lands dated
      if (v.spread_kind && v.spread_ratio) {
        spreads.push({ kind: v.spread_kind, ratio: v.spread_ratio, as_of: p.b.effective_from, note: v.reason });
      }
      continue;
    }
    // a genuine same-coordinate divergence. The tier decides the side; at
    // EQUAL tiers the rule is churn, not mutual destruction (bounty #8 + its
    // residual: the rule holds for EVERY verdict the gate returns on two
    // pins, not only quarantine_both):
    //   - two desk pins (tier 0): the desk's NEWER voice supersedes the older
    //     (X39.9.5's churn rule, applied to benchmarks) — loudly
    //   - equal third-party tiers: both quarantine, and the count is honest
    const ta = evidenceTier(p.a.source_type);
    const tb = evidenceTier(p.b.source_type);
    if (ta === 0 && tb === 0) {
      const { error } = await db.from("market_benchmarks").update({
        state: "quarantined",
        quarantine_reason: `superseded by the desk's own NEWER observation (churn, X41.4/X39.9.5): ${v.reason}`,
      }).eq("id", p.a.id);
      if (error) stats.errors.push(`pin supersede: ${error.message}`);
      else stats.rows_quarantined++;
      stats.errors.push(`[advisory] two desk pins diverge at ${p.a.load_basin} — the newer supersedes the older; verify against the thread`);
    } else if (v.resolution === "quarantine_both" || ta === tb) {
      quarantinedIncoming.add(p.b);
      const { error } = await db.from("market_benchmarks").update({ state: "quarantined", quarantine_reason: `equal-tier genuine divergence (X41.4): ${v.reason}` }).eq("id", p.a.id);
      if (error) stats.errors.push(`equal-tier quarantine: ${error.message}`);
      else stats.rows_quarantined += 2;
      stats.errors.push(`[advisory] equal-tier genuine divergence at ${p.a.load_basin} (${p.a.source_type} vs ${p.b.source_type}) — both quarantined, human review advised`);
    } else if (tb > ta) {
      quarantinedIncoming.add(p.b);
      stats.rows_quarantined++;
    } else {
      const { error } = await db.from("market_benchmarks").update({
        state: "quarantined",
        quarantine_reason: `genuine divergence, demoted by the evidence hierarchy (X41.4): ${v.reason}`,
      }).eq("id", p.a.id);
      if (error) stats.errors.push(`existing quarantine: ${error.message}`);
      else stats.rows_quarantined++;
    }
  }

  for (const r of deduped) {
    const quarantined = quarantinedIncoming.has(r);
    // the quote rides with ITS row — matched on values AND the full
    // coordinate set (two rows at the same price on different routes or
    // different cargos keep their own cells; verify NEW-3)
    const segRow = seg.rows.find((s) =>
      s.value_lo === r.value_lo && s.value_hi === r.value_hi && s.unit === r.unit &&
      (s.load_basin ?? "unspecified") === r.load_basin && (s.discharge_basin ?? "unspecified") === r.discharge_basin &&
      (s.segment ?? "unspecified") === r.segment && (s.cargo ?? "unspecified") === r.cargo &&
      (s.parcel_band ?? "unspecified") === r.parcel_band && (s.war_risk_regime ?? "unspecified") === r.war_risk_regime);
    const { error } = await db.from("market_benchmarks").insert({
      tenant_id: tenantId,
      source: r.source, source_type: r.source_type,
      value_lo: r.value_lo, value_hi: r.value_hi, unit: r.unit,
      segment: r.segment, basis_vessel: r.basis_vessel ?? null,
      load_basin: r.load_basin, discharge_basin: r.discharge_basin,
      parcel_band: r.parcel_band, cargo: r.cargo, war_risk_regime: r.war_risk_regime,
      effective_from: r.effective_from, effective_to: r.effective_to,
      quote_verbatim: segRow?.quote_verbatim ?? "see provenance",
      scope_note: r.scope_note,
      provenance: { message_id: input.message_id ?? null, received_at: input.received_at, extractor: "x41-segment", model_id: seg.modelId },
      decay_class: r.decay_class ?? "generic",
      derived: r.source_type === "derived_estimate" ? (r as unknown as { derived?: unknown }).derived ?? input.derived ?? null : null,
      ...(quarantined ? { state: "quarantined", quarantine_reason: "contradiction gate (X41.4): genuine same-coordinate divergence — quarantine, never average" } : {}),
    });
    if (error) stats.errors.push(`row insert: ${error.message}`);
    else if (!quarantined) stats.rows_landed++;
  }

  // the spread relations land dated (unique per kind+window — a re-run refreshes)
  for (const s of spreads) {
    const { error } = await db.from("market_spread_relations").upsert({
      tenant_id: tenantId, kind: s.kind, ratio: s.ratio, as_of: s.as_of,
      evidence: { note: s.note, extractor: "x41-contradiction-gate" },
    }, { onConflict: "tenant_id,kind,as_of" });
    if (error) stats.errors.push(`spread upsert: ${error.message}`);
    else stats.spread_relations++;
  }

  return stats;
}

/** X41.5 — the read path: coordinate retrieval with the named gap, plus the
 *  decay status. A Rotterdam price never answers an Istanbul bunker query. */
export async function queryVault(
  db: SupabaseClient,
  tenantId: string,
  coords: Coords,
  now: Date,
) {
  const { data, error } = await db
    .from("market_benchmarks")
    .select("id, source, source_type, value_lo, value_hi, unit, segment, load_basin, discharge_basin, parcel_band, cargo, war_risk_regime, effective_from, effective_to, decay_class, scope_note, derived")
    .eq("tenant_id", tenantId)
    .eq("state", "active")
    .order("effective_to", { ascending: false })
    .limit(500);
  if (error) throw new Error(`vault read: ${error.message}`);
  return retrieve((data ?? []) as unknown as VaultRow[], coords, now);
}
