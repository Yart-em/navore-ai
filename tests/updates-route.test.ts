import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `/api/data/updates` — the projection, guarded.
 *
 * This exists because of a specific mistake: a blanket string replace appended
 * `.select("id")` to every `.is("read_at", null)` in the file, meaning to touch
 * only the POST handler. PostgREST's `select()` **overwrites** the projection
 * rather than adding to it, so the list query started returning id-only rows —
 * and `UpdateCard` throws on `r.topic` — a crash on the view's DEFAULT filter.
 * The count branch silently lost its `head: true` at the same time.
 *
 * tsc cannot see any of this: the builder is chainable and every call is valid.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const route = () => readFileSync(join(ROOT, "app/api/data/updates/route.ts"), "utf8");

/** Every column `UpdateCard` and `SeverityChip` actually render. */
const RENDERED = [
  "topic", "title", "body", "severity", "corroboration", "source_refs",
  "created_at", "read_at", "desk_id", "impact",
];

test("the list query projects every column the card renders", () => {
  const src = route();
  const sel = /\.select\("(id, desk_id, topic[^"]*)"\)/.exec(src);
  assert.ok(sel, "the list query's explicit projection is gone — did a select() overwrite it?");
  for (const col of RENDERED) {
    assert.ok(
      sel[1].includes(col),
      `the list projection omits \`${col}\`, which UpdateCard renders. ` +
      `PostgREST select() OVERWRITES, so a second .select() anywhere in this ` +
      `chain silently strips the rest and the view crashes on its default filter.`,
    );
  }
});

test("no filter clause re-selects and clobbers a projection", () => {
  // The specific shape of the bug: a `.select()` chained onto a filter that was
  // applied conditionally, after the projection was already set.
  const src = route();
  assert.doesNotMatch(
    src, /\.is\("read_at", null\)\.select\(/,
    "a conditional filter is re-selecting — that replaces the projection above it",
  );
});

test("the count branch stays a head request", () => {
  // `head: true` is why the badge does not ship the whole feed. A later
  // `.select()` on the same chain drops it and returns rows again.
  const src = route();
  assert.match(src, /\.select\("id", \{ count: "exact", head: true \}\)/);
  assert.match(src, /count_only/, "the cheap count path is gone");
});

test("mark-read reports what it affected, not what was asked", () => {
  // Rows already read, or outside RLS scope, are silent no-ops. Returning the
  // request size told a caller it had read rows it had not.
  const src = route();
  assert.match(src, /marked: affected\?\.length \?\? 0/);
  assert.doesNotMatch(src, /marked: allIds\.length/);
});
