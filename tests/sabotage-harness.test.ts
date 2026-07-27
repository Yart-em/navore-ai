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
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      // NODE_TEST_CONTEXT stripped for the same reason ops-sabotage.test.ts
      // documents: a nested node test runner that sees it reports upward
      // instead of exiting non-zero. run.ts does not use node:test today, so
      // this is inert — and leaving it out silently re-arms a false SURVIVED
      // the moment gate() is pointed at anything test-runner-based.
      env: (() => {
        const e: Record<string, string | undefined> = {
          ...process.env,
          ANON_SALT: process.env.ANON_SALT ?? "ci-dummy-salt-not-a-secret",
        };
        delete e.NODE_TEST_CONTEXT;
        return e as NodeJS.ProcessEnv;
      })(),
    });
  } catch (e) {
    const { stdout = "", stderr = "" } = e as { stdout?: string; stderr?: string };
    /*
     * BOTH streams, and the SIGNIFICANT lines rather than a blind head/tail
     * slice: a file that fails to parse writes nothing to stdout, node's TAP
     * tail is the error-object dump rather than the assertion that caused it,
     * and a fixed 300/300 window cut out the middle of the report — which is
     * exactly where `failing cases:` lives. Each sabotage's `expect` names the
     * case it should fail on, so dropping that line made every one of them
     * unverifiable.
     */
    // ANSI-stripped for the same reason ops-sabotage.test.ts documents: a
    // colour env var must not be able to disarm the filter.
    // eslint-disable-next-line no-control-regex
    const plain = (s: string) => s.replace(/\u001B\[[0-9;]*m/g, "");
    const keep = (s: string) =>
      plain(s).split("\n").filter((l) => /failing cases:|^\s*FAIL|^(PASS|FAIL)\s|Error|error/.test(l));
    const say = (s: string) => {
      const sig = keep(s);
      if (sig.length) return sig.join("\n");
      const q = plain(s);
      return q.length > 600 ? `${q.slice(0, 300)}\n…\n${q.slice(-300)}` : q;
    };
    throw new Error(`${task} gate failed:\n${say(stdout)}\n${say(stderr)}`.trim());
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

test("the file is restored byte-for-byte, and the restore path is actually reached", async () => {
  /*
   * The previous version of this test passed `() => { throw }`, which fails the
   * CLEAN run and returns BEFORE anything is written — so it certified a
   * restore guarantee whose code it never executed. Instrumented with a file
   * watcher, `everActuallyBroken` was false.
   *
   * This check reads the file, so it passes clean and throws broken: the only
   * shape that reaches the `finally`.
   */
  const path = fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url));
  const before = readFileSync(path, "utf8");
  let sawTheDefect = false;

  const r = await runSabotage(
    // `expect` matches what this test's own check throws — an expect-less
    // sabotage is UNVERIFIED now, never caught.
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60", label: "restore", expect: "defect observed on disk" },
    () => {
      if (readFileSync(path, "utf8").includes("RELEASE_BUCKET_MINUTES = 60")) {
        sawTheDefect = true;
        throw new Error("defect observed on disk");
      }
    },
  );

  assert.ok(sawTheDefect, "the defect must actually reach disk, or the restore path is untested");
  assert.equal(r.caught, true);
  assert.equal(readFileSync(path, "utf8"), before, "a harness that can leave the repo dirty may not run in CI");
});

test("a replacement identical to the original is refused, not reported as survived", () => {
  // `find === replace` writes an unchanged file and would report a clean
  // caught:false — a FALSE SURVIVED for a defect never introduced, which is the
  // failure the exactly-once check exists to prevent, one step later.
  return assert.rejects(
    () => runSabotage(
      { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 15", label: "noop" },
      () => {},
    ),
    /identical to the original/,
  );
});

test("the replacement is literal — `$&` is not expanded", async () => {
  // String.replace expands $&, $`, $' and $$ in the replacement, so a payload
  // containing them silently wrote something other than what the author asked
  // for. split/join is literal.
  const path = fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url));
  const before = readFileSync(path, "utf8");
  let onDisk = "";
  await runSabotage(
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 15 /* $& */", label: "literal" },
    () => {
      // Must PASS clean and THROW broken, or the clean run returns early and
      // the sabotage is never applied — the same trap the restore test above
      // fell into.
      const now = readFileSync(path, "utf8");
      if (now.includes("/* $& */")) {
        onDisk = now;
        throw new Error("payload observed");
      }
    },
  );
  assert.ok(onDisk.includes("/* $& */"), "the payload must land verbatim");
  assert.ok(!onDisk.includes("RELEASE_BUCKET_MINUTES = 15 /* RELEASE_BUCKET_MINUTES = 15 */"));
  assert.equal(readFileSync(path, "utf8"), before);
});

