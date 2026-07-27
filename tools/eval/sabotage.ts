/**
 * The sabotage harness — "break it again and watch the gate go red".
 *
 * X11.4 asks for a sabotage test per detector, on the rule this session wrote:
 * *a detector that stays green when its target is broken is unverified*. This
 * is that rule as a callable.
 *
 * ⚠ THIS TOOL MUTATES SOURCE FILES IN A TREE FOUR SESSIONS SHARE. Every design
 * decision below exists because a bug bounty proved the naive version leaves
 * live defects behind — including one that disarmed the contributor-anonymity
 * guard — while reporting green. Read before changing anything here.
 */
import { readFileSync, writeFileSync, openSync, closeSync, unlinkSync, writeSync, statSync, rmSync } from "fs";
import { fileURLToPath } from "url";

// fileURLToPath, never .pathname: this repo lives under a directory with a
// space in it, and a URL pathname keeps the %20.
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const LOCK = `${REPO}tools/eval/.sabotage.lock`;

export interface Sabotage {
  /** Repo-relative source file, e.g. "lib/engine/laytime/engine.ts". */
  file: string;
  /** Exact substring to replace. MUST occur exactly once. */
  find: string;
  /** Literal replacement — NOT a regex replacement pattern. */
  replace: string;
  /** Human-readable: what real-world failure this would ship. */
  label: string;
  /**
   * A substring the check's FAILURE must contain to count as caught.
   *
   * Without it, `catch { caught = true }` cannot distinguish "the gate scored
   * the defect" from "the process died". Both were reported as CAUGHT: a
   * module-load `throw` in the sabotaged file, which means the gate never
   * scored anything, and an import-time crash that killed every test before one
   * ran. A harness whose guarantee degrades to "something went wrong" is not
   * measuring what it claims to.
   *
   * Give it the case id the gate should fail on, or a distinctive phrase from
   * the assertion that should fire. Optional so a sabotage can be sketched, but
   * a run without it is reported as UNVERIFIED rather than caught.
   */
  expect?: string;
}

export interface SabotageResult {
  label: string;
  /** True when the check FAILED while the code was broken — i.e. it works. */
  caught: boolean;
  /** Set when the check also failed on CLEAN code, which invalidates the run. */
  brokenOnCleanCode?: string;
  /**
   * Set when the check failed but NOT for the stated reason — a crash, an
   * unrelated assertion, or a sabotage with no `expect` to check against. Not a
   * catch: the guard has not been shown to discriminate.
   */
  unverified?: string;
}

/* ── crash safety ────────────────────────────────────────────────────────────
 *
 * A `finally` does not run on SIGINT. Measured over a real run, a defect was on
 * disk 67% of the wall time, so Ctrl-C at a random moment had a two-in-three
 * chance of planting a plausible-looking bug in someone else's checkout. Every
 * in-flight file is registered here and restored by handlers as well.
 */
const inFlight = new Map<string, string>();
let handlersArmed = false;

function restoreAll(): void {
  for (const [path, original] of inFlight) {
    try {
      writeFileSync(path, original);
    } catch {
      /* best effort — we are already dying */
    }
  }
  inFlight.clear();
  try {
    unlinkSync(LOCK);
  } catch {
    /* not held */
  }
}

function armHandlers(): void {
  if (handlersArmed) return;
  handlersArmed = true;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      restoreAll();
      process.exit(130);
    });
  }
  process.on("uncaughtException", (e) => {
    restoreAll();
    throw e;
  });
  process.on("exit", restoreAll);
}

/**
 * One sabotage run at a time, process-wide and machine-wide.
 *
 * Two overlapping runs corrupt each other silently: run B snapshots a file that
 * already holds run A's defect, "restores" to that snapshot, and both report a
 * clean byte-for-byte restore while the defect stays on disk. Proven by
 * starting the suite twice a second apart — the first run stayed fully green
 * while corrupting the tree.
 */
const LOCK_WAIT_MS = 10 * 60_000;   // a full sabotage sweep runs the eval gate many times
const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 15 * 60_000;

async function acquireLock(): Promise<void> {
  /*
   * WAIT, do not refuse.
   *
   * Refusing on contention was correct about the hazard and wrong about the
   * remedy: `node --test` runs test FILES in parallel, and both
   * sabotage-harness.test.ts and ops-sabotage.test.ts call assertAllCaught, so
   * a plain `npm test` had one of them lose the lock and fail. A guard that
   * turns a normal run red is a guard people delete.
   *
   * Serialising gives the same safety with none of that: the second run blocks
   * until the first has restored, then does its own snapshot of a clean tree.
   */
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(LOCK, "wx");
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return;
    } catch {
      /*
       * A crash between openSync and the `finally` leaves the lock behind, and
       * a stale lock file would then wedge every future run — including CI,
       * where nothing is there to delete it. Steal one that is older than any
       * real sweep, and say so.
       */
      let age = 0;
      try {
        age = Date.now() - statSync(LOCK).mtimeMs;
      } catch {
        continue; // released between the open and the stat — retry immediately
      }
      if (age > LOCK_STALE_MS) {
        console.error(
          `  sabotage: stealing ${LOCK} — ${Math.round(age / 60_000)} min old, ` +
            "older than any real run. A previous run died without restoring; " +
            "check `git status` before trusting the tree.",
        );
        try {
          rmSync(LOCK, { force: true });
        } catch {
          /* another waiter won the steal; loop and take the lock it leaves */
        }
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(
          `timed out after ${Math.round(LOCK_WAIT_MS / 60_000)} min waiting for ${LOCK}. ` +
            "Two overlapping sabotage runs silently corrupt each other — the second " +
            "snapshots the first's defect as 'original' and restores TO it — so this " +
            "refuses rather than interleaving.",
        );
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }
}

