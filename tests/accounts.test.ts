/**
 * Account connection (SOW F1) — the nonce, the notify parser, the bind
 * decision, and the row that gets written.
 *
 * All of it exists for one reason: the hosted-auth callback is an
 * unauthenticated public endpoint that writes tenant-owned rows with the
 * service-role key. Everything it is willing to believe is tested here, and so
 * is everything it must refuse.
 *
 * The Supabase client is faked rather than mocked-out: a fake that RECORDS its
 * filters is the only way to assert that `.eq("tenant_id", …)` is still on the
 * revoke — the line whose deletion is a cross-tenant revoke primitive and which
 * no assertion about a pure function can reach.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
// fileURLToPath, not .pathname: this repo lives under "Ship Brokerage" and a
// URL pathname keeps the %20, which spawns with a cwd that does not exist.
import { fileURLToPath } from "node:url";

import {
  ConnectStateInvalid,
  PROVIDERS,
  PROVIDER_MAP,
  buildAccountRow,
  createHostedAuthLink,
  consumeConnectNonce,
  decideBind,
  isProvider,
  isSuccess,
  mergeIdentity,
  mintConnectNonce,
  parseNotify,
  revokeAccount,
  unipileBase,
} from "../lib/unipile-connect";

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

/* ── a Supabase query-builder fake that records what it was asked ────────── */

interface Recorded {
  table: string;
  op: string;
  payload?: unknown;
  filters: [string, string, unknown][];
}

/**
 * A Supabase query-builder fake that APPLIES the filters it records.
 *
 * It used to only record them: `maybeSingle()` returned `result.data` whatever
 * was asked for. Measured directly, that made three tests unable to fail —
 * revoking with the WRONG tenant and the RIGHT tenant returned the same row, a
 * nonce read with `now = year 3000` still resolved, and changing
 * `.gt("expires_at", now)` to `.gt("expires_at", new Date(0))` (every nonce
 * valid forever) was green. Their names were claims about scoping the fake had
 * no way to express.
 *
 * Two deliberate limits, both of which keep it honest rather than clever:
 *
 *  - A filter on a column the fixture does not carry is NOT applied. The fake
 *    cannot invent a value it was never given, and silently failing every such
 *    query would just move the vacuum. A test that wants a filter checked puts
 *    the column in its fixture — which is now the difference between a real
 *    assertion and a decorative one, so it is worth the explicitness.
 *  - `.select()` is tracked on mutations, because supabase-js v2 returns
 *    `data: null` from an update/insert WITHOUT it. Dropping `.select()` from
 *    revokeAccount makes every real Disconnect report "no such account"; the
 *    old fake returned the row regardless.
 */
