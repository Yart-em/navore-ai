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
import { NextRequest } from "next/server";
import {
  applyTracking,
  decideAccountStatusWrite,
  mapAccountStatus,
  parseAccountStatus,
  parseTracking,
} from "../lib/unipile-events";

/* ── account status ──────────────────────────────────────────────────────── */

/**
 * A supabase stub that RECORDS what the handler did.
 *
 * Deliberately minimal and local: the assertions that matter here are "was an
 * update issued at all", "with what payload", and "under which filters" — the
 * three questions a source-text scan of the route could not answer, and the
 * three that the whole freeze rests on.
 */
function fakeDb(
  row: Record<string, unknown> | null,
  opts: { readError?: string; writeError?: string } = {},
) {
  /*
   * This is the SECOND fake in the repo, and round 6e fixed two defects in the
   * other one (tests/accounts.test.ts) without carrying either here — in the
   * same commit. The result was that the round-6 CRITICAL could be reassembled
   * in two green edits to the very file written to prevent it:
   *
   *     .select("id, tenant_id, status")  ->  .select("id, tenant_id")
   *     .neq("status", "revoked")         ->  .neq("status", "__nope__")
   *
   * Dropping `status` from the projection means PostgREST returns none, so
   * `decideAccountStatusWrite({status: undefined}, …)` can never answer
   * `frozen_revoked`, and the DB-level race guard stops excluding revoked rows
   * too. Our own Disconnect then un-revokes the mailbox.
   *
   * So this models the two things that made those invisible:
   *   - `.select()`'s COLUMN LIST, so a narrowed projection is observable;
   *   - filter VALUES, which the test recorded and then discarded by mapping to
   *     `${op}:${column}` — making `.eq("tenant_id", "<some constant>")` and
   *     `.neq("status", "__nope__")` both pass.
   * …plus injectable errors, because both `if (error) return 500` branches were
   * unreachable and therefore deletable.
   */
  const ops: {
    op: string;
    table: string;
    payload?: Record<string, unknown>;
    filters: [string, string, unknown][];
    columns: string[] | null;
  }[] = [];
  const client = {
    from(table: string) {
      const rec: (typeof ops)[number] = { op: "select", table, filters: [], columns: null };
      ops.push(rec);
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "gt", "gte", "lt", "lte", "in", "not", "select", "order", "limit"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (m === "select") {
            rec.columns = typeof a === "string" ? a.split(",").map((s) => s.trim()).filter(Boolean) : null;
          } else if (!["order", "limit"].includes(m)) {
            rec.filters.push([m, String(a), c]);
          }
          return chain();
        };
      }
      // Only the SELECTED columns come back, as PostgREST does.
      const project = () => {
        if (!row) return null;
        if (!rec.columns || rec.columns.includes("*")) return row;
        const out: Record<string, unknown> = {};
        for (const c of rec.columns) if (c in row) out[c] = row[c];
        return out;
      };
      b.insert = (payload: Record<string, unknown>) => {
        rec.op = "insert"; rec.payload = payload;
        return Promise.resolve({ data: null, error: opts.writeError ? { message: opts.writeError } : null });
      };
      b.update = (payload: Record<string, unknown>) => {
        rec.op = "update"; rec.payload = payload;
        return chain();
      };
      b.maybeSingle = () =>
        Promise.resolve(
          opts.readError ? { data: null, error: { message: opts.readError } } : { data: project(), error: null },
        );
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: opts.writeError ? { message: opts.writeError } : null }).then(ok, err);
      return b;
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  };
  return { client, ops };
}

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

