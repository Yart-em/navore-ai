/**
 * X11.4's sabotage tests: one realistic defect per detector, verified to be
 * CAUGHT by `tests/ops-detect.test.ts`.
 *
 * The rule X11.4 cites — *a detector that stays green when its target is broken
 * is unverified* — is exactly backwards from how a detector normally fails. A
 * broken alarm does not throw; it goes quiet, and quiet is indistinguishable
 * from healthy. That is the whole reason operator tooling needs this and, say,
 * a formatter does not.
 *
 * Each defect below is the shape a careless refactor produces — a comparison
 * flipped, a guard dropped, a null coalesced the convenient way — and each is
 * labelled with the OUTAGE IT WOULD HIDE, because that is what a red here
 * means. The detectors are `ui`'s; these tests are the harness's, per the split
 * in HANDOFF.
 */
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertAllCaught, type Sabotage } from "../tools/eval/sabotage";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** More failures than this means the suite died rather than caught something.
 *  The widest shipped sabotage trips 5 tests; the whole file has ~43. */
const COLLAPSE_FAILURES = 15;

/**
 * The detectors' own suite, in a subprocess.
 *
 * A subprocess because an in-process check cannot see a file rewrite — the
 * module is already imported and cached.
 *
 * And with `NODE_TEST_CONTEXT` stripped, because THIS file is itself run by
 * node's test runner, and the runner exports that variable to its children. A
 * nested runner that sees it reports upward instead of exiting non-zero, so
 * every sabotage came back "survived" while the same command run by hand
 * failed 8 tests. That is a false SURVIVED — the harness's benign direction,
 * but it would have had me tell `ui` their detectors were unguarded when they
 * are not.
 */
