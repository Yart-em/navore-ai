/**
 * Systems under test.
 *
 * The harness never CALLS the pipeline's DB batch runners — those need Supabase,
 * R2 and model credentials, and they belong to the other session (HANDOFF §1).
 * Importing their modules is safe because those modules read env lazily inside
 * functions, so nothing connects at import time. Instead:
 *
 *   - deterministic tasks run against the real exported pure functions, so this
 *     genuinely exercises shipped code;
 *   - LLM tasks run against a replay adapter in CI, and against a live model
 *     adapter when a key is present.
 *
 * Every reference adapter below cites the line of resolve.ts / anonymize.ts it
 * mirrors. If it cannot cite one, it does not belong here — an adapter that
 * models a plausible-sounding rule the pipeline does not implement produces a
 * green harness over a fiction, which is worse than no harness at all.
 */
import { noisyOr } from "../../lib/pipeline/resolve";
import { dwtBucket, contributorHashHex } from "../../lib/pipeline/anonymize";
import type { Adapter, AdapterOutput, GoldenCase } from "./types";

/** Replay recorded outputs — the CI path: no network, fully deterministic. */
export function replayAdapter(recorded: Record<string, unknown>): Adapter {
  return (c: GoldenCase): AdapterOutput => {
    if (!(c.id in recorded)) {
      // A missing recording is a miss, never a silent pass.
      return { output: null, json_valid: false, model_id: "replay", raw: "" };
    }
    const out = recorded[c.id];
    return {
      output: out,
      json_valid: out !== null && out !== undefined,
      model_id: "replay",
      raw: JSON.stringify(out),
    };
  };
}

/* ────────────────────────── entity resolution ────────────────────────── */

/** resolve.ts:28-29 */
export const MERGE_CONFIDENCE = 0.9;
export const DWT_REQUIRED_CONFIDENCE = 0.85;
export const DWT_TOLERANCE = 0.1;
/** resolve.ts:198 — no registry match at all */
export const NO_MATCH_CONFIDENCE = 0.5;

/**
 * Alias merge, exactly as resolve.ts:202-218 implements it.
 *
 * The rule is FLAT, not probabilistic: an exact registry-name match earns 0.9
 * only when stated DWT corroborates within ±10%; without it the link is capped
 * at 0.85 and goes to the merge queue. Candidate/evidence confidences play no
 * part — that is a different mechanism (see corroborationAdapter). Conflating
 * the two is the defect this file previously shipped.
 */
export const resolutionAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    registry_match: boolean;
    stated_dwt?: number | null;
    registry_dwt?: number | null;
  };

  if (!p.registry_match) {
    return {
      output: { decision: "queue", confidence: NO_MATCH_CONFIDENCE, dwt_corroborated: false },
      json_valid: true,
      model_id: "resolver-reference",
    };
  }

  const stated = p.stated_dwt ?? null;
  const registry = p.registry_dwt ?? null;
  // resolve.ts divides by match.dwt without a zero guard; a 0 registry dwt
  // yields NaN and NaN <= 0.1 is false, so it lands on "no corroboration".
  const dwtAgrees =
    stated != null && registry != null
      ? Math.abs(stated - registry) / registry <= DWT_TOLERANCE
      : false;

  const confidence = dwtAgrees ? MERGE_CONFIDENCE : DWT_REQUIRED_CONFIDENCE;
  return {
    output: {
      decision: confidence >= MERGE_CONFIDENCE ? "merge" : "queue",
      confidence,
      dwt_corroborated: dwtAgrees,
    },
    json_valid: true,
    model_id: "resolver-reference",
  };
};

/* ───────────────────────── fact corroboration ───────────────────────── */

/** resolve.ts:31 — evidence weight by source tier, default tier 2 */
export const TIER_WEIGHT: Record<number, number> = { 0: 0.4, 1: 1.0, 2: 0.7 };

/**
 * Facet corroboration, as resolve.ts:331-337 computes it: rows are collapsed by
 * root signature FIRST (one circular forwarded five times is one observation),
 * then combined with the real `noisyOr` weighted by source tier.
 *
 * This is where noisy-OR actually lives. It decides a facet's confidence, not
 * whether two vessel names are the same ship.
 */
export const corroborationAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    rows: { confidence: number | null; source_tier?: number; root: string }[];
  };
  // Common-root dedup keeps the HIGHEST-confidence row per root, exactly as
  // resolve.ts:296-300 does. An earlier version took last-wins ("Map.set
  // semantics"), which is a different rule and therefore a fiction: rows
  // [0.9, 0.1] under one root resolve to 0.9, not 0.1.
  const byRoot = new Map<string, { confidence: number | null; source_tier?: number }>();
  for (const r of p.rows) {
    const existing = byRoot.get(r.root);
    if (!existing || (r.confidence ?? 0) > (existing.confidence ?? 0)) byRoot.set(r.root, r);
  }

  const combined = noisyOr(
    [...byRoot.values()].map((r) => ({
      confidence: r.confidence ?? 0.5, // resolve.ts: base_confidence ?? 0.5
      weight: TIER_WEIGHT[r.source_tier ?? 2] ?? TIER_WEIGHT[2],
    })),
  );
  return {
    output: { confidence: combined, rows_after_dedup: byRoot.size },
    json_valid: true,
    model_id: "corroboration-reference",
  };
};

/* ──────────────────────────── anonymiser ──────────────────────────── */

/** anonymize.ts:29 */
export const K_MIN = 3;

/**
 * Shared-plane publication, as anonymize.ts:154-170 implements it.
 *
 * Two things this gets right that the previous version did not:
 *   - the class gate keys on the REGISTRY's `vessel_class` and only fires when
 *     the candidate has an imo (`c.imo && !vessel?.vessel_class`, line 155). A
 *     row with no imo publishes with a null class rather than being parked.
 *   - `dwt_bucket` is a separate published field derived by dwtBucket(vessel.dwt)
 *     (line 167) — it is not the thing that decides publication.
 */
export const anonymizerAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    contributors: string[];
    imo?: number | null;
    vessel_class?: string | null;
    dwt?: number | null;
    vessel_name?: string;
    route?: string;
  };

  // contributorHashHex needs ANON_SALT; the harness pins one so hashing is
  // exercised rather than stubbed. A missing salt must fail loudly, not
  // silently publish unhashed tenant ids.
  const hashes = new Set<string>();
  for (const t of p.contributors) hashes.add(contributorHashHex(t));

  const imo = p.imo ?? null;
  const vesselClass = p.vessel_class ?? null;

  if (imo && !vesselClass) {
    return {
      output: { is_published: false, k: hashes.size, skip_reason: "no_vessel_class" },
      json_valid: true,
      model_id: "anonymizer-reference",
    };
  }

  const published = hashes.size >= K_MIN;
  return {
    output: {
      is_published: published,
      k: hashes.size,
      vessel_class: vesselClass,
      dwt_bucket: dwtBucket(p.dwt),
      route: p.route ?? null,
      contributor_hashes: [...hashes].sort(),
      skip_reason: published ? null : "below_k",
    },
    json_valid: true,
    model_id: "anonymizer-reference",
  };
};

/** Adapter that always fails, to prove the harness never scores a crash as a pass. */
export const brokenAdapter: Adapter = (): AdapterOutput => ({
  output: null,
  json_valid: false,
  model_id: "broken",
  raw: "not json{",
});
