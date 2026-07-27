/**
 * The sabotage harness — "break it again and watch the gate go red".
 *
 * X11.4 asks that every operator detector ship with a sabotage test, on the
 * rule this session wrote: *a detector that stays green when its target is
 * broken is unverified*. This is that rule as a callable, so the test is two
 * lines rather than a bespoke script, and so the failure modes below cannot be
 * repeated by hand.
 *
 * WHY IT IS A UTILITY AND NOT ADVICE. In one day, running these by hand:
 *
 *   - Two of my sabotages SILENTLY NO-OPPED. One targeted `b[bestSame].region`
 *     after another session had renamed it `bestSameNoClash`; another changed
 *     only the first of three lines that had to move together. Both printed
 *     "CAUGHT"/"SURVIVED" against code that was never modified. A sabotage that
 *     does not apply is worse than no sabotage: it manufactures confidence.
 *   - Three times a fix of mine was "verified" by a test written in the same
 *     breath, which encoded the same misunderstanding as the fix.
 *
 * So this refuses to run unless the edit is unambiguous, and it proves the check
 * passes on clean code BEFORE breaking anything — otherwise a check that is
 * simply broken looks exactly like a check that is working.
 */
import { readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";

// fileURLToPath, never .pathname: this repo lives under a directory with a
// space in it, and a URL pathname keeps the %20.
const REPO = fileURLToPath(new URL("../..", import.meta.url));

export interface Sabotage {
  /** Repo-relative source file, e.g. "lib/engine/laytime/engine.ts". */
  file: string;
  /** Exact substring to replace. MUST occur exactly once. */
  find: string;
  /** What to replace it with — a realistic defect, not vandalism. */
  replace: string;
  /** Human-readable: what real-world failure this would ship. */
  label: string;
}

export interface SabotageResult {
  label: string;
  /** True when the check FAILED while the code was broken — i.e. it works. */
  caught: boolean;
  /** Set when the check also failed on CLEAN code, which invalidates the run. */
  brokenOnCleanCode?: string;
}

/**
 * Apply one defect, run `check`, restore, and report whether `check` noticed.
 *
 * `check` must THROW when it detects the defect (any assertion library works).
 * Restoration happens in a `finally` and is verified byte-for-byte, because a
 * harness that can leave a repo mutated is a harness nobody may run in CI.
 */
export async function runSabotage(
  s: Sabotage,
  check: () => void | Promise<void>,
): Promise<SabotageResult> {
  const path = `${REPO}${s.file}`;
  const original = readFileSync(path, "utf8");

  // 1. The edit must be unambiguous. Zero matches means the sabotage silently
  //    did nothing; several means we cannot say which line was tested.
  const occurrences = original.split(s.find).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `sabotage "${s.label}": \`find\` matched ${occurrences} times in ${s.file}, expected exactly 1. ` +
        `A sabotage that does not apply reports a result for code it never changed — which is how ` +
        `this exact harness produced two false readings before it existed.`,
    );
  }

  // 2. The check must pass on clean code, or the run proves nothing at all.
  try {
    await check();
  } catch (e) {
    return {
      label: s.label,
      caught: false,
      brokenOnCleanCode: e instanceof Error ? e.message : String(e),
    };
  }

  // 3. Break it, run the check, and always put it back.
  let caught = false;
  try {
    writeFileSync(path, original.replace(s.find, s.replace));
    try {
      await check();
    } catch {
      caught = true;
    }
  } finally {
    writeFileSync(path, original);
    const restored = readFileSync(path, "utf8");
    if (restored !== original) {
      throw new Error(`sabotage "${s.label}": FAILED TO RESTORE ${s.file} — repo is dirty, fix by hand`);
    }
  }
  return { label: s.label, caught };
}

/**
 * Assert that a check catches every defect in a list.
 *
 * The message names what would have shipped, not which line moved — a failure
 * here means a real-world outcome is unguarded, and that is the thing worth
 * putting in front of whoever reads the red.
 */
export async function assertAllCaught(
  sabotages: readonly Sabotage[],
  check: () => void | Promise<void>,
): Promise<void> {
  const results: SabotageResult[] = [];
  for (const s of sabotages) results.push(await runSabotage(s, check));

  const invalid = results.filter((r) => r.brokenOnCleanCode);
  if (invalid.length) {
    throw new Error(
      `the check fails on CLEAN code, so nothing below was actually tested:\n` +
        invalid.map((r) => `  ${r.label}: ${r.brokenOnCleanCode}`).join("\n"),
    );
  }
  const survived = results.filter((r) => !r.caught);
  if (survived.length) {
    throw new Error(
      `${survived.length} of ${results.length} defects would ship UNDETECTED:\n` +
        survived.map((r) => `  · ${r.label}`).join("\n") +
        `\n\nA guard that stays green when its target is broken is unverified. Add a case that ` +
        `discriminates — naming the rule in a comment is not pinning it.`,
    );
  }
}