function fakeDb(result: { data?: unknown; error?: { message: string; code?: string } } = {}) {
  const calls: Recorded[] = [];

  const passes = (row: Record<string, unknown>, [op, col, val]: [string, string, unknown]) => {
    if (!(col in row)) return true; // not expressible — see the note above
    const cell = row[col];
    switch (op) {
      case "eq":
      case "is":
        return cell === val;
      case "neq":
        return cell !== val;
      case "gte":
        return (cell as number | string) >= (val as number | string);
      case "lte":
        return (cell as number | string) <= (val as number | string);
      case "in":
        return Array.isArray(val) && (val as unknown[]).includes(cell);
      case "gt":
        return (cell as number | string) > (val as number | string);
      case "lt":
        return (cell as number | string) < (val as number | string);
      default:
        /*
         * FAIL CLOSED. `return true` meant an op added to the builder but not
         * here was RECORDED and never APPLIED — a filter that silently matches
         * everything, which is the exact shape of vacuum this fake was rewritten
         * to remove. Better to break loudly the day someone uses `or`/`match`
         * than to hand them a test that cannot fail.
         */
        throw new Error(
          `fakeDb: filter op "${op}" is recorded but not implemented in passes(). ` +
            "Implement it — a filter that matches everything makes the test vacuous.",
        );
    }
  };

  const client = {
    from(table: string) {
      const rec: Recorded = { table, op: "select", filters: [] };
      calls.push(rec);
      let selected = false;
      let columns: string[] | null = null;
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      /*
       * The real client's surface, not just the methods today's code happens to
       * call. With only `eq/is/gt/lt/order/limit/select`, hardening
       * `revokeAccount` with a perfectly correct `.neq("status", "revoked")` —
       * mirroring what the account route already does — threw TypeError and
       * failed two tests. That is the "punishes the next correct spelling"
       * failure this file calls out elsewhere, built into the fixture.
       */
      for (const m of ["eq", "neq", "is", "gt", "gte", "lt", "lte", "in", "not", "or", "match", "filter", "range", "order", "limit", "select"]) {
        builder[m] = (a?: unknown, b?: unknown) => {
          if (m === "select") {
            selected = true;
            // Model the COLUMN LIST, not just the call. Narrowing
            // `.select("id, provider_account_id")` to `.select("id")` made
            // every real Disconnect stop telling Unipile to detach — the route
            // reads `row.provider_account_id ? deleteUnipileAccount(...) : false`
            // — while the fake returned the whole fixture and the suite stayed
            // green, reporting `provider_detached: false` as normal.
            columns = typeof a === "string"
              ? a.split(",").map((c) => c.trim()).filter(Boolean)
              : null;
          }
          if (m !== "select" && m !== "order" && m !== "limit") {
            rec.filters.push([m, String(a), b]);
          }
          return chain();
        };
      }
      const resolve = () => {
        if (result.error) return { data: null, error: result.error };
        // A mutation without .select() returns no row — v2 semantics.
        if (rec.op !== "select" && !selected) return { data: null, error: null };
        const row = result.data;
        if (row && typeof row === "object" && !Array.isArray(row)) {
          const r = row as Record<string, unknown>;
          if (!rec.filters.every((f) => passes(r, f))) return { data: null, error: null };
        }
        if (!row || typeof row !== "object" || Array.isArray(row)) return { data: row ?? null, error: null };
        // Return only the columns that were asked for, as PostgREST does.
        if (!columns || columns.includes("*")) return { data: row, error: null };
        const projected: Record<string, unknown> = {};
        for (const c of columns) {
          if (c in (row as Record<string, unknown>)) projected[c] = (row as Record<string, unknown>)[c];
        }
        return { data: projected, error: null };
      };
      builder.insert = (payload: unknown) => {
        rec.op = "insert";
        rec.payload = payload;
        const p = Promise.resolve(resolve()) as Promise<unknown> & Record<string, unknown>;
        // insert().select().maybeSingle() must work as well as bare insert()
        for (const m of ["select", "eq", "is", "gt", "lt"]) {
          p[m] = (a?: unknown, b?: unknown) => (builder[m] as (x?: unknown, y?: unknown) => unknown)(a, b);
        }
        p.maybeSingle = () => Promise.resolve(resolve());
        return p;
      };
      builder.update = (payload: unknown) => {
        rec.op = "update";
        rec.payload = payload;
        return chain();
      };
      builder.maybeSingle = () => Promise.resolve(resolve());
      builder.then = (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
        Promise.resolve(resolve()).then(onOk, onErr);
      return builder;
    },
    calls,
  };
  // The fake is structurally a SupabaseClient for our two call sites only.
  return client as unknown as Parameters<typeof revokeAccount>[0] & { calls: Recorded[] };
}

/* ── nonce ───────────────────────────────────────────────────────────────── */

test("minting stores a single-use nonce bound to tenant and provider", async () => {
  const db = fakeDb();
  const nonce = await mintConnectNonce(db, TENANT, "gmail", 1_000_000);
  const row = db.calls[0].payload as Record<string, unknown>;

  assert.equal(db.calls[0].table, "connect_nonces");
  assert.equal(db.calls[0].op, "insert");
  assert.equal(row.tenant_id, TENANT);
  assert.equal(row.provider, "gmail");
  assert.equal(row.nonce, nonce);
  // Positively: the row must carry no consumed_at at all, so the conditional
  // burn (`is("consumed_at", null)`) can match it. Asserting `undefined` on a
  // key the function never sets could not fail.
  assert.ok(!("consumed_at" in row), "a nonce is born with nothing in the consumed column");
  // 60 minutes: longer than the 30-minute Unipile link, so a broker who spends
  // half an hour finding their 2FA device still completes.
  assert.equal(row.expires_at, new Date(1_000_000 + 60 * 60_000).toISOString());
});

test("a minted nonce is long and unguessable, and never repeats", async () => {
  const db = fakeDb();
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) seen.add(await mintConnectNonce(db, TENANT, "gmail"));
  assert.equal(seen.size, 50);
  for (const n of seen) {
    assert.ok(n.length >= 40, `too short: ${n}`);
    assert.match(n, /^[A-Za-z0-9_-]+$/, "base64url, so it survives a query string intact");
  }
});

test("consuming a nonce burns it in the same statement that reads it", async () => {
  // A read-then-write would be a race, and the race is the vulnerability: two
  // concurrent callbacks would both see `consumed_at is null` and both bind.
  // The fixture carries `consumed_at` and `expires_at` so the fake can APPLY
  // those filters. Without them the fake records the filter and matches
  // anything, which is how `.gt("expires_at", new Date(0))` — every nonce valid
  // forever — used to be green.
  const NONCE = "x".repeat(43);
  const now = new Date("2026-07-26T10:00:00.000Z");
  const db = fakeDb({
    data: {
      tenant_id: TENANT,
      provider: "gmail",
      nonce: NONCE,
      consumed_at: null,
      expires_at: "2026-07-26T10:15:00.000Z",
    },
  });
  const got = await consumeConnectNonce(db, NONCE, now);

  assert.deepEqual(got, { tenantId: TENANT, provider: "gmail" });
  const call = db.calls[0];
  assert.equal(call.op, "update");
  assert.deepEqual(call.payload, { consumed_at: now.toISOString() });
  const filters = call.filters.map(([m, col]) => `${m}:${col}`);
  assert.ok(filters.includes("eq:nonce"), "matched on the nonce");
  assert.ok(filters.includes("is:consumed_at"), "only if not already consumed — this is the burn");
  assert.ok(filters.includes("gt:expires_at"), "only if not expired");
});

test("an expired nonce does not resolve, and neither does an already-burned one", async () => {
  /*
   * The behavioural half. The test above proves the three filters are SENT;
   * these prove they are applied to something. With a fake that recorded
   * filters and matched anything, widening `.gt("expires_at", now)` to
   * `new Date(0)` — every nonce valid forever — changed no test.
   */
  const NONCE = "z".repeat(43);
  const row = (over: Record<string, unknown>) => ({
    tenant_id: TENANT, provider: "gmail", nonce: NONCE,
    consumed_at: null, expires_at: "2026-07-26T10:15:00.000Z", ...over,
  });
  const past = new Date("2026-07-26T11:00:00.000Z"); // after expires_at

  await assert.rejects(
    () => consumeConnectNonce(fakeDb({ data: row({}) }), NONCE, past),
    ConnectStateInvalid,
    "an expired nonce must not authorise a bind",
  );
  await assert.rejects(
    () => consumeConnectNonce(
      fakeDb({ data: row({ consumed_at: "2026-07-26T09:00:00.000Z" }) }),
      NONCE,
      new Date("2026-07-26T10:00:00.000Z"),
    ),
    ConnectStateInvalid,
    "single-use means the second caller loses",
  );
  await assert.rejects(
    () => consumeConnectNonce(fakeDb({ data: row({}) }), "w".repeat(43), new Date("2026-07-26T10:00:00.000Z")),
    ConnectStateInvalid,
    "a different nonce must not match this row",
  );
});

