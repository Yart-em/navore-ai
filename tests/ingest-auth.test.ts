/**
 * Who may post an ingest event.
 *
 * The query-token path exists only because Unipile's webhook UI accepts a URL
 * and nothing else. That makes it a credential that WILL appear in request
 * logs, so every refusal below is load-bearing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { authorizeIngest, secretEquals } from "../lib/secret-compare";

const SECRET = "the-worker-secret-value-goes-here";
const TOKEN = "a-dedicated-ingest-token-at-least-32-chars";
const env = { secret: SECRET, token: TOKEN };

test("a correct header is accepted; a wrong one is not", () => {
  assert.deepEqual(authorizeIngest(SECRET, null, env), { ok: true, via: "header" });
  assert.deepEqual(authorizeIngest("nope", null, env), { ok: false, status: 401, error: "unauthorized" });
});

test("a correct query token is accepted when no header is sent", () => {
  assert.deepEqual(authorizeIngest(null, TOKEN, env), { ok: true, via: "query" });
  assert.deepEqual(authorizeIngest(null, "nope", env), { ok: false, status: 401, error: "unauthorized" });
  assert.deepEqual(authorizeIngest(null, null, env), { ok: false, status: 401, error: "unauthorized" });
});

test("a present-but-wrong header does not get a second guess at the query token", () => {
  // Otherwise one request probes two different secrets, and an attacker who
  // learns either one wins. The header, once offered, is the only thing checked.
  assert.deepEqual(authorizeIngest("wrong", TOKEN, env), {
    ok: false, status: 401, error: "unauthorized",
  });
});

test("an empty header is a header — it does not fall through to the token", () => {
  // `""` is not null. Treating it as absent would let a caller send an empty
  // header and still reach the query path.
  assert.deepEqual(authorizeIngest("", TOKEN, env), { ok: false, status: 401, error: "unauthorized" });
});

test("a short query token is refused, loudly, as misconfiguration", () => {
  // This credential lives in logs. A guessable one there is worse than having
  // no endpoint at all — and a 500 says "fix your config" where a 401 would
  // look identical to a wrong token and get debugged for an hour.
  const r = authorizeIngest(null, "short", { secret: SECRET, token: "short" });
  assert.deepEqual(r, { ok: false, status: 500, error: "INGEST_QUERY_TOKEN too short" });
});

test("the query token may not be the worker secret", () => {
  // The entire reason this is a second variable: INGEST_WEBHOOK_SECRET gates
  // every worker and engine route, and a query string is logged. A copy-paste
  // that made them equal would silently undo the separation.
  const same = { secret: SECRET + "-padding-to-32-chars-long", token: SECRET + "-padding-to-32-chars-long" };
  const r = authorizeIngest(null, same.token, same);
  assert.deepEqual(r, {
    ok: false, status: 500,
    error: "INGEST_QUERY_TOKEN must not equal INGEST_WEBHOOK_SECRET",
  });
});

test("with nothing configured the endpoint is closed, not open", () => {
  assert.deepEqual(authorizeIngest(null, "anything", {}), {
    ok: false, status: 500, error: "ingest auth not configured",
  });
  assert.deepEqual(authorizeIngest("anything", null, {}), {
    ok: false, status: 500, error: "ingest auth not configured",
  });
});

test("secretEquals hashes both sides — unequal lengths compare false, never throw", () => {
  /*
   * The BEHAVIOURAL half, and the one that catches the realistic regression.
   *
   * node's timingSafeEqual THROWS on buffers of different length. Hashing both
   * sides first is what makes that safe, and it is the step someone deletes
   * when "simplifying" this function. Without it every wrong-length secret —
   * i.e. almost every attack, and every misconfiguration — becomes a thrown
   * exception, so the ~40 routes behind this comparator return 500 instead of
   * 401 and the failure reads as an outage.
   */
  assert.equal(secretEquals("a", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), false);
  assert.equal(secretEquals("", "x"), false);
  assert.equal(secretEquals("x", ""), false);
  assert.equal(secretEquals("", ""), true);
  assert.equal(secretEquals("same-secret", "same-secret"), true);
  assert.equal(secretEquals("same-secret", "same-secreT"), false);
});

test("the comparison is constant-time, not ===", () => {
  /*
   * A plain === on a secret leaks length and prefix through timing.
   *
   * This read the FILE and sliced it from `export function authorizeIngest`.
   * secretEquals is defined ABOVE that point, so the slice never contained the
   * comparator the test is named for: its body could be replaced with
   * `return a === b;` and this stayed green — for the comparator that gates
   * `x-ingest-secret` and `authorization` on ~40 worker/engine/billing routes.
   * A second hole: changing the `compare` default to an inline
   * `(a, b) => a === b` contains neither "secret" nor "token", so the regex
   * missed it and `assert.match(fn, /compare\(/)` still passed.
   *
   * Asserting on `Function.prototype.toString()` fixes both. It returns the
   * source of THAT function object and nothing else, so it follows renames and
   * moves, cannot be satisfied by a comment elsewhere in the file, and reads
   * the default parameter as part of authorizeIngest's own source.
   *
   * WHAT THIS IS NOT: it is still string matching over source, so it pins
   * TOKENS, not dataflow. Both of these are green and both leak timing:
   *
   *     // an early length/byte loop, with timingSafeEqual left below it
   *     if (a.length !== b.length) return false;
   *     for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
   *
   *     // a dead compare() call, then `==` instead of `===`
   *     void compare(header, secret);
   *     return header == secret ? … : …;
   *
   * No test can close that: constant-time-ness is not observable from
   * behaviour, and a statistical timing assertion is too flaky to gate CI on.
   * Treat this as a REVIEWER AID that catches the careless rewrite, not as
   * proof of the property. The property is held by the code review on
   * lib/secret-compare.ts, and by keeping that file tiny enough to read.
   */
  const cmp = secretEquals.toString();
  assert.match(cmp, /timingSafeEqual/, "secretEquals must compare digests in constant time");
  assert.doesNotMatch(cmp, /\breturn\s+a\s*===\s*b\b/, "secretEquals must not be a plain ===");

  const authz = authorizeIngest.toString();
  assert.doesNotMatch(
    authz,
    /===\s*secret\b|\bsecret\s*===|===\s*token\b|\btoken\s*===/,
    "compare secrets with the injected comparator, never ===",
  );
  // The default comparator must BE secretEquals — not an inline lookalike.
  assert.match(authz, /compare[^)]*=\s*secretEquals/, "the default `compare` must be secretEquals");
  assert.match(authz, /compare\(/);
});