test("the status route refuses unknown accounts and never revives a revoked one", async () => {
  /*
   * EXECUTED, against an injected client. This was a source-text scan of the
   * route file, and an audit walked past every one of its assertions:
   * `.eq("tenant_id", …)` survives as a COMMENT while the real filter is
   * deleted; `status_ignored_revoked` survives the same way while the audit
   * call is silenced. A regex cannot tell code from a comment that quotes it.
   *
   * What the scan could never see at all: whether the update is even scoped,
   * whether it writes the DECIDED status, and whether the freeze's ack branch
   * still returns.
   */
  const { handleAccountStatus } = await import("../lib/unipile-account-status");
  const SECRET = "s".repeat(48);
  const req = (body: unknown) =>
    new NextRequest("https://navore.test/api/webhooks/unipile/account", {
      method: "POST", headers: { "x-ingest-secret": SECRET }, body: JSON.stringify(body),
    });

  // `channel_accounts` only — appendAuditLog writes to its own table, and
  // counting that as "the feed created an account" would be a false red.
  const acct = (db: ReturnType<typeof fakeDb>, op: string) =>
    db.ops.filter((o) => o.table === "channel_accounts" && o.op === op);

  const run = async (row: Record<string, unknown> | null, body: unknown) => {
    const db = fakeDb(row);
    const prev = process.env.INGEST_WEBHOOK_SECRET;
    process.env.INGEST_WEBHOOK_SECRET = SECRET;
    try {
      const res = await handleAccountStatus(req(body), () => db.client as never);
      return { status: res.status, json: await res.json(), db };
    } finally {
      if (prev === undefined) delete process.env.INGEST_WEBHOOK_SECRET;
      else process.env.INGEST_WEBHOOK_SECRET = prev;
    }
  };

  const ACTIVE = { id: "row-1", tenant_id: "t-1", status: "active" };
  const REVOKED = { id: "row-1", tenant_id: "t-1", status: "revoked" };

  // An account we have never seen: acknowledged, never inserted.
  const unknown = await run(null, { status: "CREDENTIALS", account_id: "nope" });
  assert.deepEqual(unknown.json, { ok: true }, "an untracked account is ignored, not rejected");
  assert.equal(unknown.status, 200, "a 4xx here makes the vendor disable the feed");
  assert.equal(acct(unknown.db, "insert").length, 0, "a status feed must never create an account");
  assert.equal(acct(unknown.db, "update").length, 0);

  // A revoked row is FROZEN: our own Disconnect makes Unipile post DELETED,
  // which remaps to needs_reconnect. It must not reach the row.
  for (const vendor of ["DELETED", "REMOVED", "DISCONNECTED", "OK", "CREDENTIALS"]) {
    const r = await run(REVOKED, { status: vendor, account_id: "acc-1" });
    assert.deepEqual(r.json, { ok: true }, `${vendor} must answer identically`);
    assert.equal(
      acct(r.db, "update").length,
      0,
      `${vendor} un-revoked a mailbox the desk deliberately removed`,
    );
  }

  // …and a real change on a live row IS written — so "never updates" cannot
  // pass the checks above.
  const live = await run(ACTIVE, { status: "CREDENTIALS", account_id: "acc-1" });
  const upd = acct(live.db, "update")[0];
  assert.ok(upd, "a genuine status change must be written, or the feed is inert");
  assert.deepEqual(upd.payload, { status: "needs_reconnect" }, "writes the DECIDED status, not a constant");
  /*
   * VALUES, not just `${op}:${column}`. Mapping the value away made all of
   * these green: `.eq("tenant_id", "<a constant uuid>")`, `.eq("id",
   * account.tenant_id)`, `.eq("provider_account_id", "whatever")` — each
   * matches zero rows, so the feed goes SILENTLY INERT, which is precisely the
   * absence this endpoint exists to detect. And `.neq("status", "__nope__")`
   * turns the race guard into a no-op while still "including neq:status".
   */
  const fv = upd.filters.map(([m, col, val]) => `${m}:${col}=${String(val)}`);
  assert.ok(fv.includes("eq:id=row-1"), `scoped to the row: ${fv.join(", ")}`);
  assert.ok(fv.includes("eq:tenant_id=t-1"), `service role bypasses RLS — this is the only tenant scope: ${fv.join(", ")}`);
  assert.ok(fv.includes("neq:status=revoked"), `check-then-act must exclude REVOKED specifically: ${fv.join(", ")}`);

  // The lookup names the account it was told about, on the right provider.
  const read = live.db.ops.find((o) => o.table === "channel_accounts" && o.op === "select");
  const rf = (read?.filters ?? []).map(([m, col, val]) => `${m}:${col}=${String(val)}`);
  assert.ok(
    rf.includes("eq:provider=unipile") && rf.includes("eq:provider_account_id=acc-1"),
    `an unscoped or misdirected lookup lets a token holder steer a write at a row it never named: ${rf.join(", ")}`,
  );
  /*
   * The PROJECTION. Dropping `status` from `.select("id, tenant_id, status")`
   * means decideAccountStatusWrite sees `{status: undefined}` and can never
   * answer `frozen_revoked` — half of the two-edit reassembly of the round-6
   * CRITICAL, and invisible while the fake returned the whole fixture.
   */
  assert.ok(read?.columns, "the lookup must name its columns");
  for (const c of ["id", "tenant_id", "status"]) {
    assert.ok(
      read!.columns!.includes(c),
      `the lookup must select \`${c}\` — without it the freeze decision is made on undefined: ${read!.columns!.join(", ")}`,
    );
  }

  // Every outcome answers identically, or the endpoint is an oracle over other
  // desks' account ids for anyone holding the query token.
  const bodies = [unknown.json, live.json];
  for (const b of bodies) assert.deepEqual(b, { ok: true });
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
  let meta = applyTracking(null, { kind: "opened", at: "2026-07-26T11:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "opened", at: "2026-07-26T09:00:00.000Z", url: null });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.first_opened_at, "2026-07-26T09:00:00.000Z", "earliest by CLOCK, not by arrival");
  assert.equal(t.last_event_at, "2026-07-26T11:00:00.000Z", "last_event_at must never move backwards");
});

test("opens accumulate as counts, and the FIRST open is the one kept", () => {
  // "How long did they sit on it" is the question a broker acts on; last-open
  // answers a different one. And a per-open array in jsonb grows without bound.
  let meta: Record<string, unknown> | null = { draft: { subject: "s" }, provider_message_id: "m1" };
  meta = applyTracking(meta, { kind: "opened", at: "2026-07-26T09:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "opened", at: "2026-07-26T11:00:00.000Z", url: null });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.opens, 2);
  assert.equal(t.first_opened_at, "2026-07-26T09:00:00.000Z");
  assert.equal(t.last_event_at, "2026-07-26T11:00:00.000Z");
  // The draft it was approved against survives — meta is merged, never replaced.
  assert.deepEqual(meta.draft, { subject: "s" });
  assert.equal(meta.provider_message_id, "m1");
});

test("clicks are counted separately from opens", () => {
  let meta = applyTracking(null, { kind: "opened", at: "2026-07-26T09:00:00.000Z", url: null });
  meta = applyTracking(meta, { kind: "clicked", at: "2026-07-26T09:05:00.000Z", url: "https://x.test" });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.opens, 1);
  assert.equal(t.clicks, 1);
  assert.equal(t.first_clicked_at, "2026-07-26T09:05:00.000Z");
  assert.equal(t.last_url, "https://x.test");
});

test("tracking only claims what it can see, and says so", () => {
  // The obvious expectation — "now I can see who opened my emails" — is broader
  // than a pixel in a body we composed. If that caveat leaves the feature, it
  // starts quietly overpromising. X25 moved the join into the extracted
  // handler (lib/unipile-tracking.ts) and widened it: mail receipts join on
  // meta->>tracking_id, chat receipts on meta->>provider_message_id — the two
  // controllers return different ids (X25.2.3).
  const route = readFileSync(
    new URL("../app/api/webhooks/unipile/tracking/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(route, /only ever describes mail Navore itself sent/i);
  // A vendor payload we cannot read must not 500 into an endless retry loop.
  const handler = readFileSync(new URL("../lib/unipile-tracking.ts", import.meta.url), "utf8");
  assert.match(handler, /recorded: false/);
  assert.match(handler, /meta->>tracking_id/, "mail receipts join on the email send's tracking_id");
  assert.match(handler, /meta->>provider_message_id/, "chat receipts join on the chat send's message id");
});

/*
 * "both feeds use the same auth as ingest" USED to live here as a scan for
 * `authorizeIngest(` and `searchParams.get("t")` in each route file. It only
 * proved the guard was MENTIONED: replacing the tracking route's
 * `if (!auth.ok) return …` with `void auth;` preserved both strings and left an
 * unauthenticated write path into outreach_log with the suite green.
 *
 * All three feeds are now executed in tests/route-auth.test.ts, including a
 * positive path per route so "refuses everything" cannot pass either.
 */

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

test("the audit log is the endpoint's only observable, so it must actually be written", async () => {
  /*
   * Every outcome answers `{ok: true}` BY DESIGN — a distinguishable reply
   * would be an oracle over other desks' account ids for anyone holding the
   * query token. The justification for that is explicitly "the distinctions
   * live in the audit log, where a desk can read them".
   *
   * Nothing asserted them. Stripping ALL THREE appendAuditLog calls left the
   * full 1087-test suite green, as did mapping `frozen_revoked` to null (a
   * frozen revoked mailbox leaving no trace at all), naming the wrong
   * transition, and recording `to: "active"` regardless of what was written.
   * An endpoint whose only output is a log, whose log is untested, has no
   * tested output.
   */
  const { handleAccountStatus } = await import("../lib/unipile-account-status");
  const SECRET = "s".repeat(48);
  const run = async (row: Record<string, unknown> | null, body: unknown) => {
    const db = fakeDb(row);
    const prev = process.env.INGEST_WEBHOOK_SECRET;
    process.env.INGEST_WEBHOOK_SECRET = SECRET;
    try {
      const res = await handleAccountStatus(
        new NextRequest("https://navore.test/api/webhooks/unipile/account", {
          method: "POST", headers: { "x-ingest-secret": SECRET }, body: JSON.stringify(body),
        }),
        () => db.client as never,
      );
      return { status: res.status, audits: db.ops.filter((o) => o.table === "audit_log") };
    } finally {
      if (prev === undefined) delete process.env.INGEST_WEBHOOK_SECRET;
      else process.env.INGEST_WEBHOOK_SECRET = prev;
    }
  };
  const actorOf = (a: { payload?: Record<string, unknown> }) => String(a.payload?.actor ?? "");

  // An untracked account leaves a trace — otherwise a query-token flooder is
  // invisible, and a genuine misconfiguration looks identical to silence.
  const unknown = await run(null, { status: "CREDENTIALS", account_id: "ghost" });
  assert.equal(unknown.audits.length, 1);
  assert.match(actorOf(unknown.audits[0]), /unknown_account/);

  // A frozen revoked row leaves a trace naming WHY it was ignored.
  const frozen = await run({ id: "row-1", tenant_id: "t-1", status: "revoked" },
    { status: "DELETED", account_id: "acc-1" });
  assert.equal(frozen.audits.length, 1);
  assert.match(actorOf(frozen.audits[0]), /status_ignored_revoked/);

  // A real transition records the actual from/to, not a constant.
  const moved = await run({ id: "row-1", tenant_id: "t-1", status: "active" },
    { status: "CREDENTIALS", account_id: "acc-1" });
  assert.equal(moved.audits.length, 1);
  assert.match(actorOf(moved.audits[0]), /status_needs_reconnect/,
    "the audit must name the transition that happened");
  const call = moved.audits[0].payload?.tool_call as Record<string, unknown>;
  assert.equal(call.from, "active");
  assert.equal(call.to, "needs_reconnect", "the audit must not lie about what was written");
  assert.equal(call.provider_account_id, "acc-1");
});

test("a database failure is a 500, never a silent 200 the vendor will not retry", async () => {
  /*
   * Both `if (error) return 500` branches were unreachable — the fake always
   * resolved `{error: null}` — so both were deletable with a green suite.
   *
   * The read one matters most: without it a transient lookup failure falls
   * through into the `!account` branch and is answered 200 ACK, so Unipile
   * never retries and the event is lost. The write one answers 200 for a status
   * change that did not happen.
   */
  const { handleAccountStatus } = await import("../lib/unipile-account-status");
  const SECRET = "s".repeat(48);
  const run = async (db: ReturnType<typeof fakeDb>) => {
    const prev = process.env.INGEST_WEBHOOK_SECRET;
    process.env.INGEST_WEBHOOK_SECRET = SECRET;
    try {
      return await handleAccountStatus(
        new NextRequest("https://navore.test/api/webhooks/unipile/account", {
          method: "POST", headers: { "x-ingest-secret": SECRET },
          body: JSON.stringify({ status: "CREDENTIALS", account_id: "acc-1" }),
        }),
        () => db.client as never,
      );
    } finally {
      if (prev === undefined) delete process.env.INGEST_WEBHOOK_SECRET;
      else process.env.INGEST_WEBHOOK_SECRET = prev;
    }
  };

  const readFailed = await run(fakeDb(null, { readError: "connection reset" }));
  assert.equal(readFailed.status, 500, "a failed lookup must not be answered 200 — the event is then lost");

  const writeFailed = await run(
    fakeDb({ id: "row-1", tenant_id: "t-1", status: "active" }, { writeError: "deadlock detected" }),
  );
  assert.equal(writeFailed.status, 500, "a failed status write must not be reported as accepted");
});
