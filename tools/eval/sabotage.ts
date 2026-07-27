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
import { readFileSync, writeFileSync, openSync, closeSync, unlinkSync, writeSync, statSync, rmSync, renameSync, linkSync } from "fs";
import { fileURLToPath } from "url";
import { realpathSync, accessSync, constants as fsConstants } from "fs";
import { tmpdir } from "os";
import { dirname, resolve } from "path";

// fileURLToPath, never .pathname: this repo lives under a directory with a
// space in it, and a URL pathname keeps the %20.
const REPO = fileURLToPath(new URL("../..", import.meta.url));
/*
 * Overridable so a test can use its OWN lock path — but ONLY under the OS temp
 * directory.
 *
 * Unrestricted, this was a way to defeat machine-wide exclusion over a tree
 * four sessions share: one process with the var and one without sit in the
 * critical section simultaneously, each rewriting files under lib/, which is
 * exactly the "run B snapshots run A's defect and restores TO it" corruption
 * this lock exists to prevent. "Nothing sets it outside tests" was a statement
 * about today's callers, not an enforced property — the var reaches here from
 * any parent env, .env, or CI job config.
 *
 * Confining it to tmpdir means a stray or inherited value pointing anywhere
 * real is IGNORED rather than obeyed, and the real lock still applies. The
 * residual — two runs that both deliberately override to the same tmp path —
 * is the test, and it does not mutate the tree.
 */
function resolveLockPath(): string {
  const fallback = `${REPO}tools/eval/.sabotage.lock`;
  const override = process.env.SABOTAGE_LOCK;
  if (!override) return fallback;
  /*
   * realpath BOTH sides. On macOS `tmpdir()` is /var/folders/... while its real
   * path is /private/var/folders/..., so comparing a resolved override against
   * a realpath'd tmpdir rejected every legitimate temp path — which would have
   * made the one test that uses this override pass VACUOUSLY, falling back to
   * the repo lock while asserting about a file nothing touches.
   *
   * The directory is realpath'd rather than the file, because the lock itself
   * does not exist yet.
   */
  const tmp = realpathSync(tmpdir());
  const abs = resolve(override);
  let realDir: string;
  try {
    realDir = realpathSync(dirname(abs));
  } catch {
    throw new Error(`SABOTAGE_LOCK=${override}: ${dirname(abs)} does not exist, so the lock could never be taken.`);
  }
  if (realDir !== tmp && !realDir.startsWith(`${tmp}/`)) {
    console.error(
      `  sabotage: ignoring SABOTAGE_LOCK=${override} — only paths under ${tmp} are honoured. ` +
        "Pointing the lock elsewhere would let two runs mutate this shared tree at once.",
    );
    return fallback;
  }
  /*
   * Validate the directory NOW. A non-existent or unwritable parent made
   * `writeFileSync(tmp)` throw, the outer catch read LOCK, got ENOENT, and
   * `continue`d past both the timeout check and the sleep — an unbounded
   * 100%-CPU spin with no output. Measured at 85% of a core, still running
   * after a minute.
   */
  try {
    accessSync(realDir, fsConstants.W_OK);
  } catch {
    throw new Error(`SABOTAGE_LOCK=${override}: ${realDir} is not writable, so the lock could never be taken.`);
  }
  return abs;
}
const LOCK = resolveLockPath();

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
 * A `finally` does not run on SIGINT. Every in-flight file is registered here
 * and restored by handlers as well.
 *
 * BE ACCURATE ABOUT WHAT THIS BUYS. An earlier version of this comment cited
 * "67% of wall time" as the pre-fix exposure, implying handlers had reduced it.
 * They did not: the window is unchanged, because the defect is on disk for
 * exactly as long either way. Re-measured after the handlers landed: 63–66% of
 * wall time as a bare script, 57% under `node --test`. What changed is only
 * that SIGINT/SIGTERM/SIGHUP now clean up instead of leaving it there.
 *
 * SIGKILL, an OOM kill and a CI hard-timeout run NO handler — the tree is left
 * dirty every time (measured 5/5), and the lock outlives the process. That is
 * what the liveness check in acquireLock exists to recover from, and why the
 * steal message tells you to look at `git status` before trusting the tree.
 */
