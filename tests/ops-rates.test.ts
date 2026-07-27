import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { excludePrivate, quarantineWindows } from "../lib/ops/rates";

/**
 * The P&C exclusion JOIN, tested by running it.
 *
 * An adversarial review replaced `const kept = messages.filter(…)` with
 * `const kept = messages;` — switching the confidentiality filter off entirely
 * on the counting path — and the whole suite stayed green. Every test watching
 * that route greps its source, and a grep cannot tell "computes a denylist"
 * from "applies a denylist". That is the two-correct-halves-and-a-dead-join
 * class this codebase has now shipped several times.
 *
 * The seam is a pure function so this file can call it.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const msg = (id: string, tenant: string, at: string, quarantined = false, processed: string | null = at) => ({
  id, tenant_id: tenant, received_at: at, processed_at: processed, quarantined,
});

test("a privately-flagged message is removed from the counting path", () => {
  const rows = [msg("a", "t1", "2026-07-27T06:00:00Z"), msg("b", "t1", "2026-07-27T06:00:00Z")];
  const kept = excludePrivate(rows, new Set(["a"]));
  assert.deepEqual(kept.map((r) => r.id), ["b"], "the flagged message must not reach the rate counters");
  // An empty denylist must not silently drop anything either.
  assert.equal(excludePrivate(rows, new Set()).length, 2);
});

test("case cannot decide whether a private record is counted", () => {
  /*
   * Ids reach `messages` and `evidence` from route params, PostgREST and worker
   * payloads. `privateDenylist` lower-cases what it stores, so the lookup must
   * lower-case what it probes, or a mixed-case id silently counts a P&C record.
   */
  const rows = [msg("ABC-DEF", "t1", "2026-07-27T06:00:00Z")];
  assert.equal(excludePrivate(rows, new Set(["abc-def"])).length, 0, "an upper-cased id must still be excluded");
});

test("the exclusion is applied BEFORE any rate is derived", () => {
  /*
   * The order matters, not just the filtering: a rate computed over withheld
   * rows and then filtered still reports a number derived from what a desk
   * marked private.
   */
  const windowStart = new Date("2026-07-27T00:00:00Z");
  const rows = [
    msg("private1", "t1", "2026-07-27T06:00:00Z", true),
    msg("private2", "t1", "2026-07-27T06:00:00Z", true),
    msg("open1", "t1", "2026-07-27T06:00:00Z", false),
  ];
  const withheld = new Set(["private1", "private2"]);
  const w = quarantineWindows(excludePrivate(rows, withheld), windowStart);
  assert.equal(w.length, 1);
  assert.equal(w[0].windowTotal, 1, "the denominator must count only rows that survived the exclusion");
  assert.equal(w[0].windowHits, 0, "and the numerator must not see the withheld quarantines");
});

test("the denominator is SCREENED messages, not received ones", () => {
  /*
   * An unprocessed backlog is extract's problem. Counting it would dilute the
   * quarantine rate toward zero exactly when the queue backs up — which is
   * precisely when the detector needs to fire.
   */
  const windowStart = new Date("2026-07-27T00:00:00Z");
  const w = quarantineWindows([
    msg("done", "t1", "2026-07-27T06:00:00Z", true),
    msg("backlog", "t1", "2026-07-27T06:00:00Z", false, null),
  ], windowStart);
  assert.equal(w[0].windowTotal, 1, "an unprocessed message is not in the denominator");
  assert.equal(w[0].windowHits, 1);
});

test("window and baseline are split by the message's own timestamp, per tenant", () => {
  const windowStart = new Date("2026-07-27T00:00:00Z");
  const w = quarantineWindows([
    msg("w1", "t1", "2026-07-27T06:00:00Z", true),
    msg("b1", "t1", "2026-07-26T06:00:00Z", false),
    msg("b2", "t1", "2026-07-26T07:00:00Z", true),
    msg("w2", "t2", "2026-07-27T08:00:00Z", false),
  ], windowStart);
  const t1 = w.find((x) => x.tenantId === "t1")!;
  const t2 = w.find((x) => x.tenantId === "t2")!;
  assert.deepEqual(
    [t1.windowTotal, t1.windowHits, t1.baselineTotal, t1.baselineHits], [1, 1, 2, 1],
    "a message is bucketed by its own received_at, not by its position in the scan",
  );
  assert.deepEqual([t2.windowTotal, t2.baselineTotal], [1, 0], "tenants are counted separately");
  // Exactly ON the boundary is inside the window — the detector's own convention.
  const edge = quarantineWindows([msg("e", "t1", "2026-07-27T00:00:00Z")], windowStart);
  assert.equal(edge[0].windowTotal, 1);
});

test("the route uses the shared seam rather than re-implementing it inline", () => {
  /*
   * The functions above are only worth testing if the route calls them. This is
   * the one source assertion in this file, and it exists solely to keep the
   * tested code and the shipped code the same code.
   */
  const src = readFileSync(join(ROOT, "app/api/ops/anomalies/route.ts"), "utf8");
  assert.match(src, /excludePrivate\(messages, excludedMessageIds\)/, "the message scan must use the tested join");
  assert.match(src, /quarantineWindows\(kept, windowStart\)/, "the bucketing must use the tested function");
  assert.match(src, /from "@\/lib\/ops\/rates"/);
});
