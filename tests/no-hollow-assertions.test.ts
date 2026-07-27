import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/*
 * A TEST THAT CANNOT FAIL IS WORSE THAN NO TEST, because it reports coverage it
 * does not provide.
 *
 * The instance that prompted this: `an answered seat question leaves the window`
 * asserted `!units.some((u) => u.kind === "ASK FIRST")`. When that label was
 * retired, no unit could carry it, so the negation was true no matter what the
 * code did. The test stayed green for as long as it took someone to read it.
 *
 * The shape is specific and worth naming: a test compares a DISCRIMINANT — the
 * `kind`/`slot`/`source` field our own code sets — against a literal our code
 * can no longer produce. Both directions are broken. A negative assertion goes
 * silently hollow; a positive one fails, which at least announces itself.
 *
 * This deliberately does NOT flag `doesNotMatch(view, /three separate desks/)`
 * and its kin. Those are tripwires: the needle is forbidden prose, and its
 * absence from the source is the property being protected, not a symptom.
 *
 * Comments are stripped before the check, and that is the whole trick. A
 * retired label lives on in the comment explaining why it was retired — so
 * "does this appear in the source?" answers YES for exactly the values most
 * likely to have been renamed. Checked against raw text, this test is blind to
 * the bug it exists to catch.
 */

const DISCRIMINANTS = ["kind", "slot", "source", "status", "state", "type"];

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === ".next") return [];
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

const stripComments = (t: string): string =>
  t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

test("no test compares a discriminant against a value the code cannot produce", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const sourceDirs = ["lib", "app", "tools", "components"].map((d) => path.join(root, d));
  const source = sourceDirs
    .flatMap(walk)
    .map((f) => stripComments(fs.readFileSync(f, "utf8")))
    .join("\n");

  assert.ok(source.length > 10_000, "guard: the source sweep must actually have found the code");

  const pattern = new RegExp(`\\.(${DISCRIMINANTS.join("|")})\\s*===\\s*"([^"]{3,})"`, "g");
  const hollow: string[] = [];

  const testFiles = walk(path.join(root, "tests"));
  // This check would pass on an empty sweep — the exact failure it exists to
  // catch, turned on itself. Both ends of the comparison get a guard.
  assert.ok(testFiles.length > 5, `guard: found only ${testFiles.length} test file(s) to scan`);
  let comparisonsSeen = 0;

  for (const file of testFiles) {
    // This file's own examples are prose about the problem, not instances of it.
    if (path.basename(file) === path.basename(import.meta.filename)) continue;
    const text = fs.readFileSync(file, "utf8");
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(pattern)) {
        comparisonsSeen++;
        if (!source.includes(m[2])) {
          hollow.push(
            `${path.relative(root, file)}:${i + 1} compares .${m[1]} === "${m[2]}", ` +
            `but no source file produces "${m[2]}" — this assertion cannot fail`,
          );
        }
      }
    });
  }

  assert.ok(
    comparisonsSeen > 0,
    "guard: the pattern matched no discriminant comparisons at all — if the codebase " +
    "stopped writing them this test is obsolete, but silence must not read as a pass",
  );

  assert.deepEqual(
    hollow, [],
    `hollow assertion(s) found:\n  ${hollow.join("\n  ")}\n\n` +
    "Either the code stopped producing that value (fix the test, and pin it to an " +
    "exported constant so a rename breaks it loudly), or the value moved somewhere " +
    "this sweep does not read (widen sourceDirs).",
  );
});