const inFlight = new Map<string, string>();
let handlersArmed = false;
/** Whether THIS process currently owns tools/eval/.sabotage.lock. */
let lockHeld = false;

function restoreAll(): void {
  for (const [path, original] of inFlight) {
    try {
      writeFileSync(path, original);
    } catch {
      /* best effort — we are already dying */
    }
  }
  inFlight.clear();
  releaseLock();
}

/**
 * Release the lock ONLY if this process holds it.
 *
 * `restoreAll` used to `unlinkSync(LOCK)` unconditionally, and it is armed on
 * `process.on("exit")` by `runSabotage` — which takes NO lock and is exported
 * and used directly by six tests. So an unlocked process exiting deleted a live
 * holder's lock, a third run walked straight in, and a defect was left
 * PERMANENTLY on disk while the run that owned it reported green. Reproduced at
 * 3 of 6 rounds with 4 concurrent runs; pid-guarding this one unlink took it to
 * 0 of 6.
 */
function releaseLock(): void {
  if (!lockHeld) return;
  try {
    // Re-read before unlinking: if another process stole this lock (we were
    // judged stale), the file on disk is THEIRS and deleting it would strand
    // them exactly as described above.
    if (readFileSync(LOCK, "utf8").startsWith(`${process.pid} `)) unlinkSync(LOCK);
    lockHeld = false;
  } catch {
    /*
     * Ownership is dropped only on success. Clearing it first meant a failed
     * unlink left our own pid in the file while we believed we held nothing —
     * and since our pid is alive, the NEXT assertAllCaught in the same process
     * (ops-sabotage.test.ts makes five sequential calls) would wait out the
     * full timeout and throw. Staying "held" lets the next release retry.
     */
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
const LOCK_WAIT_MS = 10 * 60_000;   // a full sweep is well under a minute; this is pure slack
const LOCK_POLL_MS = 100;
/**
 * How old a lock must be before we consider stealing it on age alone.
 *
 * This is the LAST resort. It used to be 15 minutes while `LOCK_WAIT_MS` was
 * 10, which made the steal unreachable for the crash it exists to handle: a
 * waiter that starts at lock-age A times out at A+10 min, so it could only ever
 * steal if the lock was already over 5 minutes old when it arrived. A SIGKILLed
 * run leaves a fresh lock, so the NEXT run wedged for the full ten minutes and
 * then failed — measured end to end.
 *
 * The liveness check below is what actually recovers from a crash, instantly.
 * This threshold now only covers the case where the pid has been recycled onto
 * an unrelated live process. Every real sweep finishes in seconds, so three
 * minutes is still enormous slack.
 */
const LOCK_STALE_MS = 3 * 60_000;

/** Is the process that wrote this lock still alive? Signal 0 tests exactly that. */
function ownerAlive(contents: string): boolean {
  const pid = Number.parseInt(contents.split(" ")[0] ?? "", 10);
  /*
   * FAIL CLOSED on an unparseable lock. This used to `return false` ("treat as
   * dead"), which combined catastrophically with the non-atomic create below:
   * a contender reading a zero-byte lock got "", parsed NaN, declared the
   * holder dead and stole a LIVE lock. Exclusion broke in 6 of 6 rounds at just
   * two concurrent runs — the concurrency an ordinary `npm test` produces.
   *
   * An unreadable owner is now assumed ALIVE; genuine staleness is handled by
   * the age fallback, which cannot fire in that window because the file is
   * seconds old.
   */
  if (!Number.isInteger(pid) || pid <= 0) return true;
  /*
   * OUR OWN pid counts as ALIVE. An earlier version returned false here,
   * reasoning that a same-pid lock must be our own leftover — which broke
   * in-process serialisation outright: `node --test` runs two assertAllCaught
   * calls in one process, so the second read the first's live lock, judged it
   * dead, stole it, and both ran concurrently. That is the exact corruption the
   * lock exists to prevent, introduced by the recovery path.
   *
   * A genuinely stale same-pid lock is still recovered, by LOCK_STALE_MS.
   */
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but belongs to another user — alive, hands off.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Steal a lock we believe is abandoned, WITHOUT the delete-then-create race.
 *
 * `rmSync` followed by `openSync(wx)` is not atomic: a second stealer's `rmSync`
 * deletes the first stealer's freshly created lock, and both proceed. Eight
 * barrier-synced racers against one abandoned lock broke exclusion in 6 of 6
 * rounds, with up to three running at once.
 *
 * `renameSync` IS atomic, and only one process can rename a given path. Whoever
 * lands the rename owns the steal; everyone else's rename fails or moves a file
 * that is no longer the one they judged, and they simply go back to waiting.
 */
function trySteal(expected: string): boolean {
  const claim = `${LOCK}.steal.${process.pid}`;
  try {
    renameSync(LOCK, claim);
  } catch {
    return false; // somebody else got there first
  }
  try {
    // Confirm we moved the file we actually judged, not a fresh one written
    // between our read and our rename.
    const got = readFileSync(claim, "utf8");
    if (got !== expected) {
      /*
       * PUT IT BACK. This used to `rmSync` unconditionally and then return
       * false — destroying what may have been a fresh, LIVE lock written
       * between our read and our rename. The loser then looped, found no lock
       * (it had just deleted the winner's), and took it. That is what turned a
       * two-process race into all eight running at once.
       */
      try {
        linkSync(claim, LOCK);
      } catch {
        /* somebody already re-created it — theirs wins, which is correct */
      }
      rmSync(claim, { force: true });
      return false;
    }
    rmSync(claim, { force: true });
    return true;
  } catch {
    try {
      rmSync(claim, { force: true });
    } catch {
      /* nothing further to do */
    }
    return false;
  }
}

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
      /*
       * ATOMIC, content included. `openSync(LOCK, "wx")` publishes a ZERO-BYTE
       * file and writes the pid a moment later, so every waiter that read in
       * that gap saw "" — and the loop makes contention a rendezvous for
       * exactly that gap, because waiters call openSync and readFileSync
       * back-to-back the instant a holder releases.
       *
       * Writing a temp file first and `linkSync`-ing it into place fixes it:
       * link fails if the target exists (so it is still the mutual-exclusion
       * primitive), and the content is complete before the name is visible.
       */
      const tmp = `${LOCK}.tmp.${process.pid}`;
      writeFileSync(tmp, `${process.pid} ${new Date().toISOString()}\n`);
      try {
        linkSync(tmp, LOCK);
      } finally {
        try {
          unlinkSync(tmp);
        } catch {
          /* best effort */
        }
      }
      lockHeld = true;
      return;
    } catch {
      let contents = "";
      let age = 0;
      try {
        contents = readFileSync(LOCK, "utf8");
        age = Date.now() - statSync(LOCK).mtimeMs;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          /*
           * Normally "released between the open and the read" — retry at once.
           * But if OUR create is what keeps failing (an unwritable directory),
           * this branch is reached every iteration and used to `continue` past
           * both the timeout check and the sleep: an unbounded 100%-CPU spin
           * with no output. The timeout still applies here.
           */
          if (Date.now() - started > LOCK_WAIT_MS) {
            throw new Error(
              `timed out after ${Math.round(LOCK_WAIT_MS / 60_000)} min trying to create ${LOCK}. ` +
                "The lock keeps vanishing between create and read, which usually means its " +
                "directory is not writable.",
            );
          }
          continue;
        }
        /*
         * EACCES / EPERM / EIO / EISDIR are PERMANENT. `continue` skipped both
         * the timeout check and the sleep, so an unreadable lock — e.g. one
         * left by another user, the EPERM case ownerAlive reasons about — was
         * an infinite 100%-CPU spin with no output and no way to time out.
         */
        if (Date.now() - started > LOCK_WAIT_MS) {
          throw new Error(
            `cannot read ${LOCK} (${(e as Error).message}). It is not going to become readable; ` +
              "remove it by hand once you are sure no sabotage run is in flight.",
          );
        }
        await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        continue;
      }

      /*
       * A dead owner is the common case: SIGKILL, an OOM kill, or a CI timeout
       * runs no handler, so the lock outlives the process every time. Recover
       * from it at once rather than making the next run wait out the timeout.
       */
      /*
       * Only a DEAD owner is stolen from. The condition was `dead || age >
       * LOCK_STALE_MS`, so past the age threshold a LIVE, healthy holder was
       * evicted with no liveness check at all — and `age` is just how long the
       * holder has been running, since nothing refreshes the mtime. Liveness
       * already recovers from crashes instantly, so the age fallback exists
       * only for a recycled pid; it must AND with deadness, never OR.
       */
      const dead = !ownerAlive(contents);
      if (dead) {
        if (trySteal(contents)) {
          console.error(
            `  sabotage: stole ${LOCK} — owner pid is gone (lock ${Math.round(age / 1000)}s old). ` +
              "A previous run died without restoring, so a DEFECT MAY BE LIVE in the working " +
              "tree right now: check `git status` and `git diff` on lib/ before trusting it.",
          );
        }
        continue; // re-race for the lock, whether we won the steal or not
      }

      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(
          `timed out after ${Math.round(LOCK_WAIT_MS / 60_000)} min waiting for ${LOCK} ` +
            `(held by pid ${contents.trim()}). Two overlapping sabotage runs silently corrupt ` +
            "each other — the second snapshots the first's defect as 'original' and restores TO " +
            "it — so this refuses rather than interleaving.",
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
      /*
       * An `expect` is free text, and a vacuous one silently disarms the check
       * it exists to be. `"ops-detect suite failed"` and `"gate failed"` are the
       * harness's OWN prefixes, so they appear on every failure including a
       * module-load crash — using one as `expect` makes any death report CAUGHT.
       * Refuse the known-vacuous shapes rather than trusting the author.
       */
      /*
       * SUBSTRING, not equality. `VACUOUS.some(v => s.expect === v)` compared by
       * equality, so anything but the five literals slipped through — including
       * `"ops-detect suite failed"`, the harness's OWN prefix, and `" failed"`.
       * Each of those made a module-load crash (zero tests run) report CAUGHT.
       */
      const VACUOUS = /suite failed|gate failed|^\s*(error|failed|ok)\s*:?\s*$/i;
      if (s.expect && (VACUOUS.test(s.expect) || s.expect.trim().length < 6)) {
        throw new Error(
          `sabotage "${s.label}": expect ${JSON.stringify(s.expect)} appears in the harness's own ` +
            "failure text (or is too short to be specific), so it would match a crash as readily " +
            "as a catch. Name the case id or " +
            "the specific assertion the defect should trip.",
        );
      }
      if (!s.expect) {
        /*
         * FAIL OPEN was wrong here. This used to set `caught = true`, and
         * `assertAllCaught` filters survivors on `!r.caught` — so a sabotage
         * with no `expect` passed the suite on a pure module-load crash, with
         * nothing but a console.error. That directly contradicted this field's
         * own docstring ("a run without it is reported as UNVERIFIED rather
         * than caught"). Every shipped sabotage carries one, so the exposure
         * was always the NEXT one added — which is exactly when nobody is
         * looking.
         */
        caught = false;
        unverified = "no `expect` on this sabotage — a crash is indistinguishable from a catch, so this proves nothing";
      } else if (msg.includes(s.expect)) {
        caught = true;
      } else {
        unverified =
          `the check failed, but not for the stated reason: expected the failure to mention ` +
          `${JSON.stringify(s.expect)}. This is what a crash looks like — the guard has not been ` +
          `shown to discriminate. Got: ${msg.slice(0, 2000)}`;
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
    if (onDisk !== mutated && onDisk !== original) {
      /*
       * Deregister BEFORE throwing, deliberately. Their content is what is on
       * disk; leaving this path registered would let the exit handler write our
       * stale snapshot over it, which is the clobber this branch exists to
       * prevent — the handler would undo the very decision made here.
       *
       * The message has to say the tree may be UNSAFE, not merely inconsistent:
       * whoever reads it needs to check whether our defect survived inside
       * their save before they trust the file.
       */
      inFlight.delete(path);
      throw new Error(
        `sabotage "${s.label}": ${s.file} changed underneath this run — another session saved it ` +
          `while the defect was applied. NOT restoring, because our snapshot is stale and would ` +
          `discard their work.\n\n` +
          `CHECK THE FILE BEFORE TRUSTING IT: if their save captured our mutation, the defect is ` +
          `now LIVE and committed-looking. We applied\n  ${s.find}\n→\n  ${s.replace}\n` +
          `Search ${s.file} for the replacement text and revert it by hand if present.`,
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
    releaseLock();
  }
}