test("a crash is not a catch — the failure must be the stated one", async () => {
  /*
   * `catch { caught = true }` could not tell "the gate scored the defect" from
   * "the process died". Both reported {"caught": true}, proven by planting a
   * module-load throw in the sabotaged file: the gate scored nothing at all and
   * the harness called it caught. The same blindness runs the other way —
   * because both runners use `npx tsx` with no typecheck, a defect only `tsc`
   * would catch reports SURVIVED.
   *
   * With `expect`, a failure that does not mention the stated reason is
   * `unverified` and NOT a catch.
   */
  const wrongReason = await runSabotage(
    {
      file: "lib/market/embargo.ts",
      find: "RELEASE_BUCKET_MINUTES = 15",
      replace: "RELEASE_BUCKET_MINUTES = 60",
      label: "crash-not-catch",
      expect: "me-adv-31-bucket-does-not-widen",
    },
    () => {
      // Stands in for a crash: it throws, but for a reason unrelated to the
      // defect — which is exactly what a module-load error looks like.
      throw new Error("SIGSEGV-ish: the process died before scoring anything");
    },
    { skipCleanRun: true },
  );
  assert.equal(wrongReason.caught, false, "an unrelated failure must not count as a catch");
  assert.match(wrongReason.unverified ?? "", /not for the stated reason/);

  // …and the matching reason still counts, so the check above is not just
  // "everything is unverified now".
  const rightReason = await runSabotage(
    {
      file: "lib/market/embargo.ts",
      find: "RELEASE_BUCKET_MINUTES = 15",
      replace: "RELEASE_BUCKET_MINUTES = 60",
      label: "verified-catch",
      expect: "me-adv-31-bucket-does-not-widen",
    },
    () => {
      throw new Error("failing cases: me-adv-31-bucket-does-not-widen");
    },
    { skipCleanRun: true },
  );
  assert.equal(rightReason.caught, true);
  assert.equal(rightReason.unverified, undefined);
});

test("two overlapping runs serialise instead of corrupting each other", async () => {
  /*
   * The critical one. Without a lock, run B snapshots a file that already holds
   * run A's defect, "restores" to that snapshot, and BOTH report a clean
   * byte-for-byte restore while the defect stays on disk — green, and the tree
   * is broken.
   *
   * The lock WAITS rather than refusing. Refusing was the first fix and it was
   * wrong: `node --test` runs test files in parallel, and both this file and
   * ops-sabotage.test.ts call assertAllCaught, so a plain `npm test` had one of
   * them lose the lock and go red. What must hold is that the two runs do not
   * INTERLEAVE and that the file survives — not that the second one dies.
   */
  const path = fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url));
  const before = readFileSync(path, "utf8");
  const defects: Sabotage[] = [
    // `expect` matches what this test's own check throws, so the harness can
    // verify the catch rather than reporting it as unverified.
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60", label: "x", expect: "defect observed" },
  ];

  // Each check observes the defect (so the sabotage is genuinely applied and
  // reported caught) and records how many runs were inside the critical
  // section at once.
  let inside = 0;
  let maxInside = 0;
  const check = async () => {
    inside++;
    maxInside = Math.max(maxInside, inside);
    await new Promise((r) => setTimeout(r, 120));
    const dirty = readFileSync(path, "utf8").includes("RELEASE_BUCKET_MINUTES = 60");
    inside--;
    if (dirty) throw new Error("defect observed");
  };

  const [a, b] = await Promise.all([
    assertAllCaught(defects, check).then(() => null, (e: Error) => e),
    assertAllCaught(defects, check).then(() => null, (e: Error) => e),
  ]);

  assert.equal(a, null, `first run should pass: ${a?.message}`);
  assert.equal(b, null, `second run should pass once serialised: ${b?.message}`);
  assert.equal(maxInside, 1, "the two runs must never hold the tree at the same time");
  assert.equal(readFileSync(path, "utf8"), before, "the file must survive both runs byte-for-byte");
});
/* ── the standing proof: money-critical cases genuinely discriminate ── */

test("the laytime golden set catches defects that would misprice a claim", async () => {
  const defects: Sabotage[] = [
    { file: "lib/engine/laytime/engine.ts",
      find: 'basis === "shexfs" && (day.dow === 5 || day.dow === 6',
      replace: 'basis === "shexfs" && (day.dow === 6 || day.dow === 0',
      label: "SHEXFS reads the Sat/Sun weekend — bills the wrong two days every week of a Gulf claim",
      expect: "lt-rnd-09-shexfs-excludes-fri-sat" },
    { file: "lib/engine/laytime/engine.ts", find: "swell", replace: "zzswellzz",
      label: "'heavy swell' stops counting as weather — half an owner's claim deducted on a non-WWD charter",
      expect: "lt-adv-08-swell-is-weather" },
  ];
  await assertAllCaught(defects, () => gate("laytime_tz"));
});