test("the route hands both carriers to the same decision", () => {
  const src = readFileSync(
    new URL("../app/api/ingest/unipile/route.ts", import.meta.url), "utf8",
  );
  assert.match(src, /authorizeIngest\(\s*req\.headers\.get\("x-ingest-secret"\),\s*req\.nextUrl\.searchParams\.get\("t"\),?\s*\)/);
  // No second, looser check left behind.
  assert.doesNotMatch(src, /secretEquals\(/);
});

/* ── what a query-token caller is allowed to cost us ─────────────────────── */

test("an unknown account is refused BEFORE storage, but only on the query path", () => {
  // The asymmetry is the design. Header auth keeps store-first, because SOW F1
  // says nothing is silently dropped and an event for a half-connected account
  // is still evidence. Query auth refuses first, because that credential is in
  // request logs and store-first would let a stranger fill R2 while reading a
  // 202 "success".
  const store = readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8");
  const guard = store.indexOf("opts.requireKnownAccount");
  // X28.5-followup: the write goes through the deps seam (`putRaw`, default
  // putRawObject) — the pin is the call site, whatever the seam names it.
  const put = store.indexOf("putRaw(attributable");
  assert.ok(guard > 0, "the guard exists");
  assert.ok(put > 0, "the R2 write exists");
  assert.ok(guard < put, "and it sits ABOVE the R2 write, or it protects nothing");
  assert.ok(
    store.indexOf('.from("channel_accounts")') < guard,
    "the account lookup has to happen before the guard can consult it",
  );
  assert.match(store, /requireKnownAccount\?: boolean/, "opt-in, so the backfill worker is unchanged");

  const route = readFileSync(
    new URL("../app/api/ingest/unipile/route.ts", import.meta.url), "utf8",
  );
  assert.match(route, /requireKnownAccount: auth\.via === "query"/);
  // And the refusal must not be a 2xx: a success code tells a flooder nothing
  // is wrong and tells a real misconfiguration exactly the same thing.
  assert.match(route, /status === "unknown_account"[\s\S]{0,400}status: 404/);
});

test("a mailbox needing re-auth is KNOWN — its mail is attributed, never destroyed", () => {
  /*
   * The worst defect this feature shipped, and it was invisible because the two
   * halves lived in different files.
   *
   * The tenant lookup filtered `.eq("status","active")`, so "known account" and
   * "active account" were the same question. Combined with requireKnownAccount —
   * on for the query-token path, which is the ONLY path Unipile is wired to — a
   * mailbox in `needs_reconnect` had its inbound mail answered 404 and dropped
   * before the R2 write: no verbatim, no unassigned_events, no dedup row, no
   * audit. Meanwhile /connect's alert promised "no mail is lost in the meantime".
   *
   * Status now decides ATTRIBUTION, never existence.
   */
  const store = readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8");
  const lookup = store.slice(store.indexOf('.from("channel_accounts")'), store.indexOf("requireKnownAccount"));
  assert.doesNotMatch(lookup, /\.eq\("status", "active"\)/,
    "the resolution read must not filter on status — that is what made needs_reconnect look unknown");
  assert.match(store, /status !== "revoked"/,
    "revoked must still refuse attribution: the desk asked us to stop reading it");
  // …and a revoked account is stored unassigned rather than 404'd, so a vendor
  // still delivering after a disconnect is visible instead of silent.
  assert.match(store, /const attributable = /);
});

test("a vendor webhook can never write `revoked`", () => {
  /*
   * `revoked` justifies the never-revive rule and makes ingest refuse
   * attribution. It has to mean "a human pressed Disconnect". Reachable from a
   * vendor string, a phone going offline could stop a desk's ingestion, remove
   * the row from every UI, refuse the CONNECTED that would fix it, and write an
   * audit reason claiming the desk did it — with a credential that lives in
   * request logs.
   */
  const events = readFileSync(new URL("../lib/unipile-events.ts", import.meta.url), "utf8");
  const mapper = events.slice(events.indexOf("export function mapAccountStatus"), events.indexOf("export interface AccountStatusEvent"));
  assert.doesNotMatch(mapper, /return "revoked"/, "no vendor string may map to revoked");
  // The only writer of `revoked` is the human disconnect path.
  const accountsRoute = readFileSync(new URL("../app/api/accounts/route.ts", import.meta.url), "utf8");
  assert.match(accountsRoute, /revokeAccount\(/);
});