test("a nonce that is unknown, already burned, or expired gets one identical answer", async () => {
  // All three return no row from that conditional update. Telling a stranger
  // which of the three it was is a probing oracle over other desks' nonces.
  const db = fakeDb({ data: null });
  await assert.rejects(() => consumeConnectNonce(db, "y".repeat(43)), ConnectStateInvalid);
  await assert.rejects(
    () => consumeConnectNonce(db, "y".repeat(43)),
    /unknown, already used, or expired/,
  );
});

test("a malformed nonce is refused before it reaches the database", async () => {
  const db = fakeDb({ data: { tenant_id: TENANT, provider: "gmail" } });
  for (const bad of ["", "short", "z".repeat(1000)]) {
    await assert.rejects(() => consumeConnectNonce(db, bad), ConnectStateInvalid, bad);
  }
  assert.equal(db.calls.length, 0, "no query was issued for junk input");
});

test("a nonce row naming a provider we do not support is refused", async () => {
  // Defence against a hand-edited row: the provider decides which channel the
  // account is written as, so an unknown one must not reach PROVIDER_MAP.
  const db = fakeDb({ data: { tenant_id: TENANT, provider: "myspace" } });
  await assert.rejects(() => consumeConnectNonce(db, "q".repeat(43)), /unknown provider/);
});

test("a database failure while consuming is not reported as a bad nonce", async () => {
  // The callback maps ConnectStateInvalid to 401 and everything else to 500. An
  // outage that reads as a forgery attempt is an outage nobody diagnoses.
  const db = fakeDb({ error: { message: "connection refused" } });
  await assert.rejects(async () => {
    try {
      await consumeConnectNonce(db, "w".repeat(43));
    } catch (e) {
      assert.ok(!(e instanceof ConnectStateInvalid), "must not masquerade as a rejected nonce");
      throw e;
    }
  });
});

/* ── notify parsing ──────────────────────────────────────────────────────── */

test("the callback payload carries no tenant — only the nonce can say", () => {
  // The regression this locks: a notify body claiming a tenant_id must have no
  // route into the insert. If `tenant_id` ever appears on NotifyPayload, this
  // fails and the reviewer has to justify it.
  const parsed = parseNotify(
    { account_id: "acc-1", status: "CREATION_SUCCESS", tenant_id: OTHER },
    "the-nonce",
  );
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed).sort(), ["accountId", "state", "status"]);
  assert.equal(parsed.state, "the-nonce");
});

test("the nonce is taken from the URL only, never from the body", () => {
  // `name` used to be a fallback. The body is fully attacker-controlled and the
  // Unipile account name is visible in their dashboard — neither is a place a
  // single-use credential may arrive from.
  assert.equal(parseNotify({ account_id: "a", name: "body-nonce" }, null)?.state, null);
  assert.equal(parseNotify({ account_id: "a", state: "body-nonce" }, null)?.state, null);
  assert.equal(parseNotify({ account_id: "a" }, "url-nonce")?.state, "url-nonce");
});

test("no account id means no connection", () => {
  assert.equal(parseNotify({ status: "CREATION_SUCCESS" }, "s"), null);
  assert.equal(parseNotify({ account_id: "" }, "s"), null);
  assert.equal(parseNotify({ account_id: 42 }, "s"), null);
  assert.equal(parseNotify(null, "s"), null);
  assert.equal(parseNotify("not-an-object", "s"), null);
});

test("camelCase and snake_case account ids are both accepted; status defaults loudly", () => {
  assert.equal(parseNotify({ accountId: "a" }, null)?.accountId, "a");
  assert.equal(parseNotify({ account_id: "a" }, null)?.status, "UNKNOWN");
  assert.equal(
    parseNotify({ account_id: "a", event: "CREATION_SUCCESS" }, null)?.status,
    "CREATION_SUCCESS",
  );
});

/* ── success vocabulary ──────────────────────────────────────────────────── */

test("only a recognised success creates an account", () => {
  for (const ok of ["CREATION_SUCCESS", "creation_success", "RECONNECTED", "OK", "SYNC_SUCCESS"]) {
    assert.equal(isSuccess(ok), true, ok);
  }
  for (const no of [
    "UNKNOWN",
    "",
    "CREATION_FAILED",
    "ERROR",
    "CREDENTIALS", // Unipile's "needs re-auth" state — not a connection
    "DISCONNECTED",
    "DELETED",
    "LINK_EXPIRED",
    // The substring trap: a failure that mentions success must still fail.
    "CREATION_FAILED_AFTER_SUCCESSFUL_AUTH",
  ]) {
    assert.equal(isSuccess(no), false, no);
  }
});

/* ── bind decision ───────────────────────────────────────────────────────── */

test("an account already bound to another tenant is never reassigned", () => {
  // (provider, provider_account_id) is unique GLOBALLY and lib/ingest/store.ts
  // resolves the owning tenant from it, so flipping tenant_id here would
  // redirect a live mailbox to another desk.
  assert.deepEqual(decideBind({ tenant_id: OTHER, status: "active" }, TENANT), {
    action: "conflict",
  });
  assert.deepEqual(decideBind({ tenant_id: OTHER, status: "revoked" }, TENANT), {
    action: "conflict",
  });
});

