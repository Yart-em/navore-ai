/**
 * X41.4 — the contradiction gate. Two rows at apparently matching coordinates
 * diverging beyond the tolerance band: the FIRST hypothesis is a hidden
 * coordinate mismatch — basin, parcel, unit, risk regime, window, checked in
 * that order. Found → the coordinates split, both rows keep, and the spread
 * relation lands dated (the spread is itself market data). Only a genuine
 * same-coordinate divergence is a contradiction: quarantine, never average.
 *
 * The desk's own rows are ANCHOR PINS: a third-party number contradicting a
 * pin at matching coordinates quarantines THE NUMBER, never the pin — that
 * decision is deterministic and needs no model.
 */
import { z } from "zod";
import { chatJson, MODELS } from "@/lib/openrouter";
import { coordsMatch, coordsOf, evidenceTier, type Coords, type VaultRow } from "./vault";

/** The desk's own rows are ANCHOR PINS (tier 0 in the evidence hierarchy):
 *  a third-party number contradicting a pin at matching coordinates
 *  quarantines THE NUMBER, never the pin. That decision is deterministic —
 *  the writer applies it via the tier comparison after this gate; the model
 *  here only finds hidden mismatches. */
export const CONTRADICTION_TOL = 0.15;

export interface DivergentPair {
  a: VaultRow; // the existing vault row
  b: VaultRow; // the incoming row
  rel_divergence: number;
}

const mid = (r: { value_lo: number | null; value_hi: number | null }): number | null =>
  r.value_lo == null || r.value_hi == null ? null : (r.value_lo + r.value_hi) / 2;

/** A pair exists only where competition is MEANINGFUL: load_basin and unit
 *  must be specified on BOTH rows — two all-unspecified rows have no market
 *  in common to contradict over (a missing coordinate narrows use; it never
 *  manufactures a gate event). */
function gatePairable(a: VaultRow, b: VaultRow): boolean {
  for (const r of [a, b]) {
    if (r.load_basin === "unspecified" || r.unit === "unspecified") return false;
  }
  return true;
}

/** Matching coordinates + relative divergence beyond tolerance = a gate event.
 *  Text-grade rows (null values) never pair — there is no number to diverge. */
export function divergentPairs(existing: VaultRow[], incoming: VaultRow[], tol: number = CONTRADICTION_TOL): DivergentPair[] {
  const out: DivergentPair[] = [];
  for (const b of incoming) {
    for (const a of existing) {
      if (!gatePairable(a, b)) continue;
      if (!coordsMatch(coordsOf(a as unknown as Record<string, unknown>), coordsOf(b as unknown as Record<string, unknown>))) continue;
      const ma = mid(a);
      const mb = mid(b);
      if (ma == null || mb == null) continue;
      const lo = Math.min(ma, mb);
      if (lo <= 0) continue;
      const rel = Math.abs(ma - mb) / lo;
      if (rel > tol) out.push({ a, b, rel_divergence: Math.round(rel * 1000) / 1000 });
    }
  }
  return out;
}

const PairVerdict = z.object({
  pair_idx: z.number().int().nonnegative(),
  resolution: z.enum(["split_keep_both", "quarantine_new", "quarantine_existing", "quarantine_both"]),
  hidden_coordinate: z.string().nullable(),
  spread_kind: z.string().nullable(),
  spread_ratio: z.number().nullable(),
  reason: z.string(),
});
export type PairVerdict = z.infer<typeof PairVerdict>;

const CONTRADICTION_SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          pair_idx: { type: "integer" },
          resolution: { type: "string", enum: ["split_keep_both", "quarantine_new", "quarantine_existing", "quarantine_both"] },
          hidden_coordinate: { type: ["string", "null"] },
          spread_kind: { type: ["string", "null"] },
          spread_ratio: { type: ["number", "null"] },
          reason: { type: "string" },
        },
        required: ["pair_idx", "resolution", "hidden_coordinate", "spread_kind", "spread_ratio", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdicts"],
  additionalProperties: false,
} as const;

/**
 * The K3 batch over the remaining divergent pairs. The first hypothesis is
 * ALWAYS a hidden coordinate mismatch, checked in order: basin, parcel,
 * unit, risk regime, window. A split can carry a dated spread relation
 * (danube_premium_over_cvb ≈ ×2.2) — derived, named, itself market data.
 */
export async function adjudicateContradictions(
  pairs: DivergentPair[],
  opts?: { chat?: typeof chatJson },
): Promise<{ verdicts: PairVerdict[]; modelId: string }> {
  if (pairs.length === 0) return { verdicts: [], modelId: "none" };
  const chat = opts?.chat ?? chatJson;
  const raw = await chat<unknown>({
    model: MODELS.backbone,
    system:
      "You are the contradiction gate for a freight benchmark vault. Each pair shows two numbers at " +
      "apparently matching coordinates diverging beyond tolerance. Your FIRST hypothesis is ALWAYS a " +
      "hidden coordinate mismatch — check in order: basin (ua_danube ≠ ua_seaports ≠ cvb — a 2–3× gap " +
      "is two markets, not a contradiction), parcel band, unit ($/mt vs $/day vs points), war-risk " +
      "regime, effective window. Found one → resolution split_keep_both with the hidden coordinate " +
      "named, and where a stable ratio exists, the spread relation (spread_kind e.g. " +
      "danube_premium_over_cvb, spread_ratio ≈ 2.2) — the spread is itself market data, dated. Only a " +
      "genuine same-coordinate divergence is a contradiction → quarantine the side the evidence " +
      "hierarchy demotes (own_* > reported_fixture > index > assessed_range > sentiment), or both when " +
      "unresolvable. NEVER average, never invent coordinates, never modify a number.",
    user: JSON.stringify({
      pairs: pairs.map((p, i) => ({
        pair_idx: i,
        relative_divergence: p.rel_divergence,
        existing: { source: p.a.source, source_type: p.a.source_type, value: [p.a.value_lo, p.a.value_hi], unit: p.a.unit, coords: coordsOf(p.a as unknown as Record<string, unknown>), window: [p.a.effective_from, p.a.effective_to], scope_note: p.a.scope_note ?? null },
        incoming: { source: p.b.source, source_type: p.b.source_type, value: [p.b.value_lo, p.b.value_hi], unit: p.b.unit, coords: coordsOf(p.b as unknown as Record<string, unknown>), window: [p.b.effective_from, p.b.effective_to], scope_note: p.b.scope_note ?? null },
      })),
    }),
    jsonSchema: { name: "contradiction_gate", schema: CONTRADICTION_SCHEMA },
  });
  const parsed = z.object({ verdicts: z.array(PairVerdict) }).parse(raw.data);
  return { verdicts: parsed.verdicts, modelId: raw.modelId };
}
