/**
 * Result persistence (Eval-Suite-Design.md §3.3).
 *
 * Two sinks, deliberately:
 *   - a JSONL artifact, always written, so a run in CI without credentials is
 *     still fully auditable and diffable;
 *   - `eval_runs` / `eval_case_results` in Postgres when a service key exists.
 *
 * Per-case rows are what make "which cases flipped?" answerable, so they are
 * never summarised away.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { EvalRun } from "./types";
import type { LoadedSet } from "./loader";

export const RUNS_DIR = join(__dirname, "runs");

export interface PersistResult {
  artifact: string;
  db: "written" | "skipped_no_credentials" | "skipped_no_case_ids" | "failed";
  detail?: string;
}

function slug(s: string): string {
  return s.replace(/[^a-z0-9._-]/gi, "-");
}

/** Keep the last N artifacts per task; older ones are regenerable noise. */
export const ARTIFACT_RETENTION = 20;

function prune(task: string) {
  try {
    const mine = readdirSync(RUNS_DIR)
      .filter((f) => f.startsWith(`${task}.`) && f.endsWith(".jsonl"))
      .sort();
    for (const f of mine.slice(0, Math.max(0, mine.length - ARTIFACT_RETENTION))) {
      rmSync(join(RUNS_DIR, f), { force: true });
    }
  } catch {
    /* pruning is best-effort; never fail a run over housekeeping */
  }
}