test("a revoked row is frozen here too — a late callback cannot undo a disconnect", () => {
  /*
   * This case used to assert `reactivate`, on the reasoning that a row left
   * revoked makes ingest's lookup miss and the broker watches a connected
   * mailbox deliver nothing. That reasoning was about a mailbox the desk still
   * wanted. `revoked` is only ever written by a human pressing Disconnect.
   *
   * The sequence that changed my mind: broker clicks Connect, gives up, clicks
   * Disconnect, and Unipile's notify lands afterwards. `reactivate` put the
   * mailbox back to `active`, so ingest attributed its mail again and
   * `outreach/send` could pick it as a SENDING account. The last human act was
   * Disconnect; the callback replayed an earlier one. The status webhook was
   * already hardened for exactly this shape — the callback was the door left
   * un-frozen.
   *
   * Reconnecting still works: it goes through /connect, which mints a fresh
   * nonce, and the collision is reported rather than silently resolved.
   */
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "revoked" }, TENANT), {
    action: "conflict",
  });
  // A non-revoked inactive row — e.g. needs_reconnect — still revives.
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "needs_reconnect" }, TENANT), {
    action: "reactivate",
  });
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "active" }, TENANT), { action: "noop" });
  assert.deepEqual(decideBind(null, TENANT), { action: "insert" });
});

/* ── the row that gets written ───────────────────────────────────────────── */

test("the stored row says provider 'unipile' and a schema channel — never the sign-in name", () => {
  // lib/ingest/store.ts filters `.eq("provider","unipile")` and the channel
  // column's vocabulary is email|whatsapp|telegram. Writing "gmail" into either
  // is a silent, total ingestion failure — and it typechecks, which is why this
  // asserts the built row rather than the map it comes from.
  const allowed = new Set(["email", "whatsapp", "telegram"]); // 0002 column comment
  for (const p of PROVIDERS) {
    const row = buildAccountRow(TENANT, p, "acc-9");
    assert.equal(row.provider, "unipile", `${p} must store the integration, not the sign-in`);
    assert.ok(allowed.has(row.channel), `${p} → unknown channel ${row.channel}`);
    assert.equal(row.tenant_id, TENANT);
    assert.equal(row.provider_account_id, "acc-9");
    assert.equal(row.status, "active");
    // The UI tells Gmail from Outlook by this and nothing else: both are `email`.
    assert.equal(row.identity.hosted_provider, p);
  }
  assert.equal(buildAccountRow(TENANT, "gmail", "a").channel, "email");
  assert.equal(buildAccountRow(TENANT, "outlook", "a").channel, "email");
  assert.equal(buildAccountRow(TENANT, "whatsapp", "a").channel, "whatsapp");
  assert.equal(buildAccountRow(TENANT, "telegram", "a").channel, "telegram");
});

test("the ingest resolver still keys on the pair this row writes", () => {
  // Cross-file contract. If either side moves, the connection silently stops
  // resolving and every message lands unassigned.
  const store = readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8");
  assert.match(store, /\.eq\("provider", "unipile"\)/);
  assert.match(store, /\.eq\("provider_account_id", normalized\.providerAccountId\)/);
});

/* ── revoke ──────────────────────────────────────────────────────────────── */

test("revoking is scoped to the owning tenant, and revokes rather than deletes", async () => {
  // Service role bypasses RLS, so this `.eq("tenant_id", …)` is the ONLY thing
  // between the disconnect button and a cross-tenant revoke primitive.
  const db = fakeDb({ data: { id: "row-1", tenant_id: TENANT, provider_account_id: "acc-1" } });
  const got = await revokeAccount(db, "row-1", TENANT);

  // Only the SELECTED columns come back — `.select("id, provider_account_id")`.
  // Asserting the whole fixture was asserting a shape PostgREST never returns,
  // which is how narrowing that select to `.select("id")` stayed invisible.
  assert.deepEqual(got, { id: "row-1", provider_account_id: "acc-1" });
  const call = db.calls[0];
  assert.equal(call.table, "channel_accounts");
  assert.equal(call.op, "update");
  assert.deepEqual(call.payload, { status: "revoked" }, "never a delete: it anchors provenance");
  /*
   * BOTH filters must be present. NOT an exact, ordered array: PostgREST does
   * not care about filter order, and pinning it meant that swapping the two
   * `.eq` calls — an identical query — failed, while ADDING a correct third
   * filter (e.g. hardening with `.neq("status", "revoked")`, which is exactly
   * what the account route does) also failed. A test that fails on strictly
   * better code teaches people to delete the test.
   *
   * What actually matters is that neither filter goes missing: service role
   * bypasses RLS, so `.eq("tenant_id", …)` is the only thing between the
   * disconnect button and a cross-tenant revoke primitive.
   */
  const present = call.filters.map(([m, col, val]) => `${m}:${col}=${String(val)}`);
  assert.ok(present.includes(`eq:id=row-1`), `missing the row filter: ${present.join(", ")}`);
  assert.ok(
    present.includes(`eq:tenant_id=${TENANT}`),
    `missing the tenant scope — that omission IS the vulnerability: ${present.join(", ")}`,
  );
});

test("revoking somebody else's id is a miss, not a silent success", async () => {
  /*
   * This passed `data: null`, so the function returned null for EVERY argument
   * and the test asserted only that revokeAccount does not throw. Its name is a
   * claim about tenant scoping; the fixture could not express one.
   *
   * The row EXISTS and belongs to TENANT. OTHER asking for it must still miss —
   * which is a statement about the `.eq("tenant_id", …)` filter, and fails if
   * that filter is dropped.
   */
  const row = { id: "row-1", tenant_id: TENANT, provider_account_id: "acc-1" };
  assert.equal(await revokeAccount(fakeDb({ data: row }), "row-1", OTHER), null,
    "service role bypasses RLS — this filter is the only thing between Disconnect and a cross-tenant revoke");
  // …and the owner still succeeds, so "always null" cannot pass this test.
  // `provider_account_id` must be among the returned columns: app/api/accounts
  // gates `deleteUnipileAccount` on it, so losing it means Disconnect never
  // tells Unipile to stop sending — webhooks keep arriving and the broker keeps
  // being billed, with the UI reporting success.
  const owned = await revokeAccount(fakeDb({ data: row }), "row-1", TENANT);
  assert.deepEqual(owned, { id: "row-1", provider_account_id: "acc-1" });
});

