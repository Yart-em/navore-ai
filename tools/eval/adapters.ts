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
 * ⚠ READ THIS BEFORE TRUSTING A GREEN RUN.
 *
 * Only three functions here are the SHIPPED implementation: `noisyOr`,
 * `dwtBucket` and `contributorHashHex`, which the pipeline exports. The two
 * decisions that actually matter — the alias-merge boundary and the publication
 * rule — live inside `runResolveBatch` and `runAnonymizer`, which are unexported
 * async DB functions. `resolutionAdapter` and `anonymizerAdapter` therefore
 * MIRROR those rules rather than calling them.
 *
 * Demonstrated consequence (bug bounty, 2026-07-26): setting `K_MIN = 1` and
 * widening the DWT tolerance to 9.9 IN THE PIPELINE left this harness green.
 * `pipelineConstantsInSync()` below closes that specific hole by asserting the
 * literals against the pipeline source, and it is a stopgap, not a fix. The fix
 * is for the pipeline to export the pure decisions:
 *     export function aliasMergeDecision({ registry_match, stated_dwt, registry_dwt })
 *     export function publicationDecision({ imo, vessel_class, contributor_hashes })
 * called by both the batch runner and this adapter, with the duplicated
 * constants below deleted. Requested in HANDOFF.
 *
 * Every reference adapter cites the line of resolve.ts / anonymize.ts it
 * mirrors. If it cannot cite one, it does not belong here.
 */
import { noisyOr } from "../../lib/pipeline/resolve";
import { chunkText, extractText, mergeFacts } from "../../lib/pipeline/extract";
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

/* ──────────────── untrusted-text handling (genuinely shipped) ──────────────── */

/**
 * These three ARE the shipped implementation — `extract.ts` exports them, so
 * unlike the merge/publication adapters above there is no mirroring and no
 * duplicated constant. They are the first code that touches untrusted input,
 * and `chunkText` in particular has a defect history (mid-line cuts, a
 * back-off that only searched the tail, an overlap that could step backwards
 * into an infinite loop), which is exactly the kind of thing a golden set
 * should hold still.
 */
export const textExtractionAdapter: Adapter = (c: GoldenCase): AdapterOutput => ({
  output: { text: extractText(JSON.parse(c.input_text)) },
  json_valid: true,
  model_id: "extractText-shipped",
});

export const textChunkingAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as { text: string; maxChars?: number; overlap?: number };
  try {
    const chunks = chunkText(p.text, p.maxChars, p.overlap);
    return {
      output: {
        chunks,
        count: chunks.length,
        // Properties a regression would break silently. Coverage is asserted as
        // "every character survives somewhere", because overlap means the
        // concatenation is longer than the input by design.
        covers_input: chunks.join("").length >= p.text.length,
        every_chunk_within_limit:
          chunks.every((ch) => ch.length <= (p.maxChars ?? 6000)),
      },
      json_valid: true,
      model_id: "chunkText-shipped",
    };
  } catch (e) {
    // A thrown guard is behaviour worth pinning, not an adapter crash.
    return {
      output: { threw: e instanceof Error ? e.message : String(e) },
      json_valid: true,
      model_id: "chunkText-shipped",
    };
  }
};

export const factMergeAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as { factSets: Record<string, unknown>[][] };
  return {
    output: { facts: mergeFacts(p.factSets) },
    json_valid: true,
    model_id: "mergeFacts-shipped",
  };
};

/* ─────────────────────── drift detection (stopgap) ─────────────────────── */

/**
 * The constants below are DUPLICATED from the pipeline because the pipeline
 * does not export them. That duplication is the hole the bug bounty walked
 * through: change the pipeline, and the copy here keeps the harness green.
 *
 * This reads the pipeline source and asserts the literals still agree. It is
 * ugly on purpose — a source-text assertion is the weakest form of coupling,
 * and it should be deleted the moment the decisions are exported properly.
 */
export interface ConstantDrift {
  name: string;
  file: string;
  harness: string;
  pipeline: string | null;
  agrees: boolean;
}

export function pipelineConstantsInSync(): ConstantDrift[] {
  // require() rather than import: this runs in tests and the CLI, never in the
  // Next build, and it must read the file as text rather than as a module.
  const { readFileSync } = require("fs") as typeof import("fs");
  const { join } = require("path") as typeof import("path");
  const read = (rel: string) => readFileSync(join(__dirname, "../../lib/pipeline", rel), "utf8");
  const resolve = read("resolve.ts");
  const anonymize = read("anonymize.ts");

  const grab = (src: string, re: RegExp): string | null => {
    const m = re.exec(src);
    return m ? m[1] : null;
  };

  return [
    {
      name: "MERGE_CONFIDENCE",
      file: "resolve.ts",
      harness: String(MERGE_CONFIDENCE),
      pipeline: grab(resolve, /const\s+MERGE_CONFIDENCE\s*=\s*([\d.]+)/),
      agrees: false,
    },
    {
      name: "DWT_REQUIRED_CONFIDENCE",
      file: "resolve.ts",
      harness: String(DWT_REQUIRED_CONFIDENCE),
      pipeline: grab(resolve, /const\s+DWT_REQUIRED_CONFIDENCE\s*=\s*([\d.]+)/),
      agrees: false,
    },
    {
      name: "DWT_TOLERANCE",
      file: "resolve.ts",
      harness: String(DWT_TOLERANCE),
      // the tolerance is an inline literal in the merge comparison, not a const
      pipeline: grab(resolve, /match\.dwt\s*<=\s*([\d.]+)/),
      agrees: false,
    },
    {
      name: "K_MIN",
      file: "anonymize.ts",
      harness: String(K_MIN),
      pipeline: grab(anonymize, /const\s+K_MIN\s*=\s*(\d+)/),
      agrees: false,
    },
  ].map((d) => ({ ...d, agrees: d.pipeline !== null && Number(d.pipeline) === Number(d.harness) }));
}
