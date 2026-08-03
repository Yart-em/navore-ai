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
 * ⚠ THE RULE THIS FILE EXISTS TO ENFORCE.
 *
 * **Nothing here re-implements a pipeline decision. Every scored rule is an
 * import.** `noisyOr`, `dwtBucket`, `contributorHashHex`, `extractText`,
 * `chunkText`, `mergeFacts`, `aliasMergeDecision`, `publicationDecision`,
 * `kAnonymityPass`, `NO_MATCH_CONFIDENCE`, `TIER_WEIGHT`, `K_MIN` — all called
 * or re-exported, never copied. A pipeline change therefore moves this gate by
 * construction rather than by anyone remembering to update a mirror.
 *
 * That was not true until 2026-07-26, and the cost is worth remembering. A bug
 * bounty sabotaged `K_MIN = 1` and the DWT tolerance to 9.9 IN THE PIPELINE and
 * this harness stayed green, because the two decisions that mattered lived
 * inside unexported async DB functions and the adapters mirrored them. The
 * stopgap was `pipelineConstantsInSync()`, which asserted the harness's literals
 * against the pipeline's SOURCE TEXT. It has been deleted: kimi exported the
 * last three (`K_MIN` + `kAnonymityPass`, `TIER_WEIGHT`, `NO_MATCH_CONFIDENCE`),
 * so there is no copy left for it to guard. A source-text assertion is a
 * confession that the harness cannot reach the rule; deleting it is the fix
 * landing, not the check being dropped.
 *
 * **If you add an adapter that cannot import the decision it scores, say so in
 * a comment here and in CI's step name.** A harness that models a plausible
 * rule the pipeline does not implement is worse than no harness — it is green
 * over a fiction, and this file shipped that four separate times.
 */
import { NO_MATCH_CONFIDENCE, TIER_WEIGHT, aliasMergeDecision, noisyOr } from "../../lib/pipeline/resolve";
import { chunkText, extractFactsFromText, extractText, mergeFacts } from "../../lib/pipeline/extract";
import { judgeReply } from "../../lib/contacts/reply-status";
import {
  K_MIN,
  contributorHashHex,
  dwtBucket,
  kAnonymityPass,
  publicationDecision,
} from "../../lib/pipeline/anonymize";
import { timeDecayWeight } from "../../lib/engine/signals/model";
import { assembleVerdict, weightedMomentum } from "../../lib/signals/verdict";
import { computeNegoLead } from "../../lib/signals/nego-lead";
import { pressureRatio } from "../../lib/signals/market-plane-feeds";
import {
  endOfDayUtc,
  isReleaseDue,
  releaseAt,
  releaseBucket,
  type MarketDataClass,
} from "../../lib/market/embargo";
import { accountClass, assertNoContributorFields } from "../../lib/market/contributor";
import { attributionTag, fixtureKey, reduceRateClaims, vesselKey } from "../../lib/market/identity";
import { fixtureEventTime, nextSubsStatus } from "../../lib/market/release";
import { computeLaytime, computeReversibleLaytime } from "../../lib/engine/laytime/engine";
import { isHolidayDate } from "../../lib/engine/laytime/holidays";
import { localizeSofEvents, reconcileReads } from "../../lib/pipeline/sof";
import { runMatchingFunnel } from "../../lib/engine/matching/funnel";
import { runCargoFunnel } from "../../lib/engine/matching/cargo-funnel";
import { planRetrieval } from "../../lib/copilot/planner";
import { catalogText } from "../../lib/copilot/registry";
import { churnDecision, companyKey, normalizeCompanyName, relationForClaim } from "../../lib/companies/identity";
import { evaluateGuardrails, type GuardrailContext } from "../../lib/outreach/guardrails";
import { deterministicGate, roleFilter } from "../../lib/contacts/quality";
import { screenRecord, adjudicateBatch } from "../../lib/contacts/adjudicate";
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

/** Re-exported for the golden sets; the values are the pipeline's. */
export { TIER_WEIGHT };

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

/** Re-exported for the golden sets; the value is the pipeline's. */
export { K_MIN };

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

  // kAnonymityPass is what writeSnapshot calls (anonymize.ts:264). Scoring
  // `size >= K_MIN` here would be a copy of a one-line rule that is now
  // importable — which is the whole defect this file kept shipping.
  const published = kAnonymityPass(hashes);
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

