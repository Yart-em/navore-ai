/**
 * The two Unipile feeds that are NOT messages.
 *
 * Both exist because the alternative — pointing them at /api/ingest/unipile —
 * writes an empty-bodied `messages` row that the extraction cron then pays a
 * model call to read. And both can act on a live desk, so what they REFUSE to
 * do matters more than what they do.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyTracking,
  decideAccountStatusWrite,
  mapAccountStatus,
  parseAccountStatus,
  parseTracking,
} from "../lib/unipile-events";

/* ── account status ──────────────────────────────────────────────────────── */

test("the status vocabulary maps to exactly three outcomes", () => {
  for (const s of ["OK", "CONNECTED", "RECONNECTED", "CREATION_SUCCESS", "SYNC_SUCCESS", "ok"]) {
    assert.equal(mapAccountStatus(s), "active", s);
  }
  // Needs the broker to sign in again — NOT revoked. They did not ask to leave,
  // and the row must come back to life on its own when they fix it.
  for (const s of ["CREDENTIALS", "PERMISSIONS", "ERROR", "STOPPED", "EXPIRED"]) {
    assert.equal(mapAccountStatus(s), "needs_reconnect", s);
  }
  // A VENDOR may never write `revoked`. That word encodes a human decision, and
  // this feed authenticates with a token that lives in request logs — so a
  // phone going offline must not be able to switch a desk's mailbox off, hide
  // the row from every UI, and refuse the CONNECTED that would have fixed it.
  for (const s of ["DELETED", "REMOVED", "DISCONNECTED"]) {
    assert.equal(mapAccountStatus(s), "needs_reconnect", s);
  }
  const reachable = new Set(
    ["OK","CONNECTED","RECONNECTED","CREATION_SUCCESS","SYNC_SUCCESS","CREDENTIALS","PERMISSIONS",
     "ERROR","STOPPED","EXPIRED","DELETED","REMOVED","DISCONNECTED"].map((s) => mapAccountStatus(s)),
  );
  assert.ok(!reachable.has("revoked"), "no vendor string may reach `revoked`");
});

test("an unrecognised status changes nothing — this endpoint is not a kill switch", () => {
  // Guessing would make one unexpected string stop a working desk ingesting,
  // with no explanation anywhere. Null means "do not touch the row".
  for (const s of ["", "   ", "SOMETHING_NEW", "connected_maybe", "42"]) {
    assert.equal(mapAccountStatus(s), null, JSON.stringify(s));
  }
});

test("a status event with no account id is refused", () => {
  assert.equal(parseAccountStatus({ status: "CREDENTIALS" }), null);
  assert.equal(parseAccountStatus({ account_id: "" }), null);
  assert.equal(parseAccountStatus(null), null);
  const ok = parseAccountStatus({ account_id: "acc-1", status: "CREDENTIALS" });
  assert.deepEqual(ok, { accountId: "acc-1", rawStatus: "CREDENTIALS", status: "needs_reconnect" });
});

test("the raw status is carried even when we cannot map it", () => {
  // So the audit log records the vocabulary gap instead of us inferring it
  // later from a desk that mysteriously stopped.
  const ev = parseAccountStatus({ account_id: "acc-1", status: "QUANTUM_FLUX" });
  assert.equal(ev?.status, null);
  assert.equal(ev?.rawStatus, "QUANTUM_FLUX");
});