/* ── provider table and configuration ────────────────────────────────────── */

test("every provider maps to a channel the schema allows", () => {
  const allowed = new Set(["email", "whatsapp", "telegram"]);
  for (const p of PROVIDERS) {
    const m = PROVIDER_MAP[p];
    assert.ok(m, `no mapping for ${p}`);
    assert.ok(allowed.has(m.channel), `${p} → unknown channel ${m.channel}`);
    // Pinned exactly, not "non-empty": these are Unipile's enum values and a
    // typo means every hosted-auth request 400s at the vendor.
    assert.match(m.unipile, /^[A-Z]+$/, `${p} unipile enum looks wrong: ${m.unipile}`);
    assert.ok(m.label.length > 0);
  }
  assert.deepEqual(
    PROVIDERS.map((p) => PROVIDER_MAP[p].unipile),
    ["GOOGLE", "OUTLOOK", "WHATSAPP", "TELEGRAM"],
  );
  assert.equal(Object.keys(PROVIDER_MAP).length, PROVIDERS.length);
});

test("isProvider refuses anything not in the table", () => {
  assert.equal(isProvider("gmail"), true);
  for (const v of ["GMAIL", "linkedin", "", null, undefined, 1, {}]) {
    assert.equal(isProvider(v), false, String(v));
  }
});