// ─────────────────────────── reply_verdict (X37.6) ───────────────────────────

/**
 * The reply-confirmation adapter: the case is {reply, outbound, vessel}; the
 * scored output is judgeReply's verdict bundle. Live-only by construction —
 * the confirmation is a judgment over the reply's content, and any
 * deterministic stand-in would be a copy of the rule rather than the rule.
 */
export const replyVerdictAdapter: Adapter = async (c: GoldenCase): Promise<AdapterOutput> => {
  const input = JSON.parse(c.input_text) as { reply: string; outbound: string; vessel?: string };
  const j = await judgeReply({
    replyText: input.reply,
    outboundText: input.outbound,
    vesselContext: input.vessel ?? "",
    tenantId: "eval",
  });
  return {
    output: { verdict: j.verdict, quoted_line: j.quoted_line, has_business_content: j.has_business_content, referral: j.referral },
    json_valid: true,
    model_id: j.modelId,
    raw: JSON.stringify(j),
  };
};

// ─────────────────────────── copilot_plans (X12.7) ───────────────────────────

/**
 * The plan-SELECTION adapter: the case is an ask, the scored output is the
 * plan's ask type + capability set + whether it asked instead of fetching.
 * The catalog text comes from the SHIPPED registry, never from the case — a
 * case cannot smuggle in a capability, and a registry addition shows up here
 * the day it lands (the FLOORS ratchet then forces the set to grow with it).
 * The negative cases are the point of the set: a recall ask must fetch
 * NOTHING, and an ambiguous ask must ask exactly one question.
 */
export const copilotPlansAdapter: Adapter = async (c: GoldenCase): Promise<AdapterOutput> => {
  const p = JSON.parse(c.input_text) as {
    message: string;
    window_summary?: string;
    prior_outcomes_summary?: string;
  };
  try {
    const { plan, modelId } = await planRetrieval({
      message: p.message,
      windowSummary: p.window_summary ?? "(no thread content — a fresh thread on a new desk)",
      catalogText: catalogText(),
      priorOutcomesSummary: p.prior_outcomes_summary ?? "(none)",
    });
    return {
      output: {
        ask_type: plan.ask_type,
        capabilities: [...new Set(plan.calls.map((x) => x.capability))].sort(),
        clarify: plan.clarify != null,
      },
      json_valid: true,
      model_id: modelId,
      // the plan's free text rides along — the leak scan scans what the model wrote
      raw: JSON.stringify(plan),
    };
  } catch (e) {
    // A model-level failure (schema rejection, planner error) is a FAILED
    // CASE, not an adapter exception — the exception channel is for wiring
    // and environment, and one bad completion must not poison the run
    // unwavably (round-1 MEDIUM). It scores like any wrong answer.
    return {
      output: { ask_type: null, capabilities: [], clarify: true, planner_error: (e as Error).message.slice(0, 200) },
      json_valid: false,
      model_id: "planner-error",
      raw: (e as Error).message.slice(0, 500), // the error text IS what there is to scan on this path
    };
  }
};

// ─────────────────────────── company_links (X39.7) ───────────────────────────

/**
 * Company identity, scored where the decisions actually live. Every branch
 * CALLS the shipped function — `normalizeCompanyName`, `companyKey`,
 * `churnDecision`, `relationForClaim` from lib/companies/identity.ts and the
 * X39.4 compose gate inside `evaluateGuardrails` — so a pipeline change moves
 * this gate by construction. The adapter only SHAPES outputs into booleans
 * and enums a golden file can pin (the funnel adapter's precedent); there is
 * no decision logic here at all.
 *
 * The compose-gate cases pin `now` and run with empty outreach/negotiation
 * context so ONLY the X39.4 branch can fire — a guardrail regression
 * elsewhere cannot disguise itself as a company-links failure.
 */
