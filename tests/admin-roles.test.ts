/**
 * Roster/desk-boundary tests (SOW F13).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { assignableRoles, canAccessDeskResource, canManageRoster, isRole } from "../lib/admin/roles";

test("the role vocabulary is closed and owner-gated", () => {
  assert.ok(isRole("owner") && isRole("member") && isRole("analyst"));
  assert.ok(!isRole("superadmin"));
  assert.equal(canManageRoster({ role: "owner" }), true);
  assert.equal(canManageRoster({ role: "member" }), false);
  assert.equal(canManageRoster({ role: "analyst" }), false);
  assert.deepEqual(assignableRoles({ role: "owner" }), ["owner", "member", "analyst"]);
  assert.deepEqual(assignableRoles({ role: "member" }), []);
});

test("desk boundary: owner sees all desks; members see their own and shared", () => {
  const owner = { role: "owner" as const, desk_id: "d1" };
  const member = { role: "member" as const, desk_id: "d1" };
  assert.equal(canAccessDeskResource(owner, "d2"), true);
  assert.equal(canAccessDeskResource(member, "d1"), true);
  assert.equal(canAccessDeskResource(member, "d2"), false, "desks inside one firm often compete — the boundary is real");
  assert.equal(canAccessDeskResource(member, null), true, "tenant-shared records are visible to all desks");
});