test("the market set catches defects that would break contributor anonymity", async () => {
  const defects: Sabotage[] = [
    { file: "lib/market/contributor.ts", find: '  "sender_email",\n', replace: "",
      label: "sender_email leaves the needle set — the inbox that heard it reaches a tenant-readable row",
      expect: "me-adv-206-needle-sender_email" },
    { file: "lib/market/contributor.ts",
      find: "CONTRIBUTOR_KEYS.has(k.toLowerCase())", replace: "CONTRIBUTOR_KEYS.has(k)",
      label: "the key check stops normalising case — `Tenant_Id` flows into the market plane",
      expect: "me-adv-30-needles-are-case-insensitive" },
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60",
      label: "the release bucket widens — timing reconstructs who heard a fixture first",
      expect: "me-adv-31-bucket-does-not-widen" },
  ];
  await assertAllCaught(defects, () => gate("market_embargo"));
});

test("the signals set catches defects that would invert a broker's advice", async () => {
  const defects: Sabotage[] = [
    { file: "lib/signals/verdict.ts", find: "DIRECTION_THRESHOLD_PCT = 1.5", replace: "DIRECTION_THRESHOLD_PCT = 2.5",
      label: "the direction threshold rises — a market moving 2%/week reads 'no timing edge'",
      expect: "sw-adv-20-direction-just-above" },
    { file: "lib/signals/verdict.ts", find: "Math.log(Math.max(ratio, 0.25))", replace: "Math.log(ratio)",
      label: "the pressure clamp goes — zero cargoes forces 'falling' regardless of every other signal",
      expect: "sw-adv-21-zero-pressure-is-clamped-not-infinite" },
  ];
  await assertAllCaught(defects, () => gate("signals_weighting"));
});

test("the SoF set catches the reconciliation defect that empties the claim lane", async () => {
  const defects: Sabotage[] = [
    { file: "lib/pipeline/sof.ts",
      find: "ea.berth_seq != null && eb.berth_seq != null && ea.berth_seq !== eb.berth_seq",
      replace: "ea.berth_seq !== eb.berth_seq",
      label: "berth clash loses its null guards — one tagged read and one untagged turns every agreed event into a phantom conflict",
      expect: "sr-adv-10-berth-tagged-vs-untagged-still-confirms" },
  ];
  await assertAllCaught(defects, () => gate("sof_reconcile"));
});

test("an unlocked runSabotage process must not delete a live holder's lock", () => {
  /*
   * The critical one, and it was causal.
   *
   * `restoreAll()` unlinked the lock UNCONDITIONALLY, and it is armed on
   * `process.on("exit")` by `runSabotage` — which takes no lock at all and is
   * used directly by six tests in this file. So an unlocked process exiting
   * deleted a live holder's lock; a third run then walked in, and a defect was
   * left PERMANENTLY on disk while the run that owned it reported green.
   * Measured at 4 concurrent runs: exclusion broken 3 of 6 rounds. Pid-guarding
   * that single unlink took it to 0 of 6.
   *
   * A SUBPROCESS is required: the offending unlink lives in the `exit` handler,
   * so an in-process version of this test asserts before the bug can happen and
   * passes either way. (It did. That is why this one spawns.)
   */
  // Its OWN lock path, so concurrently-running sabotage tests do not steal the
  // planted lock (its owner pid is dead by construction, so stealing it is
  // correct behaviour — it just made this test flaky under `npm test`).
  const lock = join(tmpdir(), `sab-lock-probe-${process.pid}`);
  const foreign = `999999 ${new Date().toISOString()}\n`;
  rmSync(lock, { force: true });
  writeFileSync(lock, foreign);
  try {
    // Inside the repo so the relative import resolves, and wrapped in an async
    // IIFE because tsx will not take top-level await here.
    const f = join(REPO, `.sabotage-probe-${process.pid}.ts`);
    writeFileSync(f, [
      'import { runSabotage } from "./tools/eval/sabotage";',
      'import { readFileSync } from "node:fs";',
      'void (async () => {',
      '  const p = "lib/market/embargo.ts";',
      '  await runSabotage(',
      '    { file: p, find: "RELEASE_BUCKET_MINUTES = 15", replace: "RELEASE_BUCKET_MINUTES = 60",',
      '      label: "no-lock", expect: "defect seen on disk" },',
      '    () => { if (readFileSync(p, "utf8").includes("= 60")) throw new Error("defect seen on disk"); },',
      '    { skipCleanRun: true },',
      '  );',
      '})();',
    ].join("\n"));
    try {
      execFileSync("npx", ["tsx", f], {
        cwd: REPO, stdio: "pipe", encoding: "utf8",
        env: { ...process.env, SABOTAGE_LOCK: lock },
      });
    } finally {
      rmSync(f, { force: true });
    }

    assert.equal(
      readFileSync(lock, "utf8"),
      foreign,
      "runSabotage takes no lock, so its exit handler must never release one — deleting another " +
        "run's lock lets a third run in and strands a live defect on disk",
    );
  } finally {
    rmSync(lock, { force: true });
  }
});