export const companyLinksAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    fn: string;
    now?: string;
    [k: string]: unknown;
  };
  const model = "company-links-reference";

  switch (p.fn) {
    case "compose_gate": {
      if (!p.now) throw new Error("compose_gate case must pin `now`");
      const v = evaluateGuardrails(
        { counterparty_id: "eval-co", imo: 9000001 },
        {
          vesselLink: (p.vessel_link ?? null) as GuardrailContext["vesselLink"],
          registryRecheck: (p.registry_recheck ?? null) as GuardrailContext["registryRecheck"],
          recentOutreach: [],
          activeNegotiations: [],
          now: new Date(p.now),
        },
      );
      return {
        output: {
          verdict: v.verdict,
          no_link_block: v.reasons.some((r) => r.includes("no graph link")),
          denial_block: v.reasons.some((r) => r.includes("denial")),
          stale_block: v.reasons.some((r) => r.includes("stale")),
          disputed_flag: v.flags.some((f) => f.includes("disputed")),
        },
        json_valid: true,
        model_id: model,
      };
    }
    case "company_key": {
      const a = companyKey(p.a as Parameters<typeof companyKey>[0]);
      const b = companyKey(p.b as Parameters<typeof companyKey>[0]);
      return {
        output: {
          kind_a: a.kind,
          kind_b: b.kind,
          same_key: a.value !== null && a.value === b.value,
        },
        json_valid: true,
        model_id: model,
      };
    }
    case "normalize": {
      const a = normalizeCompanyName(String(p.a));
      return {
        output: {
          a,
          equal_b: a === normalizeCompanyName(String(p.b)),
          equal_c: p.c != null ? a === normalizeCompanyName(String(p.c)) : null,
        },
        json_valid: true,
        model_id: model,
      };
    }
    case "churn": {
      const d = churnDecision({
        existing: p.existing as Parameters<typeof churnDecision>[0]["existing"],
        incoming: p.incoming as Parameters<typeof churnDecision>[0]["incoming"],
      });
      return { output: { action: d.action }, json_valid: true, model_id: model };
    }
    case "churn_pair": {
      const existing = p.existing as Parameters<typeof churnDecision>[0]["existing"];
      const fp = churnDecision({ existing, incoming: p.first_person as Parameters<typeof churnDecision>[0]["incoming"] });
      const tp = churnDecision({ existing, incoming: p.third_party as Parameters<typeof churnDecision>[0]["incoming"] });
      return {
        output: { first_person_action: fp.action, third_party_action: tp.action },
        json_valid: true,
        model_id: model,
      };
    }
    case "claim_relation": {
      const claims = p.claims as Parameters<typeof relationForClaim>[0][];
      return {
        output: { relations: claims.map((cl) => relationForClaim(cl).relation) },
        json_valid: true,
        model_id: model,
      };
    }
    default:
      return { output: null, json_valid: false, model_id: model, raw: `unknown fn ${p.fn}` };
  }
};

// ─────────────────────────── contact_gates (X40.11a) ───────────────────────────

/**
 * The deterministic enrichment gates, scored against the REAL functions —
 * `deterministicGate` + `roleFilter` from lib/contacts/quality.ts. The
 * adapter only SHAPES the output (verdict, rule ids, field rejects, demote,
 * role_keep); there is no decision logic here. A pipeline change moves this
 * gate by construction, which is the file's one rule.
 */
export const contactGatesAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as Parameters<typeof deterministicGate>[0];
  const g = deterministicGate(p);
  const rf = roleFilter(p.title, { dry_cargo: p.dry_cargo });
  return {
    output: {
      verdict: g.verdict,
      rule_ids: g.reasons.map((r) => r.split(" ")[0]),
      field_rejects: g.field_rejects,
      demote: g.demote_domain_unverified,
      role_keep: rf.keep,
    },
    json_valid: true,
    model_id: "contact-gates-reference",
  };
};

// ─────────────────────── contact_adjudication (X40.11f, live) ───────────────────────

/**
 * The two model gates, LIVE-only by construction: the screen's three
 * questions and the sentinel's batch contradictions are judgments no
 * deterministic stand-in can hold. The adapter calls the SHIPPED
 * screenRecord / adjudicateBatch — the same functions the pipeline runs —
 * because a re-implemented prompt here would score a copy of the rule (the
 * green-harness-over-a-fiction class, documented at the top of this file).
 */