/**
 * Apply one defect, run `check`, restore, and report whether `check` noticed.
 *
 * `check` must THROW when it detects the defect.
 */
export async function runSabotage(
  s: Sabotage,
  check: () => void | Promise<void>,
  opts: { skipCleanRun?: boolean } = {},
): Promise<SabotageResult> {
  const path = `${REPO}${s.file}`;
  const original = readFileSync(path, "utf8");

  // 1. The edit must be unambiguous. Zero matches means the sabotage silently
  //    did nothing; several means we cannot say which line was tested.
  const occurrences = original.split(s.find).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `sabotage "${s.label}": \`find\` matched ${occurrences} times in ${s.file}, expected exactly 1. ` +
        `A sabotage that does not apply reports a result for code it never changed.`,
    );
  }

  // LITERAL replacement. `String.replace` expands $&, $\`, $' and $$ in the
  // replacement, so a payload containing them produced something other than
  // what the test author wrote — silently.
  const mutated = original.split(s.find).join(s.replace);
  if (mutated === original) {
    throw new Error(
      `sabotage "${s.label}": the replacement is identical to the original, so nothing was broken. ` +
        `This would report a FALSE SURVIVED for a defect that was never introduced.`,
    );
  }

  // 2. The check must pass on clean code, or the run proves nothing at all.
  if (!opts.skipCleanRun) {
    try {
      await check();
    } catch (e) {
      return {
        label: s.label,
        caught: false,
        brokenOnCleanCode: e instanceof Error ? e.message : String(e),
      };
    }
  }

  armHandlers();
  let caught = false;
  let unverified: string | undefined;
  try {
    inFlight.set(path, original);
    writeFileSync(path, mutated);
    try {
      await check();
    } catch (e) {
      /*
       * A throw is necessary but not sufficient. `catch { caught = true }`
       * counted a crash as a catch — proven by planting a module-load `throw`
       * in the sabotaged file, which made the gate score nothing at all and
       * still reported {"caught": true}.
       */
      const msg = e instanceof Error ? e.message : String(e);
      if (!s.expect) {
        caught = true;
        unverified = "no `expect` on this sabotage — a crash is indistinguishable from a catch";
      } else if (msg.includes(s.expect)) {
        caught = true;
      } else {
        unverified =
          `the check failed, but not for the stated reason: expected the failure to mention ` +
          `${JSON.stringify(s.expect)}. This is what a crash looks like — the guard has not been ` +
          `shown to discriminate. Got: ${msg.slice(0, 400)}`;
      }
    }
  } finally {
    /*
     * Re-read before restoring. If the file on disk is not what WE wrote, a
     * concurrent session saved over it — and blindly writing our snapshot back
     * would silently revert their work while reporting success. Their edit wins;
     * we report loudly instead of clobbering.
     */
    const onDisk = readFileSync(path, "utf8");
    inFlight.delete(path);
    if (onDisk !== mutated && onDisk !== original) {
      throw new Error(
        `sabotage "${s.label}": ${s.file} changed underneath this run — another session saved it ` +
          `while the defect was applied. NOT restoring, because our snapshot is stale and would ` +
          `discard their work. Reconcile by hand: the defect we applied was\n  ${s.find}\n→\n  ${s.replace}`,
      );
    }
    writeFileSync(path, original);
    if (readFileSync(path, "utf8") !== original) {
      throw new Error(`sabotage "${s.label}": FAILED TO RESTORE ${s.file} — repo is dirty, fix by hand`);
    }
  }
  return { label: s.label, caught, ...(unverified ? { unverified } : {}) };
}

/**
 * Assert that a check catches every defect in a list.
 *
 * The clean run happens ONCE here rather than per sabotage: it halves the
 * subprocess count and, more importantly, halves the time a defect is on disk.
 */
export async function assertAllCaught(
  sabotages: readonly Sabotage[],
  check: () => void | Promise<void>,
): Promise<void> {
  await acquireLock();
  try {
    try {
      await check();
    } catch (e) {
      throw new Error(
        `the check fails on CLEAN code, so nothing below was actually tested: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
    }

    const results: SabotageResult[] = [];
    for (const s of sabotages) results.push(await runSabotage(s, check, { skipCleanRun: true }));

    const survived = results.filter((r) => !r.caught);
    if (survived.length) {
      throw new Error(
        `${survived.length} of ${results.length} defects would ship UNDETECTED:\n` +
          survived.map((r) => `  · ${r.label}${r.unverified ? `\n      ${r.unverified}` : ""}`).join("\n") +
          `\n\nA guard that stays green when its target is broken is unverified. Add a case that ` +
          `discriminates — naming the rule in a comment is not pinning it.`,
      );
    }

    /*
     * A sabotage that was "caught" without a verified reason is not evidence.
     * It is reported loudly rather than thrown on, because the common cause is
     * a missing `expect` on a new sabotage rather than a broken guard — but it
     * must never read as a clean result.
     */
    const vague = results.filter((r) => r.caught && r.unverified);
    if (vague.length) {
      console.error(
        `  ${vague.length} of ${results.length} sabotage(s) reported CAUGHT without a verified ` +
          `reason — a crash and a catch are indistinguishable here:\n` +
          vague.map((r) => `  · ${r.label}: ${r.unverified}`).join("\n"),
      );
    }
  } finally {
    try {
      unlinkSync(LOCK);
    } catch {
      /* already released by a handler */
    }
  }
}
