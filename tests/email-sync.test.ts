/** Unipile v2 adapter — URL translation + per-account env gating (X-migration 2026-08-11). */
import { test } from "node:test";
import assert from "node:assert/strict";
test("v2 adapter: v1-style calls translate to v2 shapes; per-folder listing exists; env-gating is per account", async () => {
  const { v2Url, v2Enabled } = await import("../lib/email/unipile-v2");
  const B = "https://api.unipile.com/v2";
  assert.equal(v2Url(B, "folders", { account_id: "AC1" }), `${B}/AC1/folders`);
  assert.equal(v2Url(B, "email_folders", { account_id: "AC1" }), `${B}/AC1/folders`, "the dead v1 name maps to the real route");
  assert.equal(v2Url(B, "emails", { account_id: "AC1", limit: "50" }), `${B}/AC1/emails?limit=50`);
  assert.equal(v2Url(B, "emails", { account_id: "AC1", folder_id: "F9", limit: "50" }), `${B}/AC1/folders/F9/emails?limit=50`,
    "THE endpoint v1 lacked — per-folder listing (rule-filed mail becomes reachable)");
  assert.throws(() => v2Url(B, "emails", {}), /account_id required/);

  delete process.env.UNIPILE_V2_API_KEY;
  assert.equal(v2Enabled("AC1"), false, "no key → v1, always");
  process.env.UNIPILE_V2_API_KEY = "k";
  process.env.UNIPILE_V2_ACCOUNTS = "AC1, AC2";
  assert.equal(v2Enabled("AC1"), true);
  assert.equal(v2Enabled("AC3"), false, "unlisted account stays on v1 — per-account cutover");
  process.env.UNIPILE_V2_ACCOUNTS = "*";
  assert.equal(v2Enabled("AC3"), true);
  delete process.env.UNIPILE_V2_API_KEY; delete process.env.UNIPILE_V2_ACCOUNTS;
});
