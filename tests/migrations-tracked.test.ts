/**
 * The untracked-migration class (found 2026-08-16): 0079 lived on disk for
 * weeks but was never committed, so every LOCAL run parsed a schema CI could
 * not see — fake-supabase learned companies.classification locally and
 * rejected it in CI, and eight tests failed on every push while passing on
 * every desk. The fake's schema IS supabase/migrations/; a file the repo
 * does not carry is a schema fork between desks and CI.
 *
 * This pin fails on the DESK, where the drift exists (npm test gates every
 * commit); in CI the checkout only has tracked files, so it passes there by
 * construction. Skips honestly when git is unavailable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(REPO, "supabase", "migrations");

test("every on-disk migration is git-tracked — an untracked file is a schema fork between desks and CI", (t) => {
  let tracked: Set<string>;
  try {
    tracked = new Set(
      execFileSync("git", ["ls-files", "supabase/migrations/"], { cwd: REPO, encoding: "utf8" })
        .split("\n").filter(Boolean).map((p) => p.split("/").pop()!),
    );
  } catch {
    t.skip("git unavailable — the tracking check cannot run here");
    return;
  }
  if (tracked.size === 0) {
    t.skip("no tracked migrations visible (not a git checkout) — vacuous here");
    return;
  }
  const onDisk = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"));
  const untracked = onDisk.filter((f) => !tracked.has(f));
  assert.deepEqual(untracked, [], `untracked migration(s) on disk — commit them or CI runs a different schema: ${untracked.join(", ")}`);
});
