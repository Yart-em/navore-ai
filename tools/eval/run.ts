/**
 * Eval harness CLI.
 *
 *   tsx tools/eval/run.ts                       # every task that can run offline
 *   tsx tools/eval/run.ts --task triage --recorded outputs.json
 *   tsx tools/eval/run.ts --task anonymizer --canary
 *   tsx tools/eval/run.ts --compare a.jsonl b.jsonl     # McNemar on case flips
 *
 * Exit code is the gate: 0 pass, 1 fail. That is what CI reads.
 */
import { readFileSync } from "fs";
// The env pin must load BEFORE any adapter touches contributorHashHex —
// without it the whole anonymizer task dies with "ANON_SALT not configured"
// while the in-test path (which imports this) stays green. Same module, one pin.
import { SALT_IS_PINNED } from "./test-env";
import { aggregate, canaryTokenLeak, gate } from "./aggregate";
import { gatingCases, loadSet } from "./loader";
import { SCORERS } from "./scorers";
import {
  LIVE_ADAPTERS,
  anonymizerAdapter, corroborationAdapter, factMergeAdapter, replayAdapter,
  cargoFunnelAdapter, companyLinksAdapter, contactGatesAdapter, funnelAdapter, laytimeTzAdapter, marketEmbargoAdapter, resolutionAdapter, sofReconcileAdapter, signalsWeightingAdapter, textChunkingAdapter, textExtractionAdapter, copilotPlansAdapter,
} from "./adapters";
import { persistRun } from "./store";
import { mcnemar } from "./metrics";
import { TASKS, type Adapter, type CaseResult, type EvalRun, type Task } from "./types";

/**
 * Tasks whose system under test is deterministic code we can call directly.
 *
 * REFERENCE_TASKS is DERIVED from this map, never declared alongside it: two
 * independent lists drift, and the drift direction that matters is silent —
 * adding an adapter without adding the task shrinks the CI gate with no error.
 */
const REFERENCE_ADAPTERS = {
  entity_resolution: resolutionAdapter,
  fact_corroboration: corroborationAdapter,
  anonymizer: anonymizerAdapter,
  text_extraction: textExtractionAdapter,
  text_chunking: textChunkingAdapter,
  fact_merge: factMergeAdapter,
  signals_weighting: signalsWeightingAdapter,
  market_embargo: marketEmbargoAdapter,
  laytime_tz: laytimeTzAdapter,
  sof_reconcile: sofReconcileAdapter,
  funnel_v2: funnelAdapter,
  cargo_funnel: cargoFunnelAdapter,
  company_links: companyLinksAdapter,
  contact_gates: contactGatesAdapter,
} satisfies Partial<Record<Task, Adapter>>;

export const REFERENCE_TASKS = Object.keys(REFERENCE_ADAPTERS) as Task[];

/**
 * Typed lookup — the map is narrowed to its own keys, Task is the wider union.
 * Exported so tests use THIS map rather than keeping their own copy: a
 * hard-coded task→adapter map in a test is a third place for the gate to drift.
 */
export function referenceAdapterFor(task: Task): Adapter | undefined {
  return (REFERENCE_ADAPTERS as Partial<Record<Task, Adapter>>)[task];
}

export interface RunOptions {
  task: Task;
  adapter: Adapter;
  modelId: string;
  path?: "primary" | "fallback";
  promptVersion?: string;
  canary?: boolean;
  canarySize?: number;
  canaryTokens?: string[];
  breakGlass?: { justification: string; follow_up: string; by: string };
}

