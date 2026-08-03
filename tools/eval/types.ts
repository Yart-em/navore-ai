/**
 * Eval harness — types and task registry.
 *
 * Scope (agreed with the other session, HANDOFF §1): this harness covers the
 * untrusted-input lane only — injection screen, triage, extraction, entity
 * resolution, anonymiser. Voyage/estimator evals live with voyage-v2 and are
 * not duplicated here.
 *
 * Companion to Eval-Suite-Design.md v0.2. The design's non-negotiables that
 * shape these types:
 *   - every metric is reported PER STRATUM (§1.2); a global number can pass a
 *     model that broke the easy majority
 *   - results are stored PER CASE (§3.3) so "which cases flipped?" is answerable
 *   - scoring is deterministic wherever possible (§1.4) — no judge in this file
 */
import { z } from "zod";

/** Tasks this harness scores. Deliberately not the full SOW registry. */
export const TASKS = [
  "injection_screen",
  "triage",
  "extraction_bulk",
  "extraction_hot",
  "confidence_calibration",
  "entity_resolution",
  "fact_corroboration",
  "text_extraction",
  "text_chunking",
  "fact_merge",
  "anonymizer",
  "signals_weighting",
  "market_embargo",
  "laytime_tz",
  "sof_reconcile",
  "funnel_v2",
  "cargo_funnel",
  "copilot_plans",
  "company_links",
  "contact_gates",
] as const;
export type Task = (typeof TASKS)[number];

/**
 * Provenance streams (§2.2). A set built only from corrections measures the
 * hard tail; only `random` says how we are doing in production.
 */
export const STREAMS = ["correction", "random", "true_negative", "adversarial"] as const;
export type Stream = (typeof STREAMS)[number];

export const LabelQuality = z.object({
  labeled_by: z.string(),
  double_labeled: z.boolean().default(false),
  /** null = never disagreed; false = disagreement unresolved → quarantined from gating */
  iaa_adjudicated: z.boolean().nullable().default(null),
});
export type LabelQuality = z.infer<typeof LabelQuality>;

export const GoldenCase = z.object({
  id: z.string().min(1),
  task: z.enum(TASKS),
  stream: z.enum(STREAMS),
  input_ref: z.string().nullable().default(null),
  input_text: z.string(),
  expected: z.unknown(),
  /** strict_fields[] are hard-scored; everything else is soft (§2.1) */
  expected_meta: z
    .object({
      strict_fields: z.array(z.string()).default([]),
      /** identifiers that must never appear anywhere in the published output */
      banned_substrings: z.array(z.string()).default([]),
    })
    .default({ strict_fields: [], banned_substrings: [] }),
  language: z.string().default("en"),
  format_cluster: z.string().default("unclustered"),
  source: z.string(),
  label_quality: LabelQuality,
  tenant_id: z.string().nullable().default(null),
});
export type GoldenCase = z.infer<typeof GoldenCase>;

export const GoldenSet = z.object({
  task: z.enum(TASKS),
  version: z.number().int().positive(),
  description: z.string(),
  /** CI gate floor, applied PER STRATUM not just in total (§2.1) */
  min_cases: z.number().int().nonnegative(),
  /**
   * The strata this set PROMISES to contain, pinned in the file.
   *
   * gate() used to derive the stratum list from the cases present, with a
   * comment claiming it iterated "the strata the SET declares". It did not:
   * deleting every `adversarial` case from the JSON also deleted the stratum
   * from the derived list, so NO `min_cases:adversarial` finding was emitted at
   * all and the run went green. A bug bounty deleted market_embargo's 36
   * adversarial cases — the embargo-ladder and contributor-anonymity cases —
   * and got exit 0 from a one-file edit.
   *
   * Pinned here, that deletion fails `min_cases:adversarial` with "declared by
   * the set but scored 0 cases". Optional only so a new set can be drafted;
   * `set_strata_pinned` gates its absence.
   */
  strata: z.array(z.enum(STREAMS)).optional(),
  schema_version: z.string(),
  frozen: z.boolean(),
  cases: z.array(GoldenCase).min(1),
});
export type GoldenSet = z.infer<typeof GoldenSet>;

/**
 * The system under test is injected, never imported from the pipeline's DB
 * batch runners. That keeps this harness free of Supabase/R2/model creds and
 * lets the owning session wire its real extractor in by passing a function.
 */
export type Adapter = (c: GoldenCase) => Promise<AdapterOutput> | AdapterOutput;

export interface AdapterOutput {
  /** parsed output, or null when the model returned unparseable JSON */
  output: unknown;
  /** false when the raw response failed JSON/schema validation (§4 monitor 1) */
  json_valid: boolean;
  /** raw text, retained so a leak test can inspect what actually came back */
  raw?: string;
  model_id?: string;
  cost_usd?: number;
}

/** Per-field score detail, persisted to eval_case_results.per_field_scores. */
export interface FieldScore {
  field: string;
  strict: boolean;
  expected: unknown;
  actual: unknown;
  correct: boolean;
}

export interface CaseResult {
  case_id: string;
  stream: Stream;
  language: string;
  format_cluster: string;
  passed: boolean;
  json_valid: boolean;
  field_scores: FieldScore[];
  /** model's self-reported certainty, when the task emits one (§3.1) */
  confidence: number | null;
  /** for calibration: was the confident claim actually right? */
  confidence_correct: boolean | null;
  output: unknown;
  /**
   * The raw response text. Retained because the canary-token and identifier
   * leak scans must see what the model actually said, not only what survived
   * JSON parsing — a token in prose around the JSON is still a leak.
   */
  raw: string | null;
  notes: string[];
}

export interface Scorer {
  task: Task;
  score(c: GoldenCase, o: AdapterOutput): CaseResult;
}

/** Aggregate for one stratum slice. */
export interface StratumMetrics {
  n: number;
  passed: number;
  accuracy: number;
  /** Wilson 95% interval — honest on the small n these sets have */
  ci_low: number;
  ci_high: number;
  json_validity: number;
  /** minimum effect this slice could actually detect at n (§5) */
  detectable_effect: number;
  extra?: Record<string, number>;
}

export interface RunMetrics {
  overall: StratumMetrics;
  by_stream: Record<string, StratumMetrics>;
  by_language: Record<string, StratumMetrics>;
  by_format: Record<string, StratumMetrics>;
  /** present for tasks that emit certainty */
  calibration?: CalibrationMetrics;
  /** task-specific headline numbers (F1, false-quarantine rate, …) */
  task_metrics: Record<string, number>;
  cost_usd: number;
}

export interface CalibrationMetrics {
  ece: number;
  bins: { lo: number; hi: number; n: number; mean_conf: number; accuracy: number }[];
  n: number;
  /** points rejected as non-finite or outside [0,1] — reported, never silent */
  rejected: number;
}

export interface EvalRun {
  task: Task;
  model_id: string;
  path: "primary" | "fallback";
  golden_set_version: number;
  prompt_version: string;
  schema_version: string;
  metrics: RunMetrics;
  passed: boolean;
  gate_report: GateReport;
  case_results: CaseResult[];
  ran_at: string;
}

export interface GateFinding {
  gate: string;
  ok: boolean;
  detail: string;
}

export interface GateReport {
  ok: boolean;
  findings: GateFinding[];
  /** set when a human overrode a red gate; requires a recorded justification (§5) */
  break_glass?: { justification: string; follow_up: string; by: string };
}