test("every Unipile call site resolves the same base URL", () => {
  // Unipile issues a per-account DSN. When only the connect path honoured it,
  // setting the variable fixed connecting and left sending pointed elsewhere.
  const prev = process.env.UNIPILE_DSN;
  try {
    delete process.env.UNIPILE_DSN;
    assert.equal(unipileBase(), "https://api.unipile.com/v1");
    process.env.UNIPILE_DSN = "https://api8.unipile.com:13443/api/v1/";
    assert.equal(unipileBase(), "https://api8.unipile.com:13443/api/v1", "trailing slash trimmed");
  } finally {
    if (prev === undefined) delete process.env.UNIPILE_DSN;
    else process.env.UNIPILE_DSN = prev;
  }

  for (const f of ["../lib/outreach/send.ts", "../lib/backfill/unipile-history.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.match(src, /unipileBase\(\)/, `${f} must not hardcode the Unipile host`);
    assert.doesNotMatch(src, /"https:\/\/api\.unipile\.com/, `${f} still hardcodes the host`);
  }
});

test("the WhatsApp gate: X55.3 flipped the default ON; the env override and the own-channel wall stand", () => {
  // The connect page still carries the original caution copy from the
  // 2026-07-26 gate ("read-and-draft only — never send from it"). X55.3 is
  // the later product decision (X42.12 wins over X25.3): WhatsApp-primary is
  // real in the product lane. Rewriting that copy is a product decision of
  // its own — named here so the copy and the flag are never mistaken for one
  // mechanism again.
  const view = readFileSync(new URL("../components/ConnectView.tsx", import.meta.url), "utf8");
  assert.match(view, /read-and-draft only/);
  assert.match(view, /never send from it/);

  const { waOutboundEnabled, resolveTarget } = require("../lib/outreach/send") as
    typeof import("../lib/outreach/send");
  assert.equal(waOutboundEnabled(), true, "X55.3: the default flipped ON (X42.12 wins over X25.3)");
  const prevFlag = process.env.WHATSAPP_OUTBOUND_ENABLED;
  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  try {
    assert.equal(waOutboundEnabled(), false, "the deliberate env override still gates — a Vercel var, not a redeploy");
  } finally {
    if (prevFlag === undefined) delete process.env.WHATSAPP_OUTBOUND_ENABLED;
    else process.env.WHATSAPP_OUTBOUND_ENABLED = prevFlag;
  }

  const accounts = [{ provider_account_id: "wa-1", channel: "whatsapp" }];
  assert.equal(
    resolveTarget({ channel_ids: { wa: ["+15550001"] } }, accounts),
    null,
    "an untyped number is never picked, flag either way — WhatsApp sends to re-classified MOBILES only (X24.1/X42.33e)",
  );
  // And the account must match the channel: an email through a WhatsApp account
  // id is the mismatch that made the promise false in the first place — the
  // own-channel wall is unchanged by the flip.
  assert.equal(resolveTarget({ channel_ids: { email: ["ops@owner.com"] } }, accounts), null);
  assert.deepEqual(
    resolveTarget({ channel_ids: { email: ["ops@owner.com"] } }, [
      { provider_account_id: "wa-1", channel: "whatsapp" },
      { provider_account_id: "em-1", channel: "email" },
    ]),
    { account_id: "em-1", to: "ops@owner.com", via: "email" },
  );
});

/* ── the grants this feature depends on ──────────────────────────────────── */

test("channel_accounts is not writable by a tenant JWT, and the fix is in the apply path", () => {
  // 0028. The connection page is the first thing that makes this table matter,
  // and PostgREST is a parallel door onto it: a tenant able to INSERT here can
  // pre-claim the account id a rival is about to connect and inherit their mail.
  const sql = readFileSync(
    new URL("../supabase/migrations/0028_channel_accounts_hardening.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /revoke insert, update, delete on channel_accounts from anon, authenticated/i);
  assert.match(sql, /revoke all on ingested_events from anon, authenticated/i);
  assert.match(sql, /create policy tenant_read on channel_accounts\s+for select/i);

  // A migration file is not an applied migration. These two artifacts are what
  // carry it to a real database, and a text lint that stops at the file would
  // stay green against a database where none of it landed.
  const verify = readFileSync(new URL("../supabase/verify-applied.sql", import.meta.url), "utf8");
  for (const t of ["channel_accounts", "ingested_events", "connect_nonces"]) {
    assert.match(verify, new RegExp(`'${t}'`), `verify-applied.sql does not check ${t}`);
  }
  // The subtle one, and it was broken while an earlier version of this test was
  // green: has_table_privilege RAISES on a missing relation instead of
  // returning false, so without a to_regclass guard the privilege query aborted
  // whenever 0029 had not landed — reporting nothing about ANY table, in
  // precisely the un-applied state it exists to detect.
  const builder = readFileSync(new URL("../tools/build-apply-file.sh", import.meta.url), "utf8");
  const builderSql = builder;

  /*
   * The PROPERTY, not the spelling. The first version of this check matched the
   * literal `where to_regclass(...) is not null\n and (has_table_privilege`,
   * and went red when the guard was rewritten to an order-independent `case
   * when` — which is strictly better, because `and` does not guarantee
   * evaluation order in Postgres and the old form could still abort. A test
   * that pins one correct spelling punishes the next correct spelling.
   *
   * What must hold, in both files: no has_table_privilege call is reachable
   * without a to_regclass guard in the same statement.
   */
  for (const [label, sql] of [["verify-applied.sql", verify], ["build-apply-file.sh", builderSql]] as const) {
    for (const stmt of sql.split(";")) {
      if (!stmt.includes("has_table_privilege")) continue;
      assert.ok(
        stmt.includes("to_regclass"),
        `${label}: has_table_privilege must be guarded by to_regclass in the same statement, ` +
          "or it RAISES on a missing relation and reports nothing about ANY table — in precisely " +
          `the un-applied state it exists to detect. Unguarded statement: ${stmt.trim().slice(0, 160)}`,
      );
    }
  }
  assert.match(verify, /\('0029','table','connect_nonces'\)/, "0029's table must be in `expected`");

  /*
   * The PROPERTY, not the implementation: whatever the script's default resolves
   * to must be exactly the era its verification block asserts. The era moved to
   * 0046+ (2026-07-29): the consolidated file assumed the 0001-era baseline and
   * rolled the whole paste back where that assumption was wrong — the
   * "migrates each time" defect. So: the default's minimum is 0046, and the
   * verification block asserts nothing from the trimmed era.
   */
  const defaultLine = /^MIGRATIONS=\$\{@:-(.*)\}$/m.exec(builder);
  assert.ok(defaultLine, "build-apply-file.sh has no MIGRATIONS default");
  const resolved = execFileSync("bash", ["-c", `echo ${defaultLine[1]}`], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
  const nums = resolved.trim().split(/\s+/).filter(Boolean);
  assert.ok(nums.length > 0, "the default migration set is empty");
  assert.ok(nums.every((n) => Number(n) > 113),
    `the default set resolves to "${resolved.trim()}" — the applied baseline is 0113 (moved 0085→0113 on ` +
    "2026-08-13: 0086-0113 verified APPLIED in prod by direct probes, and Artem's rule is the pending file carries " +
    "only really-pending chunks), and pre-baseline migrations re-paste assumptions that abort the whole transaction");
  const verifySection = builder.slice(builder.indexOf("============ verification"));
  assert.ok(!/market_cells/.test(verifySection),
    "the verification block must not assert the trimmed era (the pre-flight NAMED notice excepted — it warns, never aborts)");
});

test("connect_nonces is service-role only", () => {
  const sql = readFileSync(
    new URL("../supabase/migrations/0029_connect_nonces.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /create table if not exists connect_nonces/i);
  assert.match(sql, /alter table connect_nonces enable row level security/i);
  // `revoke all`, the repo idiom for a service-role-only table (0010, audit_log).
  assert.match(sql, /revoke all on connect_nonces from anon, authenticated/i);
  // No policy: RLS-on with no policy default-denies every command for every
  // non-bypass role, which is exactly the reach this table should have.
  assert.doesNotMatch(sql, /create policy .* on connect_nonces/i);
});

/* ── the route layer ─────────────────────────────────────────────────────────
 *
 * These read source text, which is a weaker instrument than executing the
 * handler — and they exist because the alternative was zero coverage of the
 * three most dangerous lines in the feature. An adversarial pass named each of
 * the one-line sabotages below and confirmed the suite stayed green through
 * all of them. A text assertion that catches a deletion is worth more than an
 * elegant one that catches nothing.
 *
 * If these become brittle, replace them with handler tests. Do not delete them.
 */

const routeSrc = (p: string) => readFileSync(new URL(`../app/api/accounts/${p}`, import.meta.url), "utf8");

/**
 * The handler body only. Ordering assertions below must not match the import
 * list at the top of the file — it is alphabetical, so `buildAccountRow` sorts
 * above `fetchUnipileAccount` there and every order check would pass for the
 * wrong reason. Caught by these tests failing on correct code.
 */
const handler = (p: string) => {
  const src = routeSrc(p);
  const i = src.indexOf("export async function POST");
  assert.ok(i > 0, `${p} has no POST handler`);
  return src.slice(i);
};

test("the callback verifies the account with Unipile before it stores it", () => {
  // Sabotage this and a nonce-holder binds any string — including the literal
  // "unknown" that lib/unipile.ts falls back to for unrecognised payloads,
  // which would quietly capture real inbound traffic.
  const src = routeSrc("callback/route.ts");
  assert.match(src, /account = await fetchUnipileAccount\(notify\.accountId\)/);
  assert.match(src, /if \(!account\) \{/, "a 404 from Unipile must stop the write");
  // Order matters as much as presence: the verification must sit above the insert.
  const body = handler("callback/route.ts");
  assert.ok(
    body.indexOf("fetchUnipileAccount") < body.indexOf("buildAccountRow"),
    "the account must be verified before the row is built",
  );
});

test("the callback burns the nonce before it calls out, and gives it back if we fail", () => {
  const src = handler("callback/route.ts");
  assert.ok(
    src.indexOf("consumeConnectNonce") < src.indexOf("fetchUnipileAccount"),
    "an unauthorised caller must not be able to make us issue Unipile requests",
  );
  // …but a 15-second vendor timeout must not destroy a connection the broker
  // completed: without the release, every retry 401s on the spent nonce.
  assert.match(src, /releaseConnectNonce\(db, notify\.state\)/);
  // And a non-success notify must not spend the nonce the real success needs.
  assert.ok(
    src.indexOf("if (!isSuccess(notify.status))") < src.indexOf("consumeConnectNonce"),
    "isSuccess is checked before the nonce is touched",
  );
});

test("the reactivate branch stays scoped to the tenant that asked", () => {
  const src = routeSrc("callback/route.ts");
  const branch = src.slice(src.indexOf('decision.action === "reactivate"'));
  assert.match(branch, /\.eq\("tenant_id", tenantId\)/, "reviving another tenant's row is the whole risk");
  assert.match(branch, /if \(!data\) throw new Error\("reactivate matched no row"\)/,
    "a zero-row update must not report a connection that did not happen");
});

test("the connect route refuses to take its origin from a header", () => {
  // `req.nextUrl.origin` derives from X-Forwarded-Host. Trusting it lets a
  // caller point notify_url at their own server and be handed the nonce, and
  // turns success_redirect_url into an open redirect.
  const src = routeSrc("connect/route.ts");
  assert.match(src, /const origin = process\.env\.APP_ORIGIN;/);
  assert.doesNotMatch(src, /APP_ORIGIN \?\?/, "APP_ORIGIN is required, never a fallback");
  // The identifier appears in the comment that explains why it is not used;
  // what must not exist is an assignment from it.
  assert.doesNotMatch(src, /=\s*(process\.env\.APP_ORIGIN\s*\?\?\s*)?req\.nextUrl\.origin/,
    "the request origin must not reach the link");
  assert.match(src, /status: 503/, "missing config fails closed and loudly");
});

test("the public callback never returns a database message to a stranger", () => {
  const src = routeSrc("callback/route.ts");
  // A Postgres message names constraints and columns, and this endpoint is
  // unauthenticated. Every error path returns a fixed string.
  assert.doesNotMatch(src, /error: (readErr|error)\.message/);
  assert.match(src, /const REJECTED = \{ error: "not authorised" \}/);
  assert.doesNotMatch(routeSrc("route.ts"), /error: \(e as Error\)\.message/);
});

test("a Unipile host that cannot be reached names the variable, not 'fetch failed'", async () => {
  // Node reports every outbound connection failure as the bare string "fetch
  // failed" — no host, no port, no cause. Surfaced on the Connect button that
  // is indistinguishable from a bug in our own code, and it cost real setup
  // time on the first live connection.
  const prev = process.env.UNIPILE_DSN;
  const prevKey = process.env.UNIPILE_API_KEY;
  try {
    process.env.UNIPILE_API_KEY = "test-key";

    // A bare host:port, exactly as Unipile's dashboard displays it.
    process.env.UNIPILE_DSN = "api8.unipile.com:13443/api/v1";
    assert.throws(() => unipileBase(), /UNIPILE_DSN must include the scheme/);

    // A well-formed but dead host must still name the variable.
    process.env.UNIPILE_DSN = "https://localhost:1/api/v1";
    await assert.rejects(
      () =>
        createHostedAuthLink({
          provider: "gmail",
          state: "n".repeat(43),
          notifyUrl: "https://example.test/api/accounts/callback",
          successRedirect: "https://example.test/connect",
          failureRedirect: "https://example.test/connect",
        }),
      (e: Error) => {
        assert.equal(e.name, "UnipileMisconfigured");
        assert.match(e.message, /could not reach Unipile at localhost:1/);
        assert.match(e.message, /check UNIPILE_DSN/);
        assert.doesNotMatch(e.message, /test-key/, "never put the API key in an error");
        return true;
      },
    );
  } finally {
    if (prev === undefined) delete process.env.UNIPILE_DSN;
    else process.env.UNIPILE_DSN = prev;
    if (prevKey === undefined) delete process.env.UNIPILE_API_KEY;
    else process.env.UNIPILE_API_KEY = prevKey;
  }
});

test("the connect page states the market deal in the same words tenants sign", () => {
  /*
   * Market-Execution-SOW X8.1. This page is where a broker decides to attach
   * the mailbox their business runs on, and X1.7 makes that act the entitlement
   * to the market view — so it is a consent surface, not marketing.
   *
   * It must not paraphrase the ladder. The page said "the vessel becomes a
   * class ... nothing publishes until three desks have seen it", which was true
   * under the two-plane model and is the OPPOSITE of the approved direction:
   * vessel and cargo identity stay intact, and contributor anonymity is the only
   * retained secrecy. A consent record is worth nothing if the page that led to
   * it described a different bargain.
   */
  const view = readFileSync(new URL("../components/ConnectView.tsx", import.meta.url), "utf8");
  assert.match(view, /MARKET_TERMS_SUMMARY/, "quote the canonical sentence, do not restate it");
  assert.match(view, /from "@\/lib\/market\/terms"/);

  // The superseded promises must not come back.
  assert.doesNotMatch(view, /vessel becomes a class/i);
  assert.doesNotMatch(view, /three separate desks/i);
  assert.doesNotMatch(view, /anonymised first/i);
});

test("a whitespace-padded API key is trimmed, and a blank one is 'not configured'", async () => {
  // Unipile answers a padded key with `missing_credentials`, which reads as
  // "you sent no key" rather than "your key has a newline on it" — a value
  // pasted into a dashboard field carries one more often than not. And `!apiKey`
  // is false for " ", so a whitespace-only value used to be SENT rather than
  // refused. Both cost real time on the first live connection.
  const prevKey = process.env.UNIPILE_API_KEY;
  const prevDsn = process.env.UNIPILE_DSN;
  try {
    process.env.UNIPILE_DSN = "https://localhost:1/api/v1";
    for (const blank of ["", "   ", "\n"]) {
      process.env.UNIPILE_API_KEY = blank;
      await assert.rejects(
        () =>
          createHostedAuthLink({
            provider: "gmail",
            state: "n".repeat(43),
            notifyUrl: "https://example.test/cb",
            successRedirect: "https://example.test/connect",
            failureRedirect: "https://example.test/connect",
          }),
        (e: Error) => {
          assert.equal(e.name, "UnipileNotConfigured", `blank ${JSON.stringify(blank)} must not be sent`);
          return true;
        },
      );
    }

    // A key that is only quotes is no key at all.
    process.env.UNIPILE_API_KEY = '""';
    await assert.rejects(
      () =>
        createHostedAuthLink({
          provider: "gmail", state: "n".repeat(43), notifyUrl: "https://example.test/cb",
          successRedirect: "https://example.test/connect", failureRedirect: "https://example.test/connect",
        }),
      (e: Error) => (assert.equal(e.name, "UnipileNotConfigured"), true),
    );

    // Quoted and padded keys both get past the guard — unwrapped — and then fail
    // on the connection rather than on the credential. `"abc"` and `'abc'` look
    // right in a dashboard field and are wrong on the wire, and Unipile answers
    // both with `missing_credentials`, which reads as "you sent no key" and
    // sends an operator to check a variable that is set and looks correct.
    for (const wrapped of ['"a-real-looking-key"', "'a-real-looking-key'", "  a-real-looking-key\n"]) {
      process.env.UNIPILE_API_KEY = wrapped;
      await assert.rejects(
        () =>
          createHostedAuthLink({
            provider: "gmail", state: "n".repeat(43), notifyUrl: "https://example.test/cb",
            successRedirect: "https://example.test/connect", failureRedirect: "https://example.test/connect",
          }),
        (e: Error) => (assert.equal(e.name, "UnipileMisconfigured", wrapped), true),
      );
    }

    process.env.UNIPILE_API_KEY = "  a-real-looking-key\n";
    await assert.rejects(
      () =>
        createHostedAuthLink({
          provider: "gmail",
          state: "n".repeat(43),
          notifyUrl: "https://example.test/cb",
          successRedirect: "https://example.test/connect",
          failureRedirect: "https://example.test/connect",
        }),
      /could not reach Unipile/,
    );
  } finally {
    if (prevKey === undefined) delete process.env.UNIPILE_API_KEY;
    else process.env.UNIPILE_API_KEY = prevKey;
    if (prevDsn === undefined) delete process.env.UNIPILE_DSN;
    else process.env.UNIPILE_DSN = prevDsn;
  }
});

test("the connected mailbox's own address is stored — the echo-chamber guard needs it", () => {
  /*
   * THE defect this session shipped and did not notice for a day.
   *
   * `lib/ingest/store.ts` sets `is_own_origin` by matching a message's sender
   * against `channel_accounts.identity.{emails,handles}`. Nothing ever wrote
   * those keys, so the list was permanently empty and the guard collapsed to
   * `direction === "outbound"` — which is never true for EMAIL, because
   * `lib/unipile.ts` reads the chat-shaped `is_sender`/`from_me`/`direction`
   * and Unipile's mail events carry `from_attendee`/`folders` instead.
   *
   * `is_own_origin = false` is the SOLE gate on lib/market/release.ts and
   * lib/pipeline/anonymize.ts. So every email a broker SENT from a connected
   * mailbox was released to every rival firm on the shared plane with vessel
   * and cargo identity intact, and fed back to the desk as corroboration of its
   * own bid. It fires on the first mailbox connected — no attacker needed.
   */
  const row = buildAccountRow(TENANT, "gmail", "acc-1", {
    emails: ["broker@navore-customer.com"],
    handles: [],
  });
  assert.deepEqual(row.identity.emails, ["broker@navore-customer.com"]);
  assert.ok("handles" in row.identity, "store.ts reads both keys");

  // The shape store.ts actually destructures.
  const identity = row.identity as { emails?: string[]; handles?: string[] };
  const ownIds = [...(identity.emails ?? []), ...(identity.handles ?? [])].map((s) => s.toLowerCase());
  assert.ok(
    ownIds.includes("broker@navore-customer.com"),
    "a message from this address must be recognisable as the desk's own",
  );

  // And the fetch must actually harvest it, or the row above is written empty.
  const src = readFileSync(new URL("../lib/unipile-connect.ts", import.meta.url), "utf8");
  assert.match(src, /connection_params/, "the address comes from Unipile's account payload");
  assert.match(src, /emails\.add\(/);

  // A reconnect must MERGE, never replace — otherwise one reconnect silently
  // re-opens the echo chamber.
  const merged = mergeIdentity(
    { hosted_provider: "gmail", emails: ["old@desk.com"], handles: [] },
    { hosted_provider: "gmail", emails: ["new@desk.com"], handles: [] },
  );
  assert.deepEqual((merged.emails as string[]).sort(), ["new@desk.com", "old@desk.com"]);
});
