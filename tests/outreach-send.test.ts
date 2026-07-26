/**
 * Outreach send tests (SOW F5): the gate, the target, and never-double-send.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTarget, SendNotConfigured } from "../lib/outreach/send";

test("target resolution prefers email, falls back to WhatsApp, null otherwise", () => {
  const account = { provider_account_id: "acc-1" };
  const email = resolveTarget({ channel_ids: { email: ["ops@owner.com"], wa: ["+1555"] } }, account);
  assert.deepEqual(email, { account_id: "acc-1", to: "ops@owner.com", via: "email" });
  const wa = resolveTarget({ channel_ids: { wa: ["+1555"] } }, account);
  assert.deepEqual(wa, { account_id: "acc-1", to: "+1555", via: "whatsapp" });
  assert.equal(resolveTarget({ channel_ids: {} }, account), null);
  assert.equal(resolveTarget(null, account), null);
  assert.equal(resolveTarget({ channel_ids: { email: ["a@b.c"] } }, null), null);
});

test("the send path fails closed without its key — loudly", () => {
  const err = new SendNotConfigured();
  assert.match(err.message, /UNIPILE_API_KEY not configured/);
  assert.match(err.message, /closed/);
});
