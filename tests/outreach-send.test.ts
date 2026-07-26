/**
 * Outreach send tests (SOW F5): the gate, the target, and never-double-send.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTarget, SendNotConfigured } from "../lib/outreach/send";

test("target resolution prefers email; WhatsApp no longer falls back", () => {
  // CHANGED 2026-07-26 (session `eval`): the WhatsApp fallback used to return a
  // target here. `/connect` promises a broker, before they scan a QR with their
  // personal phone, that Navore will never send from it — and this function was
  // where that promise was untrue. See WHATSAPP_OUTBOUND_ENABLED in send.ts.
  const account = { provider_account_id: "acc-1", channel: "email" };
  const email = resolveTarget({ channel_ids: { email: ["ops@owner.com"], wa: ["+1555"] } }, account);
  assert.deepEqual(email, { account_id: "acc-1", to: "ops@owner.com", via: "email" });

  const waOnly = resolveTarget({ channel_ids: { wa: ["+1555"] } }, [
    { provider_account_id: "wa-1", channel: "whatsapp" },
  ]);
  assert.equal(waOnly, null, "a WhatsApp-only contact is skipped, not sent to");

  assert.equal(resolveTarget({ channel_ids: {} }, account), null);
  assert.equal(resolveTarget(null, account), null);
  assert.equal(resolveTarget({ channel_ids: { email: ["a@b.c"] } }, null), null);
  assert.equal(
    resolveTarget({ channel_ids: { email: ["a@b.c"] } }, []),
    null,
    "no account on that channel is no send — never borrow another channel's account id",
  );
});

test("the send path fails closed without its key — loudly", () => {
  const err = new SendNotConfigured();
  assert.match(err.message, /UNIPILE_API_KEY not configured/);
  assert.match(err.message, /closed/);
});