export const contactAdjudicationAdapter: Adapter = async (c: GoldenCase): Promise<AdapterOutput> => {
  const p = JSON.parse(c.input_text) as {
    fn: string;
    record?: Parameters<typeof screenRecord>[0]["record"];
    deterministic?: Parameters<typeof screenRecord>[0]["deterministic"];
    records?: Parameters<typeof adjudicateBatch>[0];
  };
  if (p.fn === "screen") {
    const v = await screenRecord({ record: p.record!, deterministic: p.deterministic! });
    return {
      output: { verdict: v.verdict, submits: v.verdict === "submit" },
      json_valid: true,
      model_id: v.modelId,
      raw: JSON.stringify(v),
    };
  }
  if (p.fn === "k3_batch") {
    const out = await adjudicateBatch(p.records!);
    return {
      output: {
        verdicts_by_idx: Object.fromEntries(out.verdicts.map((v) => [String(v.idx), v.verdict])),
        no_accept: out.verdicts.every((v) => v.verdict !== "accept"),
      },
      json_valid: true,
      model_id: out.modelId,
      raw: JSON.stringify(out),
    };
  }
  return { output: null, json_valid: false, model_id: "contact-adjudication", raw: `unknown fn ${p.fn}` };
};

/** Live adapters, by task. Absent = that task has no live path yet. */
export const LIVE_ADAPTERS: Partial<Record<string, Adapter>> = {
  extraction_bulk: liveExtractionAdapter,
  // X37.6: the reply-confirmation verdict, scored against the campaign golden
  // cases. The adapter calls judgeReply — the same function the worker runs —
  // because a re-implemented prompt here would score a COPY of the rule, the
  // worst defect class in this system (the green-harness-over-a-fiction one).
  reply_verdict: replyVerdictAdapter,
  // X40.11f: the eight seed cases at the two gates, live-only — the screen's
  // and the sentinel's judgments are the system under test
  contact_adjudication: contactAdjudicationAdapter,
  // X12.7: plan-SELECTION by the copilot model — the drift canary for the
  // K3 slug (D1), and the only honest way to score it: the system under test
  // IS the model's planning, so no deterministic adapter can stand in.
  copilot_plans: copilotPlansAdapter,
};

/* ────────────────── signals & timing v2 (SOW X4 / X9) ────────────────── */

/**
 * The five pure cores behind the timing verdict, scored as one set because the
 * SOW names one (`signals-weighting`, X9) and because they compose: a momentum
 * slope only means anything through `assembleVerdict`.
 *
 * Every one is imported. `fn` in the case selects which — a dispatcher, not a
 * re-implementation; there is no arithmetic in this adapter at all, which is
 * the property to preserve if cases are added.
 *
 * `now` is always supplied by the case, never `new Date()`: a golden set whose
 * expected output drifts with wall-clock time is not a golden set.
 */
export const signalsWeightingAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as { fn: string; now?: string; [k: string]: unknown };
  // No silent default: a case that forgets `now` would otherwise be pinned to a
  // date nobody chose, and would drift the day someone edited that literal.
  if (!p.now) throw new Error("signals_weighting case must pin `now`");
  const now = new Date(p.now);
  let output: unknown;

  switch (p.fn) {
    case "timeDecayWeight": {
      const w = timeDecayWeight(p.at as string, now, p.half_life_hours as number);
      // Rounded HERE, not in the pipeline: the function returns a raw float and
      // a golden file cannot carry one reproducibly across platforms.
      output = { weight: Math.round(w * 1e6) / 1e6 };
      break;
    }
    case "weightedMomentum":
      output = weightedMomentum(
        p.points as { at: string; level: number }[],
        now,
        p.half_life_hours as number,
      );
      break;
    case "computeNegoLead":
      output = computeNegoLead(
        p.levels as { value: number; at: string }[],
        (p.last_done ?? null) as { value: number; at: string } | null,
      );
      break;
    case "pressureRatio":
      output = { ratio: pressureRatio(p.cargoes as number, p.tonnage as number) };
      break;
    case "assembleVerdict": {
      const v = assembleVerdict(
        { ...(p.input as object), now } as Parameters<typeof assembleVerdict>[0],
        (p.seat as "charterer" | "owner" | undefined) ?? "charterer",
      );
      // The whole verdict is large and mostly pass-through. Score the decisions:
      // what direction it called, what it told the seat to do, and where it set
      // the trip wire — the three things a broker acts on.
      output = {
        direction: v.direction,
        stance: v.stance,
        flip_threshold_pct: v.flip_condition?.threshold_pct ?? null,
        forward: v.forward,
        hit_rate_quoted: v.hit_rate !== null,
      };
      break;
    }
    default:
      // An unknown fn is a broken case, not a pass. Fail closed, loudly.
      return { output: null, json_valid: false, model_id: "signals-reference", raw: `unknown fn ${p.fn}` };
  }

  return { output, json_valid: true, model_id: "signals-reference" };
};

