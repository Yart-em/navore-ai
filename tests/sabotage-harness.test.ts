/**
 * The sabotage harness, and a standing proof that the money-critical golden
 * cases actually discriminate.
 *
 * A golden case that names a rule is not a case that pins it. Two independent
 * bounty agents proved that about `fn-adv-03`, which cited the exact line number
 * it was failing to protect. The only way to know a case bites is to break the
 * thing and watch it go red — so that check lives here rather than in a
 * transcript, and runs whenever the suite does.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import "../tools/eval/test-env";
import { execFileSync } from "node:child_process";
import { assertAllCaught, runSabotage, type Sabotage } from "../tools/eval/sabotage";
import type { Task } from "../tools/eval/types";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/**
 * Score one task in a SUBPROCESS, and throw if the gate fails.
 *
 * It must be a subprocess. The first version of this ran in-process and every
 * sabotage reported UNDETECTED — because the module under test was already
 * imported and cached, so rewriting the file on disk changed nothing that the
 * running check could see. An in-process sabotage test is a no-op that looks
 * like a test, which is precisely the class of false confidence this harness
 * exists to prevent; it only surfaced because the harness fails toward "not
 * caught" rather than toward "fine".
 *
 * A fresh process is also what CI actually runs, so this judges by the same
 * thing production judges by.
 */
function gate(task: Task): void {
  try {
    execFileSync("npx", ["tsx", "tools/eval/run.ts", "--task", task], {
      cwd: REPO,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, ANON_SALT: process.env.ANON_SALT ?? "ci-dummy-salt-not-a-secret" },
    });
  } catch (e) {
    throw new Error(`${task} gate failed: ${(e as { stdout?: string }).stdout?.slice(-300) ?? "no output"}`);
  }
}

/* ── the harness's own failure modes, which it exists to prevent ── */

test("a sabotage that does not apply is an error, not a result", async () => {
  // Both of my hand-run sabotages that silently no-opped reported a verdict for
  // code they never touched: one targeted an identifier another session had
  // renamed, the other changed one of three lines that move together. That
  // manufactures confidence, which is worse than no check at all.
  await assert.rejects(
    () => runSabotage(
      { file: "lib/market/embargo.ts", find: "THIS_STRING_DOES_NOT_EXIST", replace: "x", label: "no-op" },
      () => {},
    ),
    /matched 0 times/,
  );
  // Ambiguity is equally refused: with several matches we cannot say which line
  // was tested.
  await assert.rejects(
    () => runSabotage(
      { file: "lib/market/embargo.ts", find: "const", replace: "const", label: "ambiguous" },
      () => {},
    ),
    /expected exactly 1/,
  );
});

test("a check that is broken on clean code cannot report a catch", async () => {
  // Otherwise a check that simply throws always looks like a check that works.
  const r = await runSabotage(
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60", label: "x" },
    () => { throw new Error("this check is itself broken"); },
  );
  assert.equal(r.caught, false);
  assert.match(r.brokenOnCleanCode ?? "", /itself broken/);
});

test("the file is restored byte-for-byte even when the check throws", async () => {
  const path = fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url));
  const before = readFileSync(path, "utf8");
  await runSabotage(
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60", label: "restore" },
    () => { throw new Error("boom"); },
  );
  assert.equal(readFileSync(path, "utf8"), before, "a harness that can leave the repo dirty may not run in CI");
});

/* ── the standing proof: money-critical cases genuinely discriminate ── */

test("the laytime golden set catches defects that would misprice a claim", async () => {
  const defects: Sabotage[] = [
    { file: "lib/engine/laytime/engine.ts",
      find: 'basis === "shexfs" && (day.dow === 5 || day.dow === 6',
      replace: 'basis === "shexfs" && (day.dow === 6 || day.dow === 0',
      label: "SHEXFS reads the Sat/Sun weekend — bills the wrong two days every week of a Gulf claim" },
    { file: "lib/engine/laytime/engine.ts", find: "swell", replace: "zzswellzz",
      label: "'heavy swell' stops counting as weather — half an owner's claim deducted on a non-WWD charter" },
  ];
  await assertAllCaught(defects, () => gate("laytime_tz"));
});

test("the market set catches defects that would break contributor anonymity", async () => {
  const defects: Sabotage[] = [
    { file: "lib/market/contributor.ts", find: '  "sender_email",\n', replace: "",
      label: "sender_email leaves the needle set — the inbox that heard it reaches a tenant-readable row" },
    { file: "lib/market/contributor.ts",
      find: "CONTRIBUTOR_KEYS.has(k.toLowerCase())", replace: "CONTRIBUTOR_KEYS.has(k)",
      label: "the key check stops normalising case — `Tenant_Id` flows into the market plane" },
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60",
      label: "the release bucket widens — timing reconstructs who heard a fixture first" },
  ];
  await assertAllCaught(defects, () => gate("market_embargo"));
});

test("the signals set catches defects that would invert a broker's advice", async () => {
  const defects: Sabotage[] = [
    { file: "lib/signals/verdict.ts", find: "DIRECTION_THRESHOLD_PCT = 1.5", replace: "DIRECTION_THRESHOLD_PCT = 2.5",
      label: "the direction threshold rises — a market moving 2%/week reads 'no timing edge'" },
    { file: "lib/signals/verdict.ts", find: "Math.log(Math.max(ratio, 0.25))", replace: "Math.log(ratio)",
      label: "the pressure clamp goes — zero cargoes forces 'falling' regardless of every other signal" },
  ];
  await assertAllCaught(defects, () => gate("signals_weighting"));
});

test("the SoF set catches the reconciliation defect that empties the claim lane", async () => {
  const defects: Sabotage[] = [
    { file: "lib/pipeline/sof.ts",
      find: "ea.berth_seq != null && eb.berth_seq != null && ea.berth_seq !== eb.berth_seq",
      replace: "ea.berth_seq !== eb.berth_seq",
      label: "berth clash loses its null guards — one tagged read and one untagged turns every agreed event into a phantom conflict" },
  ];
  await assertAllCaught(defects, () => gate("sof_reconcile"));
});