function opsSuite(): void {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    execFileSync("npx", ["tsx", "--test", "tests/ops-detect.test.ts"], {
      cwd: REPO, encoding: "utf8", stdio: "pipe", env,
    });
  } catch (e) {
    /*
     * The FAILING TEST NAMES, not a blind 200-char tail. Each sabotage declares
     * an `expect` naming the assertion it should trip, and node's TAP tail is
     * the error-object dump rather than the test that failed — so a tail slice
     * left every one of them unverifiable, and a crash was indistinguishable
     * from a catch.
     */
    const { stdout = "", stderr = "" } = e as { stdout?: string; stderr?: string };
    /*
     * Strip ANSI first. The anchored `/^\s*(not ok \d+|✖)/` matched nothing
     * whenever FORCE_COLOR was set — even to the EMPTY STRING — because node's
     * spec reporter then emits `\x1b[31m✖ …`. Measured: 5 matched lines unset,
     * 0 with it set, and the two shipped spike sabotages went from caught to
     * "2 of 2 defects would ship UNDETECTED". A colour env var silently
     * disarming the harness is exactly the kind of green nobody questions.
     */
    // eslint-disable-next-line no-control-regex
    const plain = (s: string) => s.replace(/\u001B\[[0-9;]*m/g, "");
    const out = plain(stdout);
    const names = out.split("\n").filter((l) => /^\s*(not ok \d+|✖)/.test(l));

    /*
     * If the SUITE COLLAPSED, do not report test names at all.
     *
     * Every ops `expect` is a test NAME, and this function lists every failing
     * test — so a defect that merely makes the named test THROW trips it
     * without any detector having discriminated anything. Proven: one
     * `throw new Error("boom")` at the top of `incidentKeyOf` matched 7 of 7
     * distinct shipped expects. The round-6b `expect` mechanism moved that
     * false CAUGHT from module-load time to call time; it did not remove it.
     *
     * A real sabotage breaks one rule: a handful of tests fail and the rest
     * still pass. A crash takes everything. Withholding the names in the
     * collapse case means no `expect` can match, so it is reported UNVERIFIED —
     * which is the honest answer.
     */
    const passed = Number(/^[ℹ#]\s*pass (\d+)/m.exec(out)?.[1] ?? "0");
    const failed = Number(/^[ℹ#]\s*fail (\d+)/m.exec(out)?.[1] ?? String(names.length));
    if (passed === 0 || failed > COLLAPSE_FAILURES) {
      throw new Error(
        `ops-detect SUITE COLLAPSED (pass=${passed} fail=${failed}) — this is a crash, not a ` +
          "detection, so the failing test names are withheld deliberately: a sabotage's `expect` " +
          "must not be satisfied by everything dying at once.",
      );
    }

    const detail = names.length ? names.join("\n") : `${out.slice(-300)}\n${plain(stderr).slice(-300)}`;
    throw new Error(`ops-detect suite failed:\n${detail}`);
  }
}

test("worker_silent survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/thresholds.ts",
      find: "export const WORKER_SILENT_INTERVAL_MULTIPLE = 2",
      replace: "export const WORKER_SILENT_INTERVAL_MULTIPLE = 240",
      label: "the silence threshold widens to 240 intervals — an hourly worker must be dead ten days before anyone is told",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "SABOTAGE worker_silent: kill the cron" },
    // Disambiguated with the comment above it: the same expression appears in
    // the never-ran branch too, and the harness refused the ambiguous form
    // rather than silently testing whichever `.replace` reached first.
    { file: "lib/ops/detect.ts",
      find: "// Strictly greater: exactly 2× is still inside the grace the multiple is.\n    if (elapsed <= WORKER_SILENT_INTERVAL_MULTIPLE * intervalMs) continue;",
      replace: "// Strictly greater: exactly 2× is still inside the grace the multiple is.\n    if (elapsed >= WORKER_SILENT_INTERVAL_MULTIPLE * intervalMs) continue;",
      label: "the silence comparison inverts — the detector fires on healthy workers and goes quiet on dead ones",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "SABOTAGE worker_silent: kill the cron" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("worker_dry survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/detect.ts",
      find: "if ((w.runs[i].rows_processed ?? 0) !== 0) break;",
      replace: "if ((w.runs[i].rows_processed ?? 1) !== 0) break;",
      label: "a null rows_processed counts as work — every under-instrumented worker gets a permanent exemption from the dry check",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "worker_dry: an unreported rows_processed counts as zero" },
    { file: "lib/ops/thresholds.ts",
      find: "export const WORKER_DRY_CONSECUTIVE_RUNS = 2",
      replace: "export const WORKER_DRY_CONSECUTIVE_RUNS = 500",
      label: "the dry streak needs 500 consecutive empty runs — a worker spinning on a poisoned queue is never reported",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "SABOTAGE worker_dry: break the claim query" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("the spike detectors survive none of their realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/thresholds.ts",
      find: "export const EXTRACTION_SPIKE_MIN_RATIO = 2.0",
      replace: "export const EXTRACTION_SPIKE_MIN_RATIO = 50",
      label: "extraction failures must rise 50x before anyone hears — a model quietly degrading is exactly a small multiple",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "extraction_failure_spike boundary" },
    { file: "lib/ops/thresholds.ts",
      find: "export const QUARANTINE_SPIKE_MIN_RATIO = 1.5",
      replace: "export const QUARANTINE_SPIKE_MIN_RATIO = 50",
      label: "a quarantine spike needs 50x — a live prompt-injection campaign reads as normal traffic",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "quarantine_spike boundary" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("ingest_silence and release_lag survive none of their realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/detect.ts",
      find: "return INGEST_SILENCE_HOURS_BY_CHANNEL[channel] ?? INGEST_SILENCE_DEFAULT_HOURS;",
      replace: "return INGEST_SILENCE_HOURS_BY_CHANNEL[channel] ?? 100000;",
      label: "an unknown channel gets an effectively infinite silence budget — the newest integration is the one that fails unwatched",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "ingest_silence: the window is per-channel" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("incident folding survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/detect.ts",
      find: "export function incidentKeyOf(detector: OpsDetector, subject: string): string {",
      replace: "export function incidentKeyOf(detector: OpsDetector, subject: string): string { if (Math.random() >= 0) return `${detector}:${subject}:${Date.now()}`;",
      label: "the incident key stops being stable across cycles — a worker dead over a weekend becomes 2,880 rows instead of one, and the tab is unreadable exactly when it matters",
      // measured, not guessed: this is the test that actually fires. A crash
      // prints no named failure at all, which is the discrimination.
      expect: "incidentKey is stable across cycles" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("auth_anomaly survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/thresholds.ts",
      find: "export const AUTH_ANOMALY_NO_BASELINE_PER_HOUR = 2;",
      replace: "export const AUTH_ANOMALY_NO_BASELINE_PER_HOUR = 200;",
      label: "the no-baseline floor rises to 200/h — a first hammering at 2.5/h with a zero baseline never fires, and the token concern goes back to invisible",
      expect: "SABOTAGE auth_anomaly: hammer a secret-gated route" },
    { file: "lib/ops/detect.ts",
      find: "if (inWindow.length < AUTH_ANOMALY_MIN_HITS) continue;",
      replace: "if (inWindow.length < 500) continue;",
      label: "the minimum-hits floor rises to 500 — probing below that rate never reaches an operator",
      expect: "SABOTAGE auth_anomaly: hammer a secret-gated route" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("outreach_anomaly survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/detect.ts",
      find: "export function detectOutreachAnomaly(windows: RateWindow[], now: Date): OpsEvent[] {\n  const out: OpsEvent[] = [];\n  for (const w of windows) {\n    const v = spikeVerdict(w, OUTREACH_ANOMALY_PARAMS);\n    if (!v.fire) continue;",
      replace: "export function detectOutreachAnomaly(windows: RateWindow[], now: Date): OpsEvent[] {\n  const out: OpsEvent[] = [];\n  for (const w of windows) {\n    const v = spikeVerdict(w, OUTREACH_ANOMALY_PARAMS);\n    if (v.fire) continue;",
      label: "the fire check inverts — a desk pushing against the guardrails goes quiet and every quiet desk alarms",
      expect: "SABOTAGE outreach_anomaly: a desk's block rate spikes" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("canary_red survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/detect.ts",
      find: "if (latest.passed === false && previous.passed === true) {",
      replace: "if (latest.passed === false && previous.passed === false) {",
      label: "the regression requires TWO failures — the first red after green, the exact divergence D1 exists to catch, never fires",
      expect: "SABOTAGE canary_red: a canary task regresses" },
    { file: "lib/ops/thresholds.ts",
      find: "export const CANARY_RED_SEV3_TASKS = 2;",
      replace: "export const CANARY_RED_SEV3_TASKS = 99;",
      label: "the platform-event threshold rises to 99 — several tasks regressing together reads as one task's flake and nobody pages",
      expect: "SABOTAGE canary_red: a canary task regresses" },
  ];
  await assertAllCaught(defects, opsSuite);
});

test("flow_stall survives none of its realistic defects", async () => {
  const defects: Sabotage[] = [
    { file: "lib/ops/thresholds.ts",
      find: "export const FLOW_STALL_DAYS = 5;",
      replace: "export const FLOW_STALL_DAYS = 365;",
      label: "the stall window widens to a year — churn-risk stalls are only ever reported after the desk is already lost",
      expect: "SABOTAGE flow_stall: no progress in N days" },
    { file: "lib/ops/detect.ts",
      find: "    if (r.stagesReached >= r.totalStages) continue; // complete — the point of the funnel\n    const since = ts(r.lastProgressAt) ?? ts(r.tenantCreatedAt);",
      replace: "    if (r.stagesReached >= r.totalStages) continue; // complete — the point of the funnel\n    const since = ts(r.lastProgressAt) ?? ts(r.lastProgressAt);",
      label: "the signup fallback drops — a signed-up-and-vanished tenant has no progress timestamp, and the stall that costs the pilot is never measured",
      expect: "SABOTAGE flow_stall: no progress in N days" },
  ];
  await assertAllCaught(defects, opsSuite);
});