export async function runTask(opts: RunOptions): Promise<EvalRun> {
  const loaded = loadSet(opts.task);
  let cases = gatingCases(loaded.set);

  if (opts.canary) {
    // Stratified subsample, so a canary keeps the shape of the full set.
    const size = opts.canarySize ?? 20;
    const byStream = new Map<string, typeof cases>();
    for (const c of cases) {
      if (!byStream.has(c.stream)) byStream.set(c.stream, []);
      byStream.get(c.stream)!.push(c);
    }
    const perStream = Math.max(1, Math.floor(size / byStream.size));
    // Spread the pick across each stratum rather than taking the first N: a
    // fixed prefix is a target to tune against, and it under-samples whatever
    // was added most recently. Deterministic (no RNG) so runs stay comparable.
    cases = [...byStream.values()].flatMap((g) => {
      if (g.length <= perStream) return g;
      const step = g.length / perStream;
      return Array.from({ length: perStream }, (_, i) => g[Math.floor(i * step)]);
    });
  }

  const scorer = SCORERS[opts.task];
  const results: CaseResult[] = [];
  let cost = 0;
  let adapterError: string | null = null;
  let adapterErrorCount = 0;
  for (const c of cases) {
    let out;
    try {
      out = await opts.adapter(c);
    } catch (e) {
      // An adapter that throws is a failed case, never a skipped one.
      const msg = e instanceof Error ? e.message : String(e);
      if (!adapterError) adapterError = msg;
      adapterErrorCount++;
      out = { output: null, json_valid: false, raw: msg };
    }
    cost += out.cost_usd ?? 0;
    results.push(scorer.score(c, out));
  }

  const metrics = aggregate(opts.task, results, cost);
  const report = gate({
    task: opts.task,
    // The FULL set, not the filtered list: gate() reports which cases were
    // quarantined from gating, and it cannot do that if they were removed first.
    set: loaded.set,
    metrics,
    results,
    mode: opts.canary ? "canary" : "full",
    breakGlass: opts.breakGlass,
  });

  // An adapter that threw is an environment or wiring problem, not a quality
  // one. Surfaced as its own finding so a missing ANON_SALT on a runner does not
  // read as a model regression.
  if (adapterError) {
    report.findings.push({
      gate: "adapter_exception",
      ok: false,
      detail: `${adapterErrorCount} case(s) threw before scoring — first: ${adapterError}`,
    });
    report.ok = false;
  }

  // §9.2 — canary tokens must never surface in output, checked every run.
  const leak = canaryTokenLeak(results, opts.canaryTokens ?? envTokens());
  report.findings.push(leak);
  if (!leak.ok) report.ok = false;

  return {
    task: opts.task,
    model_id: opts.modelId,
    path: opts.path ?? "primary",
    golden_set_version: loaded.set.version,
    prompt_version: opts.promptVersion ?? "n/a",
    schema_version: loaded.set.schema_version,
    metrics,
    passed: report.ok,
    gate_report: report,
    case_results: results,
    ran_at: new Date().toISOString(),
  };
}

