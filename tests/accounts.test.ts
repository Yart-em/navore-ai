/**
 * Account connection (SOW F1) — the state token, the notify parser, the bind
 * decision.
 *
 * All three exist for one reason: the hosted-auth callback is an unauthenticated
 * public endpoint that writes tenant-owned rows. Everything it is willing to
 * believe is tested here, and so is everything it must refuse.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

// Set before the import: the module reads the secret lazily inside functions, so
// this is belt and braces rather than load-order magic.
process.env.INGEST_WEBHOOK_SECRET ??= "test-webhook-secret";

import {
  ConnectStateInvalid,
  PROVIDERS,
  PROVIDER_MAP,
  UnipileNotConfigured,
  decideBind,
  isProvider,
  isSuccess,
  mintConnectState,
  parseNotify,
  verifyConnectState,
} from "../lib/unipile-connect";

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

// ── state token ────────────────────────────────────────────────────────────

test("a minted state round-trips to the tenant and provider it was minted for", () => {
  for (const p of PROVIDERS) {
    assert.deepEqual(verifyConnectState(mintConnectState(TENANT, p)), {
      tenantId: TENANT,
      provider: p,
    });
  }
});

test("swapping the tenant id in a valid state is rejected", () => {
  // The whole point of signing: this is the cross-tenant write attempt.
  const state = mintConnectState(TENANT, "gmail");
  const forged = state.replace(TENANT, OTHER);
  assert.notEqual(forged, state);
  assert.throws(() => verifyConnectState(forged), /bad signature/);
});

test("swapping the provider in a valid state is rejected", () => {
  const state = mintConnectState(TENANT, "gmail");
  assert.throws(() => verifyConnectState(state.replace(".gmail.", ".telegram.")), /bad signature/);
});

test("extending the expiry in a valid state is rejected", () => {
  const state = mintConnectState(TENANT, "gmail", 1_000_000);
  const [v, t, p, exp, mac] = state.split(".");
  assert.throws(
    () => verifyConnectState([v, t, p, String(Number(exp) + 86_400_000), mac].join(".")),
    /bad signature/,
  );
});

test("an expired state is rejected even though its signature is good", () => {
  const state = mintConnectState(TENANT, "gmail", 1_000_000);
  assert.deepEqual(verifyConnectState(state, 1_000_000), { tenantId: TENANT, provider: "gmail" });
  // 30 minutes is the TTL; one millisecond past it is dead.
  assert.throws(() => verifyConnectState(state, 1_000_000 + 30 * 60_000 + 1), /expired/);
});

test("malformed states are rejected rather than partially trusted", () => {
  const cases: [string, RegExp][] = [
    ["", /malformed/],
    ["v1.tenant.gmail.999", /malformed/],
    [`v1.${TENANT}.gmail.999.abc.extra`, /malformed/],
    [`v2.${TENANT}.gmail.999.abc`, /unknown version/],
    [`v1.${TENANT}.myspace.999.abc`, /unknown provider/],
  ];
  for (const [s, re] of cases) {
    assert.throws(() => verifyConnectState(s), re, `should have rejected: ${JSON.stringify(s)}`);
  }
});

test("a short signature is rejected, not thrown past by timingSafeEqual", () => {
  // timingSafeEqual throws TypeError on unequal lengths; that must surface as a
  // clean rejection, because an unhandled throw in the route is a 500 and a 500
  // is a different observable from a 401.
  const state = mintConnectState(TENANT, "gmail");
  const short = state.slice(0, state.lastIndexOf(".") + 4);
  const err = (() => {
    try {
      verifyConnectState(short);
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err instanceof ConnectStateInvalid, `expected ConnectStateInvalid, got ${err}`);
  assert.match((err as Error).message, /bad signature/);
});

test("the state HMAC is domain-separated from the raw ingest secret", () => {
  // Same secret gates the ingest webhook. Without the `connect-state:` prefix a
  // leaked ingest signature would be replayable as a connection authorisation.
  const body = `v1.${TENANT}.gmail.${Date.now() + 60_000}`;
  const raw = createHmac("sha256", process.env.INGEST_WEBHOOK_SECRET!).update(body).digest("hex");
  assert.throws(() => verifyConnectState(`${body}.${raw}`), /bad signature/);
});

test("a state minted under a different secret does not verify", () => {
  const state = mintConnectState(TENANT, "gmail");
  const prev = process.env.INGEST_WEBHOOK_SECRET;
  process.env.INGEST_WEBHOOK_SECRET = "a-different-secret";
  try {
    assert.throws(() => verifyConnectState(state), /bad signature/);
  } finally {
    process.env.INGEST_WEBHOOK_SECRET = prev;
  }
});

test("with no secret configured, minting fails closed instead of signing with undefined", () => {
  const prev = process.env.INGEST_WEBHOOK_SECRET;
  delete process.env.INGEST_WEBHOOK_SECRET;
  try {
    assert.throws(() => mintConnectState(TENANT, "gmail"), UnipileNotConfigured);
    assert.throws(() => verifyConnectState(`v1.${TENANT}.gmail.9999999999999.ab`), UnipileNotConfigured);
  } finally {
    process.env.INGEST_WEBHOOK_SECRET = prev;
  }
});

// ── notify parsing ─────────────────────────────────────────────────────────

test("the callback payload carries no tenant — only the signed state can say", () => {
  // The regression this locks: a notify body claiming a tenant_id must have no
  // route into the insert. If `tenant_id` ever appears on NotifyPayload, this
  // fails and the reviewer has to justify it.
  const parsed = parseNotify(
    { account_id: "acc-1", status: "CREATION_SUCCESS", tenant_id: OTHER },
    mintConnectState(TENANT, "gmail"),
  );
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed).sort(), ["accountId", "state", "status"]);
  assert.deepEqual(verifyConnectState(parsed.state!), { tenantId: TENANT, provider: "gmail" });
});

test("no account id means no connection", () => {
  assert.equal(parseNotify({ status: "CREATION_SUCCESS" }, "s"), null);
  assert.equal(parseNotify({ account_id: "" }, "s"), null);
  assert.equal(parseNotify({ account_id: 42 }, "s"), null);
  assert.equal(parseNotify(null, "s"), null);
  assert.equal(parseNotify("not-an-object", "s"), null);
});

test("the URL state wins over the echoed name, and the name is the fallback", () => {
  const url = parseNotify({ account_id: "a", name: "name-state" }, "url-state");
  assert.equal(url?.state, "url-state");
  const name = parseNotify({ account_id: "a", name: "name-state" }, null);
  assert.equal(name?.state, "name-state");
  assert.equal(parseNotify({ account_id: "a" }, null)?.state, null);
});

test("camelCase and snake_case account ids are both accepted; status defaults loudly", () => {
  assert.equal(parseNotify({ accountId: "a" }, null)?.accountId, "a");
  assert.equal(parseNotify({ account_id: "a" }, null)?.status, "UNKNOWN");
  assert.equal(parseNotify({ account_id: "a", event: "CREATION_SUCCESS" }, null)?.status, "CREATION_SUCCESS");
});

// ── success vocabulary ─────────────────────────────────────────────────────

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

// ── bind decision ──────────────────────────────────────────────────────────

test("an account already bound to another tenant is never reassigned", () => {
  // The failure this prevents: (provider, provider_account_id) is unique
  // GLOBALLY and lib/ingest/store.ts resolves the owning tenant from it, so
  // flipping tenant_id here would redirect a live mailbox to another desk.
  assert.deepEqual(decideBind({ tenant_id: OTHER, status: "active" }, TENANT), { action: "conflict" });
  assert.deepEqual(decideBind({ tenant_id: OTHER, status: "revoked" }, TENANT), { action: "conflict" });
});

test("reconnecting after a disconnect revives the row rather than leaving it revoked", () => {
  // Left as `revoked`, ingest's `.eq("status","active")` lookup misses, and the
  // broker watches a connected mailbox deliver nothing.
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "revoked" }, TENANT), { action: "reactivate" });
  assert.deepEqual(decideBind({ tenant_id: TENANT, status: "active" }, TENANT), { action: "noop" });
  assert.deepEqual(decideBind(null, TENANT), { action: "insert" });
});

// ── provider table ─────────────────────────────────────────────────────────

test("every provider maps to a channel the schema allows", () => {
  const allowed = new Set(["email", "whatsapp", "telegram"]); // 0002 column comment
  for (const p of PROVIDERS) {
    const m = PROVIDER_MAP[p];
    assert.ok(m, `no mapping for ${p}`);
    assert.ok(allowed.has(m.channel), `${p} → unknown channel ${m.channel}`);
    assert.ok(m.unipile.length > 0 && m.label.length > 0);
  }
  assert.equal(Object.keys(PROVIDER_MAP).length, PROVIDERS.length);
});

test("isProvider refuses anything not in the table", () => {
  assert.equal(isProvider("gmail"), true);
  for (const v of ["GMAIL", "linkedin", "", null, undefined, 1, {}]) {
    assert.equal(isProvider(v), false, String(v));
  }
});

// ── the row this all writes ────────────────────────────────────────────────

test("the callback stores provider 'unipile', because ingest resolves on it", () => {
  // lib/ingest/store.ts filters `.eq("provider","unipile")`. Storing "gmail"
  // there would make every inbound message unresolvable — a silent, total
  // ingestion failure that no test of this feature alone would catch.
  const src = readFileSync(new URL("../app/api/accounts/callback/route.ts", import.meta.url), "utf8");
  assert.match(src, /provider: "unipile"/);
  assert.match(
    readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8"),
    /\.eq\("provider", "unipile"\)/,
  );
});

test("channel_accounts is not writable by a tenant JWT", () => {
  // 0028. The connection page is the first thing that makes this table matter,
  // and PostgREST is a parallel door onto it: a tenant able to INSERT here can
  // pre-claim the account id a rival is about to connect.
  const sql = readFileSync(
    new URL("../supabase/migrations/0028_channel_accounts_hardening.sql", import.meta.url),
    "utf8",
  );
  for (const t of ["channel_accounts", "ingested_events"]) {
    assert.match(sql, new RegExp(`revoke insert, update, delete on ${t} from anon, authenticated`, "i"));
  }
  assert.match(sql, /create policy tenant_read on channel_accounts\s+for select/i);
});
