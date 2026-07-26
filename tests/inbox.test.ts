/**
 * Unified Inbox tests (SOW F12): merging, badges, and nothing silently dropped.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { groupThreads, type InboxMessage } from "../lib/inbox/unified";

const msg = (id: string, channel: string, thread_ref: string | null, at: string, direction = "inbound", read = false): InboxMessage & { sender?: string } => ({
  id, channel, thread_ref, received_at: at, direction, is_own_origin: direction === "outbound", read_at: read ? at : null,
});

test("email + whatsapp merge into ONE chronological thread per ship/counterparty", () => {
  const { threads } = groupThreads([
    msg("1", "email", "chat-1", "2026-07-24T10:00:00Z"),
    msg("2", "whatsapp", "chat-1", "2026-07-24T11:00:00Z"),
    msg("3", "email", "chat-1", "2026-07-24T12:00:00Z", "outbound", true),
  ]);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].channels, ["email", "whatsapp"]);
  assert.equal(threads[0].n_messages, 3);
  assert.equal(threads[0].last_at, "2026-07-24T12:00:00Z");
});

test("unread counts inbound-only, and unthreaded messages land in Unassigned, never the void", () => {
  const { threads, unassigned } = groupThreads([
    msg("1", "email", "chat-1", "2026-07-24T10:00:00Z"),
    msg("2", "whatsapp", null, "2026-07-24T11:00:00Z"),
    msg("3", "telegram", null, "2026-07-24T12:00:00Z"),
  ]);
  assert.equal(threads[0].unread, 1);
  assert.equal(unassigned.length, 2, "one lane per unthreaded channel");
  assert.ok(unassigned.every((u) => u.thread_key.startsWith("unassigned:")));
});

test("threads sort by recency, unassigned by unread volume", () => {
  const { threads, unassigned } = groupThreads([
    msg("1", "email", "old", "2026-07-20T10:00:00Z"),
    msg("2", "email", "new", "2026-07-24T10:00:00Z"),
    msg("3", "whatsapp", null, "2026-07-24T09:00:00Z"),
    msg("4", "whatsapp", null, "2026-07-24T09:30:00Z"),
    msg("5", "telegram", null, "2026-07-24T08:00:00Z"),
  ]);
  assert.equal(threads[0].thread_key, "new");
  assert.equal(unassigned[0].unread, 2);
});
