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

import {
  ConnectStateInvalid,
  PROVIDERS,
  PROVIDER_MAP,
  buildAccountRow,
  consumeConnectNonce,
  decideBind,
  isProvider,
  isSuccess,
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

function fakeDb(result: { data?: unknown; error?: { message: string; code?: string } } = {}) {
  const calls: Recorded[] = [];
  const client = {
    from(table: string) {
      const rec: Recorded = { table, op: "select", filters: [] };
      calls.push(rec);
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const m of ["eq", "is", "gt", "lt", "order", "limit", "select"]) {
        builder[m] = (a?: unknown, b?: unknown) => {
          if (m !== "select" && m !== "order" && m !== "limit") {
            rec.filters.push([m, String(a), b]);
          }
          return chain();
        };
      }
      builder.insert = (payload: unknown) => {
        rec.op = "insert";
        rec.payload = payload;
        return Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
      };
      builder.update = (payload: unknown) => {
        rec.op = "update";
        rec.payload = payload;
        return chain();
      };
      builder.maybeSingle = () =>
        Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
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
  const nonce = await mintConnectNonce(db, TENANT, "gmail", "user-1", 1_000_000);
  const row = db.calls[0].payload as Record<string, unknown>;

  assert.equal(db.calls[0].table, "connect_nonces");
  assert.equal(db.calls[0].op, "insert");
  assert.equal(row.tenant_id, TENANT);
  assert.equal(row.provider, "gmail");
  assert.equal(row.nonce, nonce);
  assert.equal(row.consumed_at, undefined, "a nonce is born unconsumed");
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
  const db = fakeDb({ data: { tenant_id: TENANT, provider: "gmail" } });
  const now = new Date("2026-07-26T10:00:00.000Z");
  const got = await consumeConnectNonce(db, "x".repeat(43), now);

  assert.deepEqual(got, { tenantId: TENANT, provider: "gmail" });
  const call = db.calls[0];
  assert.equal(call.op, "update");
  assert.deepEqual(call.payload, { consumed_at: now.toISOString() });
  const filters = call.filters.map(([m, col]) => `${m}:${col}`);
  assert.ok(filters.includes("eq:nonce"), "matched on the nonce");
  assert.ok(filters.includes("is:consumed_at"), "only if not already consumed — this is the burn");
  assert.ok(filters.includes("gt:expires_at"), "only if not expired");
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

test("reconnecting after a disconnect revives the row rather than leaving it revoked", () => {
  // Left as `revoked`, ingest's `.eq("status","active")` lookup misses, and the
  // broker watches a connected mailbox deliver nothing.
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "revoked" }, TENANT), {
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
  const db = fakeDb({ data: { id: "row-1", provider_account_id: "acc-1" } });
  const got = await revokeAccount(db, "row-1", TENANT);

  assert.deepEqual(got, { id: "row-1", provider_account_id: "acc-1" });
  const call = db.calls[0];
  assert.equal(call.table, "channel_accounts");
  assert.equal(call.op, "update");
  assert.deepEqual(call.payload, { status: "revoked" }, "never a delete: it anchors provenance");
  assert.deepEqual(
    call.filters,
    [
      ["eq", "id", "row-1"],
      ["eq", "tenant_id", TENANT],
    ],
    "both filters, in that order — dropping the tenant one is the whole vulnerability",
  );
});

test("revoking somebody else's id is a miss, not a silent success", async () => {
  const db = fakeDb({ data: null });
  assert.equal(await revokeAccount(db, "row-1", OTHER), null);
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

test("outbound WhatsApp is off, and the page's promise is why", () => {
  // ConnectView tells a broker, before the QR: "read-and-draft only — Navore
  // will never send from it". This is the code that makes that true.
  const { WHATSAPP_OUTBOUND_ENABLED, resolveTarget } = require("../lib/outreach/send") as
    typeof import("../lib/outreach/send");
  assert.equal(WHATSAPP_OUTBOUND_ENABLED, false);

  const accounts = [{ provider_account_id: "wa-1", channel: "whatsapp" }];
  assert.equal(
    resolveTarget({ channel_ids: { wa: ["+15550001"] } }, accounts),
    null,
    "a WhatsApp-only contact is skipped, not sent from a personal number",
  );
  // And the account must match the channel: an email through a WhatsApp account
  // id is the mismatch that made the promise false in the first place.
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
  const builder = readFileSync(new URL("../tools/build-apply-file.sh", import.meta.url), "utf8");
  assert.match(builder, /channel_accounts still tenant-writable/);
  assert.match(builder, /connect_nonces/);
});

test("connect_nonces is service-role only", () => {
  const sql = readFileSync(
    new URL("../supabase/migrations/0029_connect_nonces.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /create table if not exists connect_nonces/i);
  assert.match(sql, /alter table connect_nonces enable row level security/i);
  assert.match(sql, /revoke insert, update, delete on connect_nonces from anon, authenticated/i);
  // No policy: RLS-on with no policy default-denies every command for every
  // non-bypass role, which is exactly the reach this table should have.
  assert.doesNotMatch(sql, /create policy .* on connect_nonces/i);
});
