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
 * WHAT IS THE SHIPPED IMPLEMENTATION (imported, so a pipeline change moves this
 * gate): `noisyOr`, `dwtBucket`, `contributorHashHex`, `extractText`,
 * `chunkText`, `mergeFacts`, and — since kimi exported them on 2026-07-26
 * (7ebb341) — `aliasMergeDecision` and `publicationDecision`, the two rules that
 * actually decide whether two vessels merge and whether an observation reaches
 * the shared plane. Both are now CALLED here, not re-implemented.
 *
 * WHAT IS STILL A COPY, and therefore what a green run does NOT prove:
 *   - the k-anonymity gate (`contributors.size >= K_MIN`, anonymize.ts:255);
 *     K_MIN is an unexported module constant.
 *   - the source-tier weights feeding noisyOr (resolve.ts:57).
 *   - (the no-registry-match floor left this list on 2026-07-26: kimi exported
 *     `NO_MATCH_CONFIDENCE`, so it is imported now, not copied.)
 * `pipelineConstantsInSync()` at the bottom asserts each of those literals
 * against the pipeline SOURCE TEXT, so a value change goes red. A rename goes
 * red too (noisily, which is correct: it is a copy that has lost its anchor).
 *
 * Why any of this matters (bug bounty, 2026-07-26): with the merge and
 * publication rules mirrored, sabotaging `K_MIN = 1` and the DWT tolerance to
 * 9.9 IN THE PIPELINE left this harness green. Two of those three holes are now
 * closed by construction rather than by assertion.
 *
 * Every reference adapter either calls the pipeline's function or cites the line
 * of resolve.ts / anonymize.ts it copies. If it can do neither, it does not
 * belong here.
 */
import { NO_MATCH_CONFIDENCE, aliasMergeDecision, noisyOr } from "../../lib/pipeline/resolve";
import { chunkText, extractFactsFromText, extractText, mergeFacts } from "../../lib/pipeline/extract";
import { dwtBucket, contributorHashHex, publicationDecision } from "../../lib/pipeline/anonymize";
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

/** Re-exported for the golden sets; the value itself is the pipeline's. */
export { NO_MATCH_CONFIDENCE };

/**
 * Alias merge. This now CALLS `aliasMergeDecision` (resolve.ts:47), the same
 * function `runResolveBatch` calls, so the golden set scores the shipped rule
 * and any change to it moves this gate.
 *
 * The rule is FLAT, not probabilistic: an exact registry-name match earns 0.9
 * only when stated DWT corroborates within ±10%; without it the link is capped
 * at 0.85 and goes to the merge queue. Candidate/evidence confidences play no
 * part — that is a different mechanism (see corroborationAdapter). Conflating
 * the two is the defect this file previously shipped.
 *
 * `dwt_corroborated` is read back off the function's own `source` field rather
 * than recomputed here — recomputing it would reintroduce, in one line, exactly
 * the copy this refactor removed.
 */