test("a lock whose owner is gone is stolen at once, not waited out", async () => {
  /*
   * LOCK_WAIT_MS (10 min) used to be SHORTER than LOCK_STALE_MS (15 min), so
   * the age-based steal could never fire for the crash it was written for: a
   * waiter arriving at lock-age A times out at A+10 min and steals only if
   * A > 5 min. SIGKILL leaves a FRESH lock every time, so the next run wedged
   * for the full ten minutes and then failed.
   *
   * Liveness is what actually recovers, and it is instant. Pid 999999 is not
   * running, so this must return promptly rather than after any timeout.
   */
  const lock = fileURLToPath(new URL("../tools/eval/.sabotage.lock", import.meta.url));
  rmSync(lock, { force: true });
  writeFileSync(lock, `999999 ${new Date().toISOString()}\n`);
  const began = Date.now();
  try {
    await assertAllCaught(
      [{ file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15",
         replace: "RELEASE_BUCKET_MINUTES = 60", label: "steal", expect: "defect observed" }],
      () => {
        const p = fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url));
        if (readFileSync(p, "utf8").includes("= 60")) throw new Error("defect observed");
      },
    );
    assert.ok(Date.now() - began < 30_000, `a dead owner must be recovered from at once, took ${Date.now() - began}ms`);
  } finally {
    rmSync(lock, { force: true });
  }
});

test("a sabotage with no `expect` is UNVERIFIED, never caught", () => {
  /*
   * This used to set `caught = true`, and assertAllCaught filters survivors on
   * `!r.caught` — so an expect-less sabotage passed the suite on a pure
   * module-load crash with nothing but a console.error, contradicting the
   * field's own docstring. Every shipped sabotage has one, so the exposure was
   * always the NEXT sabotage added.
   */
  return runSabotage(
    { file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15",
      replace: "RELEASE_BUCKET_MINUTES = 60", label: "no-expect" },
    () => { throw new Error("anything at all"); },
    { skipCleanRun: true },
  ).then((r) => {
    assert.equal(r.caught, false, "no `expect` proves nothing, so it cannot count as a catch");
    assert.match(r.unverified ?? "", /no `expect`/);
  });
});

test("an unreadable or half-written lock is treated as ALIVE, never stolen", async () => {
  /*
   * The worst bug this harness has had, and it was introduced by the fix for
   * the previous one.
   *
   * `openSync(LOCK, "wx")` publishes a ZERO-BYTE file and writes the pid a
   * moment later. `ownerAlive("")` parsed NaN and returned false ("treat as
   * dead"), so a contender reading in that gap stole a LIVE lock. And the wait
   * loop makes that gap a rendezvous rather than a lucky microsecond: every
   * waiter calls openSync then readFileSync back-to-back the instant a holder
   * releases. Measured on shipped code with no crash and no seeded stale lock,
   * exclusion broke in 6 of 6 rounds at just TWO concurrent runs — the
   * concurrency an ordinary `npm test` produces — and left the shared tree
   * permanently corrupted in 2 of 6 rounds at four.
   *
   * Two fixes, both asserted here: the lock is created atomically WITH its
   * contents (write a temp file, then `linkSync` it into place), and an
   * unparseable owner now fails CLOSED.
   */
  const lock = fileURLToPath(new URL("../tools/eval/.sabotage.lock", import.meta.url));
  rmSync(lock, { force: true });

  // A zero-byte lock — exactly what the old create published — must NOT be
  // stolen. It is young, so the age fallback cannot fire either; the run must
  // wait, which we observe as "still waiting" after a beat.
  writeFileSync(lock, "");
  let finished = false;
  const run = assertAllCaught(
    [{ file: "lib/market/embargo.ts", find: "RELEASE_BUCKET_MINUTES = 15",
       replace: "RELEASE_BUCKET_MINUTES = 60", label: "wait", expect: "defect observed" }],
    () => { throw new Error("defect observed"); },
  ).then(() => { finished = true; }, () => { finished = true; });

  await new Promise((r) => setTimeout(r, 600));
  assert.equal(finished, false, "an empty lock must be treated as a live holder, not stolen");

  // Release it; the waiter then proceeds normally.
  rmSync(lock, { force: true });
  await run;
  assert.equal(readFileSync(fileURLToPath(new URL("../lib/market/embargo.ts", import.meta.url)), "utf8")
    .includes("RELEASE_BUCKET_MINUTES = 15"), true, "and the file is restored");
  rmSync(lock, { force: true });
});