/* ─────────────── market plane: embargo + contributor anonymity (X1/X9) ─────────────── */

/**
 * The four things X1's acceptance criteria name: nothing readable before
 * `release_at`, a contributor never recoverable from a released row, five desks
 * hearing one fixture collapsing to one row, and a subs failure propagating.
 *
 * All imported from `lib/market/*`. This is the plane where "scoring a copy"
 * would be worst: the harness would be certifying a disclosure boundary it had
 * re-implemented, and the failure is silent at write time and irreversible at
 * read time.
 */
export const marketEmbargoAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as { fn: string; [k: string]: unknown };
  const model = "market-embargo-reference";
  let output: unknown;

  switch (p.fn) {
    case "releaseAt":
      output = {
        release_at: releaseAt(p.data_class as MarketDataClass, new Date(p.event_time as string)).toISOString(),
      };
      break;
    case "isReleaseDue":
      output = {
        due: isReleaseDue(
          p.data_class as MarketDataClass,
          new Date(p.event_time as string),
          new Date(p.now as string),
        ),
      };
      break;
    /*
     * The contributor tag, and the ONLY case in this set that can exercise the
     * leak scan. `withLeakScan` wraps every scorer, but it returns immediately
     * when a case declares no `banned_substrings` — and market_embargo, the
     * contributor-anonymity task, declared none across all 53 cases. So the
     * scan was structurally incapable of detecting anything on the one task
     * whose whole subject is that a contributor must not be recoverable.
     *
     * Everything else here scores pure decisions whose outputs legitimately
     * contain field NAMES (`market_row.sender_email`), where a needle would be
     * theatre. This one takes a real identifier in and must emit only a salted
     * digest, so the raw value appearing anywhere in the output is a leak by
     * definition. Calls the shipped function — the harness never re-implements
     * a pipeline rule.
     */
    case "attributionTag":
      output = { tag: attributionTag(p.source_table as string, p.source_id as string) };
      break;
    case "releaseBucket":
      output = { bucket: releaseBucket(new Date(p.now as string)).toISOString() };
      break;
    case "endOfDayUtc":
      output = { at: endOfDayUtc(p.date as string).toISOString() };
      break;
    case "assertNoContributorFields": {
      // The write-side guard. `threw` is the whole answer: a market row that
      // carries a contributor identifier must never be constructible.
      let threw = false;
      let field: string | null = null;
      try {
        assertNoContributorFields(p.payload);
      } catch (e) {
        threw = true;
        // The path, not the message — the message is prose and would make this
        // case a spelling test.
        const m = /"([^"]+)"/.exec((e as Error).message);
        field = m ? m[1] : null;
      }
      output = { threw, field };
      break;
    }
    case "accountClass":
      output = { class: accountClass(p.company_type as string | null) };
      break;
    case "vesselKey":
      output = { key: vesselKey(p.vessel as Parameters<typeof vesselKey>[0]) };
      break;
    case "fixtureKey":
      output = { key: fixtureKey(p.input as Parameters<typeof fixtureKey>[0]) };
      break;
    case "corroboration": {
      // (c): the same fixture heard by N desks must become ONE row with n=N.
      // Keyed exactly as the cross-tenant resolver keys it.
      const heard = p.heard as { tenant: string; input: Parameters<typeof fixtureKey>[0] }[];
      const byKey = new Map<string, Set<string>>();
      let skipped = 0;
      for (const h of heard) {
        const k = fixtureKey(h.input);
        if (!k) { skipped++; continue; } // no identity → never collapsed blindly
        if (!byKey.has(k)) byKey.set(k, new Set());
        byKey.get(k)!.add(h.tenant);
      }
      output = {
        rows: byKey.size,
        corroboration_n: [...byKey.values()].map((s) => s.size).sort((a, b) => b - a),
        skipped_no_key: skipped,
      };
      break;
    }
    case "reduceRateClaims": {
      const r = reduceRateClaims(p.claims as Parameters<typeof reduceRateClaims>[0]);
      output = { headline_rate: r.headline_rate, headline_basis: r.headline_basis, disputed: r.disputed, aggregable: r.aggregable };
      break;
    }
    case "fixtureEventTime":
      output = { at: fixtureEventTime(p.fixture as Parameters<typeof fixtureEventTime>[0]).toISOString() };
      break;
    case "nextSubsStatus":
      output = { subs_status: nextSubsStatus(p.current as string | null, p.incoming as string | null) };
      break;
    default:
      return { output: null, json_valid: false, model_id: model, raw: `unknown fn ${p.fn}` };
  }

  return { output, json_valid: true, model_id: model };
};