export async function persistRun(run: EvalRun, loaded: LoadedSet): Promise<PersistResult> {
  try {
    return await writeRun(run, loaded);
  } catch (e) {
    // Housekeeping must never abort the run loop: an unwritable artifact
    // directory used to throw out of main() and silently skip every remaining
    // task, presenting as an eval failure.
    return { artifact: "(not written)", db: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

async function writeRun(run: EvalRun, loaded: LoadedSet): Promise<PersistResult> {
  mkdirSync(RUNS_DIR, { recursive: true });
  const stamp = run.ran_at.replace(/[:.]/g, "-");
  const artifact = join(RUNS_DIR, `${slug(run.task)}.${slug(run.model_id)}.${stamp}.jsonl`);

  // header line, then one line per case — greppable, diffable, no DB required
  writeFileSync(
    artifact,
    JSON.stringify({
      kind: "eval_run",
      task: run.task,
      model_id: run.model_id,
      path: run.path,
      golden_set_version: run.golden_set_version,
      golden_set_fingerprint: loaded.fingerprint,
      prompt_version: run.prompt_version,
      schema_version: run.schema_version,
      passed: run.passed,
      metrics: run.metrics,
      gate_report: run.gate_report,
      ran_at: run.ran_at,
    }) + "\n",
  );
  // Eval-Suite-Design §2.1: "tenant-private cases never leave the tenant scope."
  // This artifact is uploaded by CI and downloadable by anyone with repo read
  // access, so a tenant-scoped case must not carry its model output or raw
  // response into it. Pass/fail and the field NAMES are kept — enough to answer
  // "which cases flipped" — while the content stays inside the tenant.
  //
  // Every shipped case is synthetic today; this exists so that the first
  // tenant-private case added does not silently publish itself.
  const tenantScoped = new Set(
    loaded.set.cases.filter((c) => c.tenant_id != null).map((c) => c.id),
  );
  let redacted = 0;
  for (const r of run.case_results) {
    let line: Record<string, unknown> = { kind: "case_result", ...r };
    if (tenantScoped.has(r.case_id)) {
      redacted++;
      line = {
        ...line,
        output: null,
        raw: null,
        notes: ["redacted: tenant-scoped case (design §2.1)"],
        field_scores: r.field_scores.map((f) => ({
          field: f.field, strict: f.strict, correct: f.correct,
          expected: "[redacted]", actual: "[redacted]",
        })),
        tenant_scoped: true,
      };
    }
    appendFileSync(artifact, JSON.stringify(line) + "\n");
  }
  if (redacted) {
    appendFileSync(
      artifact,
      JSON.stringify({ kind: "redaction_notice", tenant_scoped_cases: redacted }) + "\n",
    );
  }
  // Prune AFTER writing, or the new artifact is not counted and the directory
  // settles at retention+1.
  prune(run.task);

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return { artifact, db: "skipped_no_credentials" };
  }
  // Opt-in, not opt-out. The nightly workflow is exactly the place someone will
  // add Supabase secrets to get trend data — and at that moment a run salted
  // with the CI dummy would write contributor hashes that match no real
  // contributor into the production tables, corrupting k-anonymity counting.
  if (process.env.EVAL_PERSIST_DB !== "1") {
    return { artifact, db: "skipped_no_credentials", detail: "set EVAL_PERSIST_DB=1 to write to the ledger" };
  }
  if ((process.env.ANON_SALT ?? "").includes("dummy")) {
    return { artifact, db: "failed", detail: "refusing to persist: ANON_SALT is a CI dummy, hashes would be meaningless" };
  }

  try {
    // Imported lazily so the harness stays runnable with no Supabase env at all.
    const { supabaseAdmin } = await import("../../lib/supabase-admin");
    const db = supabaseAdmin();

    const { data: runRow, error: runErr } = await db
      .from("eval_runs")
      .insert({
        task: run.task,
        model_id: run.model_id,
        path: run.path,
        golden_set_version: run.golden_set_version,
        prompt_version: run.prompt_version,
        schema_version: run.schema_version,
        metrics: run.metrics as unknown as Record<string, unknown>,
        passed: run.passed,
      })
      .select("id")
      .single();
    if (runErr) return { artifact, db: "failed", detail: runErr.message };

    // eval_case_results.case_id is a FK to golden_cases(id). File-backed sets
    // have no such ids until the set is synced, so per-case DB rows are written
    // only when the mapping exists — never with invented ids.
    const map = await caseIdMap(db, run.task, run.golden_set_version, loaded.set.cases);
    if (!map.size) {
      // Never leave a run row asserting a result with no evidence behind it.
      await db.from("eval_runs").delete().eq("id", (runRow as { id: number }).id);
      return { artifact, db: "skipped_no_case_ids", detail: "golden set not synced to DB; run row rolled back" };
    }

    const rows = run.case_results
      .filter((r) => map.has(r.case_id))
      .map((r) => ({
        run_id: (runRow as { id: number }).id,
        case_id: map.get(r.case_id)!,
        model_output: r.output as unknown as Record<string, unknown>,
        per_field_scores: { fields: r.field_scores, notes: r.notes } as unknown as Record<string, unknown>,
        passed: r.passed,
      }));
    if (rows.length) {
      const { error } = await db.from("eval_case_results").insert(rows);
      // HANDOFF §2.7: plain insert + explicit 23505 branch, never ON CONFLICT
      // against a partial index. A duplicate here means this run already landed.
      if (error && error.code !== "23505") {
        await db.from("eval_runs").delete().eq("id", (runRow as { id: number }).id);
        return { artifact, db: "failed", detail: `${error.message}; run row rolled back` };
      }
    }
    return { artifact, db: "written" };
  } catch (e) {
    return { artifact, db: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Map harness case ids → golden_cases.id.
 *
 * The shipped `golden_cases` table has no external-id column, so the join is on
 * (golden_set_id, input_text). That is exact for these sets because the loader
 * already refuses near-duplicate inputs. The cases are passed in rather than
 * held in module state: a second run in the same process would otherwise map
 * its results against the previous set's ids.
 */
async function caseIdMap(
  db: { from: (t: string) => any },
  task: string,
  version: number,
  cases: { id: string; input_text: string }[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const { data: set } = await db
    .from("golden_sets")
    .select("id")
    .eq("task", task)
    .eq("version", version)
    .maybeSingle();
  if (!set) return out;
  const { data: rows } = await db
    .from("golden_cases")
    .select("id,input_text")
    .eq("golden_set_id", (set as { id: number }).id);
  if (!rows) return out;
  const dbIdByText = new Map<string, number>();
  for (const r of rows as { id: number; input_text: string }[]) dbIdByText.set(r.input_text, r.id);
  for (const c of cases) {
    const dbId = dbIdByText.get(c.input_text);
    if (dbId !== undefined) out.set(c.id, dbId);
  }
  return out;
}