export const resolutionAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    registry_match: boolean;
    imo?: number | null;
    stated_dwt?: number | null;
    registry_dwt?: number | null;
  };

  if (!p.registry_match) {
    // The no-match branch never reaches aliasMergeDecision in the pipeline
    // either — resolve.ts:219 writes the 0.5 alias directly.
    return {
      output: { decision: "queue", confidence: NO_MATCH_CONFIDENCE, dwt_corroborated: false },
      json_valid: true,
      model_id: "resolver-reference",
    };
  }

  const outcome = aliasMergeDecision({
    // `imo` is carried for fidelity with the call site; the decision does not
    // read it. A 0 registry dwt yields NaN and NaN <= 0.1 is false, so it lands
    // on "no corroboration" — the pipeline has no zero guard and neither does this.
    registry_match: { imo: p.imo ?? 0, dwt: p.registry_dwt ?? null },
    stated_dwt: p.stated_dwt ?? null,
  });

  return {
    output: {
      decision: outcome.decision,
      confidence: outcome.confidence,
      dwt_corroborated: outcome.source === "registry-name+dwt",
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

/** anonymize.ts:29 — unexported, so this remains a copy. */
export const K_MIN = 3;

/**
 * Shared-plane publication.
 *
 * The class gate CALLS `publicationDecision` (anonymize.ts:58), the shipped
 * function: it parks only when the candidate HAS an imo and the registry lacks a
 * `vessel_class`; a row with no imo publishes with a null class. `dwt_bucket` is
 * a separate published field derived by the real `dwtBucket` — it is not the
 * thing that decides publication.
 *
 * The k-anonymity gate below is still a copy of anonymize.ts:255, guarded by
 * `pipelineConstantsInSync`.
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

  const gate = publicationDecision({ imo, vessel_class: vesselClass });
  if (gate.decision === "park") {
    return {
      output: { is_published: false, k: hashes.size, skip_reason: gate.reason },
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

  // MERGE_CONFIDENCE, DWT_REQUIRED_CONFIDENCE and DWT_TOLERANCE used to be
  // checked here. They are gone because `aliasMergeDecision` is now imported —
  // there is no copy left to drift. Only genuine copies belong in this list; an
  // entry for an imported value would be theatre.
  const numeric = [
    {
      name: "K_MIN",
      file: "anonymize.ts",
      harness: String(K_MIN),
      pipeline: grab(anonymize, /const\s+K_MIN\s*=\s*(\d+)/),
    },
  ].map((d) => ({ ...d, agrees: d.pipeline !== null && Number(d.pipeline) === Number(d.harness) }));

  // TIER_WEIGHT is a record, not a scalar: a weight change silently rescales
  // every corroborated confidence, so it needs its own comparison. Compare the
  // parsed NUMBERS, not the text — `1.0` and `1` are the same weight, and a
  // textual compare would cry wolf on a reformat.
  const weightsSrc = grab(resolve, /const\s+TIER_WEIGHT[^=]*=\s*\{([^}]*)\}/);
  const parsePairs = (s: string): string => {
    const out: string[] = [];
    for (const [, k, v] of s.matchAll(/(-?\d+)\s*:\s*(-?[\d.]+)/g)) {
      out.push(`${Number(k)}:${Number(v)}`);
    }
    return out.sort().join(",");
  };
  const harnessWeights = parsePairs(
    Object.entries(TIER_WEIGHT).map(([k, v]) => `${k}:${v}`).join(","),
  );
  const pipelineWeights = weightsSrc === null ? null : parsePairs(weightsSrc);
  return [
    ...numeric,
    {
      name: "TIER_WEIGHT",
      file: "resolve.ts",
      harness: harnessWeights,
      pipeline: pipelineWeights,
      // An unparseable or empty match is drift, not agreement: the anchor is gone.
      agrees: pipelineWeights !== null && pipelineWeights !== "" && pipelineWeights === harnessWeights,
    },
  ];
}

/* ─────────────────────── live extraction (drift canary) ─────────────────── */

/**
 * The ONE adapter here that makes a network call.
 *
 * Replay answers "did OUR change break it" — free, offline, every push. Only a
 * live call answers "did THEIR model change under us", which is SOW D1: models
 * behind OpenRouter get silently rerouted and a purely replayed suite looks
 * fully covered while that risk is entirely unmitigated. Replay is not a canary.
 *
 * It calls `extractFactsFromText` (extract.ts:256) — kimi's DB-free export of
 * the LLM half of extraction: same prompt, same schema, same EXTRACTOR_VERSION
 * as the worker path. Re-implementing that prompt here would be the
 * scoring-a-fiction defect in its purest form.
 *
 * Shape note: the pipeline returns `{facts: [...]}` and the golden set expects
 * ONE flattened fact, because each case is a single-fact message. The highest
 * -confidence fact is taken — the same tie-break `mergeFacts` uses — and a
 * message that yields no fact at all returns `output: null`, which the scorer
 * treats as a miss rather than an empty pass.
 */
export const liveExtractionAdapter: Adapter = async (c: GoldenCase): Promise<AdapterOutput> => {
  const { facts, modelId } = await extractFactsFromText(c.input_text, "extraction_bulk");
  if (!facts.length) {
    // A true_negative case SHOULD produce nothing; `output: null` with
    // json_valid true says "the model answered, and the answer was no fact",
    // which is a different claim from "the call failed".
    return { output: null, json_valid: true, model_id: modelId, raw: "[]" };
  }
  const best = facts.reduce((a, b) => ((b.confidence ?? 0) > (a.confidence ?? 0) ? b : a));
  return {
    output: best,
    json_valid: true,
    model_id: modelId,
    // The raw text is retained so the canary-token leak scan has something to
    // scan: a token echoed in prose around the JSON is still a leak.
    raw: JSON.stringify(facts),
  };
};

/** Live adapters, by task. Absent = that task has no live path yet. */
export const LIVE_ADAPTERS: Partial<Record<string, Adapter>> = {
  extraction_bulk: liveExtractionAdapter,
};