test("the status route refuses unknown accounts and never revives a revoked one", () => {
  const src = readFileSync(
    new URL("../app/api/webhooks/unipile/account/route.ts", import.meta.url),
    "utf8",
  );
  // It can DISABLE a mailbox, and its token lives in request logs — so an
  // account we have never seen must be a no-op, and never an insert.
  assert.doesNotMatch(src, /\.insert\(/, "a status feed must never create an account");
  // …and the no-op answers 2xx, not 4xx. Before any mailbox is connected EVERY
  // delivery is for an unknown account, and vendors disable endpoints that keep
  // returning errors — a 404 here switches the feed off precisely when it is
  // about to start mattering.
  assert.doesNotMatch(src, /status: 404/, "an untracked account is ignored, not rejected");
  // …and every outcome answers identically, or the route is an oracle: a token
  // holder could confirm any candidate provider_account_id by watching which
  // reply came back. The distinctions live in the audit log.
  assert.match(src, /const ACK = \{ ok: true \} as const;/);
  assert.doesNotMatch(src, /reason: "unknown account"/);
  assert.doesNotMatch(src, /changed: true/, "the response must not say whether anything changed");
  assert.match(src, /status_ignored_revoked/);
  // Writes stay scoped to the owning tenant even though this is service-role.
  assert.match(src, /\.eq\("tenant_id", account\.tenant_id\)/);
  // The freeze itself is NOT asserted here any more — see the decision-table
  // test below. Pinning the source of that block could not tell an intact
  // guard from one whose `return` had been deleted.
});

test("a revoked row is frozen to this feed for EVERY incoming status", () => {
  /*
   * This replaces two source-text assertions that pinned
   * `if (account.status === "revoked") {` and the absence of
   * `account.status === "revoked" && ev.status`. Deleting only the
   * `return NextResponse.json(ACK);` inside that block left both strings
   * byte-identical and restored the defect in full — our own Disconnect makes
   * Unipile post DELETED, which remaps to `needs_reconnect`, falls through to
   * the update, and un-revokes the mailbox the desk deliberately removed.
   *
   * Executed, that evasion is impossible: there is no longer a spelling to
   * preserve, only an answer to return.
   */
  // Every value AccountStatus can take. `revoked` acks earlier as no_change,
  // which is the same refusal by a different route — assert the ACTION, and
  // the reason where the freeze is the thing doing the work.
  for (const to of ["active", "needs_reconnect", "revoked"] as const) {
    const d = decideAccountStatusWrite({ status: "revoked" }, { status: to });
    assert.equal(d.action, "ack", `revoked must not accept ${to}`);
    if (to !== "revoked") {
      assert.deepEqual(d, { action: "ack", reason: "frozen_revoked" });
    }
  }
  // …and every vendor string this feed can carry lands on a status the freeze
  // covers, rather than sneaking in as something else.
  for (const s of ["DELETED", "REMOVED", "DISCONNECTED", "CREDENTIALS", "OK", "RECONNECTED"]) {
    const mapped = mapAccountStatus(s);
    assert.notEqual(mapped, "revoked", `${s} must not reach revoked`);
    if (mapped) {
      assert.equal(
        decideAccountStatusWrite({ status: "revoked" }, { status: mapped }).action,
        "ack",
        `${s} -> ${mapped} must not un-revoke`,
      );
    }
  }
});

test("the decision writes only on a real, recognised change", () => {
  // The other three branches, so "always ack" cannot pass the test above.
  assert.deepEqual(
    decideAccountStatusWrite({ status: "active" }, { status: "needs_reconnect" }),
    { action: "update", to: "needs_reconnect" },
    "a genuine change must still be written, or the feed is inert",
  );
  assert.deepEqual(
    decideAccountStatusWrite({ status: "active" }, { status: "active" }),
    { action: "ack", reason: "no_change" },
  );
  // An unrecognised vendor string changes nothing: guessing here would make
  // this endpoint a remote kill switch for a working desk.
  assert.deepEqual(
    decideAccountStatusWrite({ status: "active" }, { status: null }),
    { action: "ack", reason: "unknown_status" },
  );
});

/* ── mail tracking ───────────────────────────────────────────────────────── */

test("tracking reads opens and clicks, and ignores everything else", () => {
  const open = parseTracking({ message_id: "m1", event: "mail_opened", timestamp: "2026-07-26T09:12:00Z" });
  assert.equal(open?.kind, "opened");
  assert.equal(open?.providerMessageId, "m1");
  assert.equal(open?.at, "2026-07-26T09:12:00.000Z");

  assert.equal(parseTracking({ message_id: "m1", event: "link_clicked", url: "https://x.test" })?.kind, "clicked");
  assert.equal(parseTracking({ message_id: "m1", event: "delivered" }), null, "delivery is not an open");
  assert.equal(parseTracking({ event: "mail_opened" }), null, "no id, nothing to join to");
});

test("an unparsable timestamp does not become an Invalid Date on the row", () => {
  const ev = parseTracking({ message_id: "m1", event: "mail_opened", timestamp: "not-a-date" });
  assert.ok(ev);
  assert.ok(!Number.isNaN(Date.parse(ev.at)), "falls back to now, never NaN");
});

test("out-of-order delivery does not move the first/last timestamps", () => {
  // Webhooks retry and reorder, so `?? ev.at` kept whichever event ARRIVED
  // first — making "first opened" really "first delivered", biased toward
  // making a counterparty look more attentive than they were. That is the one
  // number a broker times a follow-up off.
  let meta = applyTracking(null, { kind: "opened", providerMessageId: "m", at: "2026-07-26T11:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "opened", providerMessageId: "m", at: "2026-07-26T09:00:00.000Z", url: null });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.first_opened_at, "2026-07-26T09:00:00.000Z", "earliest by CLOCK, not by arrival");
  assert.equal(t.last_event_at, "2026-07-26T11:00:00.000Z", "last_event_at must never move backwards");
});

test("opens accumulate as counts, and the FIRST open is the one kept", () => {
  // "How long did they sit on it" is the question a broker acts on; last-open
  // answers a different one. And a per-open array in jsonb grows without bound.
  let meta: Record<string, unknown> | null = { draft: { subject: "s" }, provider_message_id: "m1" };
  meta = applyTracking(meta, { kind: "opened", providerMessageId: "m1", at: "2026-07-26T09:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "opened", providerMessageId: "m1", at: "2026-07-26T11:00:00.000Z", url: null });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.opens, 2);
  assert.equal(t.first_opened_at, "2026-07-26T09:00:00.000Z");
  assert.equal(t.last_event_at, "2026-07-26T11:00:00.000Z");
  // The draft it was approved against survives — meta is merged, never replaced.
  assert.deepEqual(meta.draft, { subject: "s" });
  assert.equal(meta.provider_message_id, "m1");
});

test("clicks are counted separately from opens", () => {
  let meta = applyTracking(null, { kind: "opened", providerMessageId: "m", at: "2026-07-26T09:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "clicked", providerMessageId: "m", at: "2026-07-26T09:05:00.000Z", url: "https://x.test" });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.opens, 1);
  assert.equal(t.clicks, 1);
  assert.equal(t.first_clicked_at, "2026-07-26T09:05:00.000Z");
  assert.equal(t.last_url, "https://x.test");
});

test("tracking only claims what it can see, and says so", () => {
  // The obvious expectation — "now I can see who opened my emails" — is broader
  // than a pixel in a body we composed. If that caveat leaves the file, the
  // feature starts quietly overpromising.
  const src = readFileSync(
    new URL("../app/api/webhooks/unipile/tracking/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(src, /only ever describes mail Navore itself sent/i);
  assert.match(src, /meta->>provider_message_id/, "joins on the id we got when we sent");
  // A vendor payload we cannot read must not 500 into an endless retry loop.
  assert.match(src, /recorded: false/);
});

test("both feeds use the same auth as ingest — Unipile cannot send headers", () => {
  for (const f of ["account", "tracking"]) {
    const src = readFileSync(
      new URL(`../app/api/webhooks/unipile/${f}/route.ts`, import.meta.url),
      "utf8",
    );
    assert.match(src, /authorizeIngest\(/, `${f} must be authenticated`);
    assert.match(src, /searchParams\.get\("t"\)/, `${f} needs the query-token carrier`);
  }
});

test("a vendor retry does not inflate the open count", () => {
  // Every 500 from the tracking route makes Unipile resend, and at-least-once
  // delivery does it anyway. `prev + 1` counted each one, so "opened 4 times" —
  // the number a broker times a follow-up on — was inflatable by redelivery.
  const ev = { kind: "opened" as const, providerMessageId: "m", at: "2026-07-26T09:00:00.000Z", url: null };
  let meta: Record<string, unknown> | null = applyTracking(null, ev);
  meta = applyTracking(meta, ev);
  meta = applyTracking(meta, ev);
  assert.equal((meta.tracking as Record<string, unknown>).opens, 1, "three deliveries of one event is one open");

  meta = applyTracking(meta, { ...ev, at: "2026-07-26T10:00:00.000Z" });
  assert.equal((meta.tracking as Record<string, unknown>).opens, 2, "a genuinely new open still counts");

  // The dedup ledger is bounded: an unbounded array in jsonb is the growth
  // problem this file already avoided by not logging every open.
  let many: Record<string, unknown> | null = null;
  for (let i = 0; i < 80; i++) {
    many = applyTracking(many, { ...ev, at: new Date(Date.UTC(2026, 6, 26, 0, i)).toISOString() });
  }
  assert.ok(((many!.tracking as Record<string, unknown>).seen as string[]).length <= 50);
  assert.equal((many!.tracking as Record<string, unknown>).opens, 80, "capping the ledger never caps the count");
});

test("the disconnect button's promise survives the vendor's own confirmation", () => {
  /*
   * Pressing Disconnect calls Unipile's DELETE; Unipile then posts DELETED back
   * on the account feed. With vendor strings remapped to `needs_reconnect`, that
   * walked past a guard written as `revoked && ev.status === "active"` and
   * un-revoked the row — so the mailbox the desk deliberately removed started
   * being read again, extraction paid model calls on it, and the page raised a
   * permanent alert with no way to clear it.
   *
   * Fixing one half of a kill switch moved it rather than closing it.
   */
  // The end-to-end shape of the original bug, run rather than grepped: we
  // revoke on Disconnect, Unipile answers DELETED, DELETED remaps to
  // needs_reconnect, and that must NOT reach the row.
  const vendorSaysDeleted = mapAccountStatus("DELETED");
  assert.equal(vendorSaysDeleted, "needs_reconnect", "the remap that created the hole");
  assert.deepEqual(
    decideAccountStatusWrite({ status: "revoked" }, { status: vendorSaysDeleted }),
    { action: "ack", reason: "frozen_revoked" },
    "our own DELETE must not be able to un-revoke the row it just revoked",
  );
});