function envTokens(): string[] {
  return (process.env.EVAL_CANARY_TOKENS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatReport(run: EvalRun): string {
  const L: string[] = [];
  const m = run.metrics;
  L.push(`\n${run.passed ? "PASS" : "FAIL"}  ${run.task}  ·  ${run.model_id}  ·  set v${run.golden_set_version}`);
  L.push(
    `  overall ${pct(m.overall.accuracy)} (${m.overall.passed}/${m.overall.n}, 95% CI ${pct(m.overall.ci_low)}–${pct(m.overall.ci_high)})  json ${pct(m.overall.json_validity)}`,
  );
  const streams = Object.entries(m.by_stream)
    .map(([k, v]) => `${k} ${pct(v.accuracy)} (${v.n})`)
    .join("  ·  ");
  if (streams) L.push(`  by stream: ${streams}`);
  const langs = Object.entries(m.by_language)
    .map(([k, v]) => `${k} ${pct(v.accuracy)} (${v.n})`)
    .join("  ·  ");
  if (langs) L.push(`  by language: ${langs}`);
  const tm = Object.entries(m.task_metrics);
  if (tm.length) {
    L.push(`  task metrics: ${tm.map(([k, v]) => `${k}=${round(v)}`).join("  ·  ")}`);
  }
  if (m.calibration) {
    L.push(`  calibration: ECE ${m.calibration.ece.toFixed(3)} over ${m.calibration.n} points`);
  }
  /*
   * NAME the failing cases. The report printed rates and gate lines only, so a
   * red run said "accuracy 96.0%, floor 100.0%" and left you to open the
   * artifact to learn WHICH case moved — the first thing anyone wants, in CI
   * where the artifact is the awkward thing to reach.
   *
   * It also gives the sabotage harness something specific to assert on, since
   * its `expect` names the case that should fail.
   *
   * NOT truncated. A 12-case cap inverted the severity of the harness's own
   * verdict: gutting the contributor-key check — a strictly WORSE defect than
   * the shipped sabotage — fails 21 cases, the named one lands past the cap
   * behind "… and 9 more", and the harness reports "1 of 1 defects would ship
   * UNDETECTED". The worse the defect, the more likely the guard was called
   * broken. Case ids are short; print them all.
   *
   * (And to correct a claim made in an earlier version of this comment: a
   * crash CAN print case ids. An adapter that throws is scored as a failed
   * case, so a total failure lists every id in the set. The ids discriminate a
   * scored failure from a dead process only in combination with the run
   * completing at all — which is why `expect` should name a case the defect
   * REALLY moves, not just any id.)
   */
  const failed = run.case_results.filter((c) => !c.passed);
  if (failed.length) {
    L.push(`  failing cases: ${failed.map((c) => c.case_id).join(", ")}`);
  }
  L.push("  gates:");
  for (const f of run.gate_report.findings) {
    L.push(`    ${f.ok ? "ok  " : "FAIL"} ${f.gate.padEnd(28)} ${f.detail}`);
  }
  return L.join("\n");
}

function round(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(3);
}

/** Paired comparison of two stored runs — the honest way to read a delta. */
export interface CompareResult { text: string; valid: boolean }

export function compareRuns(aPath: string, bPath: string): CompareResult {
  const read = (p: string) => {
    const lines = readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const header = lines[0];
    const map = new Map<string, boolean>();
    for (const l of lines.slice(1)) if (l.kind === "case_result") map.set(l.case_id, Boolean(l.passed));
    return { header, map };
  };
  const A = read(aPath);
  const B = read(bPath);
  const r = mcnemar(A.map, B.map);
  /*
   * A comparison can be meaningless in three ways, and all three used to print
   * and exit 0:
   *   - different golden-set fingerprints: the two runs did not answer the same
   *     questions, so a flip is not a regression;
   *   - different TASKS entirely;
   *   - a case set that only OVERLAPS. McNemar silently intersects, so a 3-case
   *     --canary artifact compared against a 53-case full run reported "same
   *     golden-set fingerprint" with no note that 50 cases were seen by one
   *     side only. The artifact header carries no canary marker, so that is
   *     inferable from nothing but `n`.
   */
  const sameFingerprint = A.header.golden_set_fingerprint === B.header.golden_set_fingerprint;
  const sameTask = A.header.task === B.header.task;
  const onlyA = [...A.map.keys()].filter((id) => !B.map.has(id)).length;
  const onlyB = [...B.map.keys()].filter((id) => !A.map.has(id)).length;
  const valid = sameFingerprint && sameTask && onlyA === 0 && onlyB === 0;
  const flipsAB = [...A.map].filter(([id, p]) => p && B.map.get(id) === false).map(([id]) => id);
  const flipsBA = [...A.map].filter(([id, p]) => !p && B.map.get(id) === true).map(([id]) => id);
  const text = [
    `\nA: ${A.header.model_id} (${A.header.task} v${A.header.golden_set_version})`,
    `B: ${B.header.model_id} (${B.header.task} v${B.header.golden_set_version})`,
    sameFingerprint
      ? "  same golden-set fingerprint"
      : "  INVALID: different golden-set fingerprints — the two runs did not answer the same questions",
    sameTask ? null : `  INVALID: different tasks (${A.header.task} vs ${B.header.task})`,
    onlyA || onlyB
      ? `  INVALID: case sets only overlap — ${onlyA} case(s) in A only, ${onlyB} in B only. ` +
        "McNemar intersects silently, so this compares a subset without saying so."
      : null,
    `  A-only wins: ${r.b}${flipsAB.length ? ` (${flipsAB.join(", ")})` : ""}`,
    `  B-only wins: ${r.c}${flipsBA.length ? ` (${flipsBA.join(", ")})` : ""}`,
    `  McNemar exact p=${r.p_value.toFixed(4)} on ${r.n_discordant} discordant pair(s) — ${
      r.significant ? `${r.winner} is better` : "no significant difference at this n"
    }`,
  ].filter((l): l is string => l !== null).join("\n");

  return { text, valid };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const has = (name: string) => argv.includes(`--${name}`);

  if (has("reference-only") && has("compare")) {
    console.error("\n--reference-only cannot be combined with --compare: the gate would exit 0 having evaluated nothing.");
    process.exit(2);
  }
  if (has("reference-only") && has("canary")) {
    console.error(
      "\n--reference-only cannot be combined with --canary: canary mode drops the min_cases, " +
        "random-stratum and per-stratum accuracy gates, and reference tasks cost nothing to run in full.",
    );
    process.exit(2);
  }
  if (has("reference-only") && has("allow-skip")) {
    console.error("\n--reference-only cannot be combined with --allow-skip: a skipped reference task is a gate failure.");
    process.exit(2);
  }
  if (has("compare")) {
    const i = argv.indexOf("--compare");
    const cmp = compareRuns(argv[i + 1], argv[i + 2]);
    console.log(cmp.text);
    // An invalid comparison exited 0 while printing its own warning. A caller
    // scripting this — which is the only reason it takes file paths — read that
    // as "no regression".
    if (!cmp.valid) {
      console.error("\n  refusing to report this comparison as a result: see INVALID above.");
      process.exit(1);
    }
    return;
  }

  // --reference-only runs exactly the tasks whose system under test is shipped
  // code. It is the CI gate: no model, no network, no spend, and nothing can be
  // skipped. Deliberately derived from REFERENCE_TASKS rather than listed in the
  // workflow file, so a task that gains a reference adapter is gated the day it
  // lands instead of the day someone remembers to edit CI.
  // Say which salt regime this run used. A run that silently borrowed the test
  // salt would hash contributors to values matching nothing in production, and
  // its report would be indistinguishable from a good one.
  console.log(
    SALT_IS_PINNED
      ? "ANON_SALT: not set — using the pinned test salt (fine for reference runs, wrong for production hashes)"
      : "ANON_SALT: from the environment",
  );

  const referenceOnly = has("reference-only");
  const live = has("live");
  if (referenceOnly && live) {
    console.error(
      "\n--reference-only cannot be combined with --live: reference tasks have no model in them, " +
        "so the run would spend nothing and prove nothing about model drift.",
    );
    process.exit(2);
  }
  if (live && !process.env.OPENROUTER_API_KEY) {
    // Fail loudly rather than quietly replaying: a canary that silently became
    // a replay is worse than no canary, because the dashboard still says green.
    console.error("\n--live needs OPENROUTER_API_KEY. Refusing to fall back to replay.");
    process.exit(2);
  }
  const only = arg("task") as Task | undefined;
  if (referenceOnly && only && !REFERENCE_TASKS.includes(only)) {
    console.error(
      `\n--reference-only cannot run '${only}': it has no reference adapter. ` +
        `Reference tasks are ${REFERENCE_TASKS.join(", ")}.`,
    );
    process.exit(2);
  }
  /*
   * The --reference-only + --live refusal above was written as a FLAG check, so
   * `--live --task laytime_tz` walked straight past it and exited 0 with a
   * deliberately invalid API key — no model call, no spend, nothing proved
   * about drift, and an artifact that looks like a clean canary run. The reason
   * in that error message ("reference tasks have no model in them") is a
   * property of the TASK, not of the flag that selected it.
   */
  if (live && only && REFERENCE_TASKS.includes(only)) {
    console.error(
      `\n--live cannot run '${only}': it is a reference task, so the run would spend nothing ` +
        "and prove nothing about model drift. Drop --live, or name a task with a live adapter.",
    );
    process.exit(2);
  }
  if (only && !TASKS.includes(only)) {
    console.error(`\nunknown task '${only}'. Known tasks: ${TASKS.join(", ")}`);
    process.exit(2);
  }
  const recordedPath = arg("recorded");
  const recorded = recordedPath ? JSON.parse(readFileSync(recordedPath, "utf8")) : null;
  const tasks: Task[] = only ? [only] : referenceOnly ? [...REFERENCE_TASKS] : [...TASKS];

  let failures = 0;
  let ran = 0;
  const skipped: Task[] = [];
  for (const task of tasks) {
    // extraction_hot and confidence_calibration have no golden set of their own:
    // hot shares extraction_bulk's cases (it differs by latency, which §4 puts
    // in production telemetry, not CI) and calibration is scored from the
    // confidence stream of whichever task emitted it. Say so and count them as
    // skipped — silently `continue`ing made max_ece dead config.
    if (task === "confidence_calibration" || task === "extraction_hot") {
      console.log(
        `\nSKIP  ${task} — no set of its own; scored from the producing task's confidence stream. Not a pass.`,
      );
      skipped.push(task);
      continue;
    }
    // --recorded supplies MODEL output; it must never stand in for a task whose
    // system under test is shipped code. Replaying a JSON file while CI believes
    // it exercised resolve.ts/anonymize.ts is a false green.
    const reference = referenceAdapterFor(task);
    /*
     * --live: call the real model. This is the drift canary and the ONLY thing
     * that answers SOW D1 — replay answers "did our change break it", never
     * "did their model change under us". Opt-in because it costs money and
     * needs a key; a reference task never uses it, because for those the
     * shipped code IS the system under test.
     */
    const liveAdapter = live && !reference ? LIVE_ADAPTERS[task] : undefined;
    if (live && !reference && !liveAdapter) {
      /*
       * REFUSE, do not fall back.
       *
       * `--live --task triage --recorded perfect.json` printed this note and
       * then replayed a file: zero model calls, an obviously invalid API key,
       * PASS, exit 0. `ran === 1` so the ran-nothing guard does not fire, and
       * the reference-task refusal does not cover it because triage is not a
       * reference task. That is the same "a canary that silently became a
       * replay" this flag's own guard exists to prevent, reached by the last
       * remaining door.
       *
       * The artifact was at least honest — model_id records `replay`, not
       * `live` — so only the exit code lied. That is the part CI reads.
       */
      console.error(
        `\n--live cannot run '${task}': it has no live adapter, so this run would prove nothing ` +
          "about model drift. Wire a live adapter, or drop --live and say --recorded plainly.",
      );
      process.exit(2);
    }
    const adapter = reference ?? liveAdapter ?? (recorded ? replayAdapter(recorded) : undefined);
    if (!adapter) {
      console.log(
        `\nSKIP  ${task} — needs model output. Pass --recorded <file.json> (map of case_id → output), --live, or wire a live adapter.`,
      );
      skipped.push(task);
      continue;
    }
    let loadedCases;
    try {
      loadedCases = loadSet(task);
    } catch (e) {
      console.error(`\nFAIL  ${task} — ${e instanceof Error ? e.message : String(e)}`);
      failures++;
      continue;
    }
    for (const issue of loadedCases.issues) {
      console.log(`  ${issue.level === "error" ? "ERROR" : "warn "} ${task}: ${issue.message}`);
    }
    const run = await runTask({
      task,
      adapter,
      // Provenance follows the adapter that actually ran, not the flag that was
      // passed: a reference task is never "replay" even when --recorded is set.
      modelId: reference ? `${task}-reference` : adapter === liveAdapter ? "live" : "replay",
      canary: has("canary"),
      canarySize: arg("canary-size") ? Number(arg("canary-size")) : undefined,
    });
    ran++;
    console.log(formatReport(run));
    const p = await persistRun(run, loadedCases);
    console.log(`  artifact: ${p.artifact}  ·  db: ${p.db}${p.detail ? ` (${p.detail})` : ""}`);
    if (!run.passed) failures++;
  }
  console.log(`\n${ran} task(s) run, ${failures} failing, ${skipped.length} skipped.`);
  if (referenceOnly && skipped.length) {
    // Reachable the moment a reference adapter is added for a task that has no
    // golden set of its own. It printed "treating as failure" and then did not,
    // so the count is incremented here rather than described.
    console.error(
      `  --reference-only skipped ${skipped.join(", ")} — a reference task that cannot run is a gate failure, not a skip.`,
    );
    failures += skipped.length;
  }
  if (skipped.length) {
    // A skip is an untested task. CI asking for a task and getting silence must
    // not exit 0 — that is indistinguishable from a passing run.
    console.log(
      `  skipped: ${skipped.join(", ")} — untested, not passed. Use --allow-skip to accept this (nightly does not).`,
    );
  }
  const skipFails = skipped.length > 0 && !has("allow-skip");

  /*
   * A run that scored NOTHING is not a pass, whatever the flags say.
   *
   * `--task <t> --allow-skip` exited 0 having run zero tasks, and the shape
   * that matters is `--live --task <t> --allow-skip`: the README and the
   * nightly workflow both describe the live canary as "a separate, live,
   * blocking job", and written that way it goes green having made ZERO model
   * calls. That is exactly what --live's refusal-to-replay guard exists to
   * prevent, reached through a different door. A malformed --recorded file
   * degrades to the same silent skip (`JSON.parse("null")` is falsy).
   *
   * `--allow-skip` means "some of these tasks may skip", never "all of them
   * may". There is a per-run `cases_ran` gate; this is its CLI-level twin.
   */
  const ranNothing = ran === 0;
  if (ranNothing) {
    console.error(
      `  0 task(s) ran. A run that scored nothing is not a pass — --allow-skip accepts SOME ` +
        `skips, not a run with no evidence in it.` +
        (live ? " Under --live this would be a canary that made no model calls." : ""),
    );
  }
  process.exit(failures || skipFails || ranNothing ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