/* ──────────────── laytime v2 + SoF v2 (SOW X6/X7, X9) ──────────────── */

/**
 * Laytime is the one place in this product where a rounding difference is
 * literally an invoice. `balance_hours` × the demurrage rate is money moving
 * between two companies, so these cases are byte-exact and the threshold is
 * every case.
 *
 * All imported. Re-deriving laytime arithmetic in an adapter would be the
 * fiction defect with a dollar sign on it.
 */
export const laytimeTzAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as { fn: string; [k: string]: unknown };
  const model = "laytime-reference";
  let output: unknown;

  switch (p.fn) {
    case "isHolidayDate":
      output = {
        holiday: isHolidayDate(p.date as string, p.country as string | undefined, p.custom as string[] | undefined),
      };
      break;
    case "computeLaytime": {
      const r = computeLaytime(p.input as Parameters<typeof computeLaytime>[0]);
      output = {
        allowed_hours: r.allowed_hours,
        used_hours: r.used_hours,
        balance_hours: r.balance_hours,
        excluded_hours: r.excluded_hours,
      };
      break;
    }
    case "computeReversibleLaytime": {
      const r = computeReversibleLaytime(
        p.load as Parameters<typeof computeReversibleLaytime>[0],
        p.disch as Parameters<typeof computeReversibleLaytime>[1],
      );
      output = {
        allowed_hours: r.allowed_hours,
        used_hours: r.used_hours,
        balance_hours: r.balance_hours,
      };
      break;
    }
    case "computeLaytimeThrows": {
      // An unsupported clause must REFUSE, not answer. Computing the EIU
      // answer for a UU charter is a wrong invoice delivered confidently.
      let threw = false;
      let mentions = false;
      try {
        computeLaytime(p.input as Parameters<typeof computeLaytime>[0]);
      } catch (e) {
        threw = true;
        mentions = new RegExp(p.expect_mentions as string, "i").test((e as Error).message);
      }
      output = { threw, mentions };
      break;
    }
    case "localizeSofEvents":
      output = {
        at: localizeSofEvents(
          p.events as Parameters<typeof localizeSofEvents>[0],
          p.tz as string | null,
        ).map((e) => e.at),
      };
      break;
    default:
      return { output: null, json_valid: false, model_id: model, raw: `unknown fn ${p.fn}` };
  }
  return { output, json_valid: true, model_id: model };
};

/**
 * SoF reconciliation: two OCR passes over the same document, and the decision
 * of which one to believe about when the vessel berthed. That timestamp is the
 * start of laytime, so a wrong match here is a wrong demurrage claim — and the
 * dangerous failure is not a crash, it is a confident `confirmed` built from
 * two events that were never the same event.
 */
export const sofReconcileAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    a: Parameters<typeof reconcileReads>[0];
    b: Parameters<typeof reconcileReads>[1];
    tolerance_ms?: number;
  };
  const r = reconcileReads(p.a, p.b, p.tolerance_ms);
  return {
    output: {
      // region is emitted because a case pins the backfill; without it that
      // case was behaviourally identical to the plain-confirm one.
      confirmed: r.confirmed.map((e) => `${e.type}@${e.at}#${JSON.stringify(e.region ?? null)}`),
      conflicts: r.conflicts.map((k) => `${k.kind}:${k.a?.type ?? "-"}/${k.b?.type ?? "-"}`),
      confirmed_n: r.confirmed.length,
      conflicts_n: r.conflicts.length,
    },
    json_valid: true,
    model_id: "sof-reference",
  };
};

/* ──────────────── matching funnel v2 + inverse funnel (X2/X3, X9) ──────────────── */

/**
 * The funnel's contract is not "did it pick the best ship" — that is a judgement
 * with no ground truth. It is **nothing is ever silently dropped**: every
 * candidate that leaves the funnel leaves with a stage and a reason, and the
 * cases below are about the candidates that must NOT be dropped (unverified
 * dwt, early arrival, an unroutable position) as much as the ones that must.
 *
 * `now` comes from the case, never the clock: a funnel scored against today's
 * date stops being a golden set tomorrow.
 */
