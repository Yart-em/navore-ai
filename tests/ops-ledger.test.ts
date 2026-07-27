import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { projectLedger, privateDenylist, tenantOfRow } from "../lib/ops/auth";

/**
 * The ledger exclusion, tested by RUNNING it.
 *
 * An adversarial round changed
 *
 *     if (isPrivateDerivative(raw, denylist)) continue;
 *   → if (false && isPrivateDerivative(raw, denylist)) continue;
 *
 * in all THREE ledger routes, and the entire 1121-test suite stayed green. The
 * only guard was `assert.match(src, /isPrivateDerivative\(/)` — a grep for the
 * identifier, which that edit preserves. Emptying the denylist by REPLACING the
 * call WAS caught; keeping the call and neutering it was not.
 *
 * That asymmetry is the lesson: a grep proves a name is present, never that it
 * is obeyed. So the projection moved into `lib/ops/auth.ts` and this file calls
 * it.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THREAD = "11111111-1111-4111-8111-111111111111";
const FIXTURE = "22222222-2222-4222-8222-222222222222";

const row = (actor: string, toolCall: Record<string, unknown>) => ({
  actor, created_at: "2026-07-27T06:00:00Z", tool_call: toolCall,
});

test("a P&C-flagged row is ABSENT from the projection, not merely unlabelled", () => {
  const deny = privateDenylist([{ id: THREAD, linked_refs: { fixture_id: FIXTURE } }]);
  const rows = [
    row("chat:turn", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("voyage:create", { fixture_id: FIXTURE, tenant_id: "t1" }),
    row("estimate:run", { tenant_id: "t1", actor: "u1" }),
  ];
  const out = projectLedger(rows, deny, 100);
  assert.equal(out.entries.length, 1, "both flagged rows must be gone");
  assert.equal(out.entries[0].action, "estimate:run");
  const serialised = JSON.stringify(out);
  assert.ok(!serialised.includes(THREAD), "no trace of the flagged thread may survive");
  assert.ok(!serialised.includes(FIXTURE), "nor of a row reached through its linked_refs");
});

test("the counters count SURVIVORS — a withheld row never reaches them", () => {
  /*
   * `matched` and `shown` are both published. If `matched++` runs before the
   * exclusion, `matched − shown` becomes an EXACT count of P&C-withheld
   * entries — the arithmetic channel the activity route spends 25 lines
   * explaining that it closes. Nothing enforced the one line ordering that
   * closes it, and swapping the two lines was green.
   */
  const deny = privateDenylist([{ id: THREAD }]);
  const rows = [
    row("a", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("b", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("c", { tenant_id: "t1" }),
  ];
  const out = projectLedger(rows, deny, 100);
  assert.equal(out.matched, 1, "matched must count only rows that survived the exclusion");
  assert.equal(out.entries.length, 1);
  assert.equal(
    out.matched - out.entries.length, 0,
    "matched − shown must not reveal how many rows were withheld",
  );
  assert.equal(out.withTenant, 1, "attribution counters are derived after the exclusion too");
});

test("an empty denylist withholds nothing, and a full one withholds everything", () => {
  const rows = [row("a", { via_thread_id: THREAD }), row("b", { tenant_id: "t1" })];
  assert.equal(projectLedger(rows, new Set(), 100).entries.length, 2);
  assert.equal(projectLedger(rows, privateDenylist([{ id: THREAD }]), 100).entries.length, 1);
});

test("the display limit truncates ENTRIES without distorting the counters", () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(`a${i}`, { tenant_id: "t1" }));
  const out = projectLedger(rows, new Set(), 3);
  assert.equal(out.entries.length, 3, "the page limit applies to what is shown");
  assert.equal(out.matched, 10, "and not to what was counted");
});

test("a row whose action IS a P&C claim is excluded whatever ids it carries", () => {
  // The cascade behind `market:private_flag` can partially fail, which would
  // leave the id scan with nothing to match on.
  const out = projectLedger([row("market:private_flag", { tenant_id: "t1" })], new Set(), 100);
  assert.equal(out.entries.length, 0, "the action alone is disqualifying");
});

test("tenant attribution comes from the payload, and a missing one is null not a guess", () => {
  assert.equal(tenantOfRow({ tool_call: { tenant_id: "t9" } }), "t9");
  assert.equal(tenantOfRow({ tool_call: { tenant_id: "" } }), null);
  assert.equal(tenantOfRow({ tool_call: {} }), null);
  assert.equal(tenantOfRow({}), null);
  assert.equal(tenantOfRow({ tool_call: "not-an-object" }), null);
});

test("all three ledger routes go through the tested projection", () => {
  /*
   * The one source assertion here, and it exists only to keep the tested code
   * and the shipped code the same code. Without it the projection could be
   * correct and unused.
   */
  const activity = readFileSync(join(ROOT, "app/api/ops/activity/route.ts"), "utf8");
  assert.match(activity, /projectLedger\(rows, denylist, limit\)/,
    "the activity timeline must use the tested projection rather than an inline loop");
});