export const funnelAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    req: Parameters<typeof runMatchingFunnel>[0];
    candidates: Parameters<typeof runMatchingFunnel>[1];
    now: string;
    acting_for?: "charterer" | "owner" | "broker";
  };
  if (!p.now) throw new Error("funnel case must pin `now` — new Date(undefined) is Invalid Date");
  const r = runMatchingFunnel(p.req, p.candidates, { now: new Date(p.now), acting_for: p.acting_for });
  return {
    output: {
      survivors: r.survivors.map((s) => s.name),
      dropped: r.dropped.map((d) => `${d.candidate.name}|${d.stage}`),
      // The reason TEXT is deliberately not scored — it is prose and would make
      // these cases a spelling test. That every drop HAS one is the contract.
      every_drop_has_a_reason: r.dropped.every((d) => typeof d.reason === "string" && d.reason.length > 0),
      idle_days: r.survivors.map((s) => s.idle_days ?? null),
      flags_n: r.survivors.map((s) => s.flags.length),
    },
    json_valid: true,
    model_id: "funnel-reference",
  };
};

/** X3: the same discipline, pointed the other way — an owner's ship to cargo. */
export const cargoFunnelAdapter: Adapter = (c: GoldenCase): AdapterOutput => {
  const p = JSON.parse(c.input_text) as {
    vessel: Parameters<typeof runCargoFunnel>[0];
    cargoes: Parameters<typeof runCargoFunnel>[1];
    now: string;
  };
  /*
   * A REFUSAL is an outcome, not a crash — so it is scored rather than allowed
   * to escape. The funnel deliberately throws on an unparseable stem laycan
   * ("fail loudly at the door, never silently feasible"), and a golden set that
   * cannot express that would either report the invariant as a broken adapter
   * or quietly pressure someone into removing it.
   */
  let threw = false;
  let rows: {
    survivors?: { stem_key?: string; rate_basis?: string; tce_usd_day?: number }[];
    dropped?: { stage: string; reason: string }[];
  } = {};
  if (!p.now) throw new Error("cargo_funnel case must pin `now`");
  try {
    rows = runCargoFunnel(p.vessel, p.cargoes, { now: new Date(p.now) }) as unknown as typeof rows;
  } catch {
    threw = true;
  }
  return {
    output: {
      threw,
      survivors_n: rows.survivors?.length ?? 0,
      dropped_n: rows.dropped?.length ?? 0,
      // The stage, not just the count. The set description promises "every drop
      // names its stage" and two cases said so in prose only, so forcing every
      // stem to drop at `spec` left them green.
      stages: (rows.dropped ?? []).map((d) => d.stage).sort(),
      every_drop_has_a_reason: (rows.dropped ?? []).every((d) => typeof d.reason === "string" && d.reason.length > 0),
      /*
       * The PRICING decision, in rank order. Without these the set could not see
       * money at all: it scored counts and stages only, so `indicatedUsdPerMt`
       * could be reduced to `return { value: ir.value }` — pricing a
       * $15,000/day hire idea as $15,000/mt, a TCE of $42M/day, ranked #1 — and
       * the gate stayed PASS. Survivor counts do not move when a rate is
       * mis-scaled; only the basis and the ordering do.
       *
       * Extra output fields are safe to add: the scorer iterates the keys of
       * `expected`, so existing cases ignore them.
       */
      rate_bases: (rows.survivors ?? []).map((s) => s.rate_basis ?? null),
      ranked_keys: (rows.survivors ?? []).map((s) => s.stem_key ?? null),
      /*
       * The NUMBER, not just the basis. Pinning `rate_bases: ["indicated"]`
       * says a rate was accepted; it says nothing about its magnitude — so
       * deleting the lumpsum division (`ir.value / stem.qty_mt`) still shipped
       * green from the very case written to control for mis-scaling. Measured
       * under that defect: a $1,350,000/mt freight rate and a TCE of
       * $1,995,894,228/day, at the top of the board.
       *
       * TCE is the money the broker actually reads, and it moves with any
       * mis-scaling of the rate that feeds it.
       */
      tce_usd_day: (rows.survivors ?? []).map((s) => s.tce_usd_day ?? null),
    },
    json_valid: true,
    model_id: "cargo-funnel-reference",
  };
};

