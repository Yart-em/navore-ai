import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

/**
 * Auth on the public webhook routes, EXECUTED.
 *
 * Why this file exists (bug bounty, round 6): every existing assertion about
 * these routes read the source with `readFileSync` and grepped it. All of them
 * only checked that `authorizeIngest(` APPEARS in the file — none checked that
 * its answer is honoured. Commenting out
 *
 *     if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
 *
 * in `app/api/ingest/unipile/route.ts` AND in
 * `app/api/webhooks/unipile/account/route.ts` produced no failure in any of the
 * four test files that mention these paths — an unauthenticated write path into
 * R2, `ingested_events` and `channel_accounts`, with a green suite.
 *
 * A grep cannot distinguish "calls the guard" from "obeys the guard". Only
 * running the handler can, so these tests run it.
 *
 * All THREE public webhook routes are covered here. The first version of this
 * file covered ingest and account only, and an audit immediately found the
 * third: `app/api/webhooks/unipile/tracking/route.ts` could have its
 * `if (!auth.ok) return …` replaced with `void auth;` and the whole suite
 * stayed green — an unauthenticated write path into `outreach_log`. The only
 * thing watching it was a grep for `authorizeIngest(`, which that edit
 * preserves. That is precisely the defect class this file exists to kill,
 * still live one file over. A route-execution test file has to enumerate the
 * routes, or it just moves the blind spot.
 *
 * The refusals below all return BEFORE any database or R2 access, which is why
 * they need no fixtures. That ordering is itself the property under test: if a
 * route ever reaches storage before deciding, these stop returning 401 and
 * start throwing on a missing client — either way, red.
 */

const SECRET = "s".repeat(48);
const TOKEN = "t".repeat(48);

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const post = (url: string, headers: Record<string, string>, body: unknown = { hello: "world" }) =>
  new NextRequest(url, { method: "POST", headers, body: JSON.stringify(body) });

/* ───────────────────────── /api/ingest/unipile ───────────────────────── */

const INGEST = "https://navore.test/api/ingest/unipile";

test("ingest: a wrong header is refused 401, and nothing is stored", async () => {
  const { POST } = await import("../app/api/ingest/unipile/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(INGEST, { "x-ingest-secret": "wrong" })),
  );
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("ingest: no carrier at all is refused — absence is not permission", async () => {
  const { POST } = await import("../app/api/ingest/unipile/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(INGEST, {})),
  );
  assert.equal(res.status, 401);
});

test("ingest: a wrong ?t= is refused 401", async () => {
  const { POST } = await import("../app/api/ingest/unipile/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(`${INGEST}?t=nope`, {})),
  );
  assert.equal(res.status, 401);
});

test("ingest: unconfigured auth is a 500, never an open door", async () => {
  const { POST } = await import("../app/api/ingest/unipile/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: undefined, INGEST_QUERY_TOKEN: undefined }, () =>
    POST(post(INGEST, { "x-ingest-secret": "anything" })),
  );
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "ingest auth not configured");
});

test("ingest: a header that IS the secret gets past auth — the 401 is not unconditional", async () => {
  /*
   * The counterpart every "returns 401" test needs. Without it, a route that
   * refuses EVERYTHING passes all four tests above while being completely
   * broken, and the suite reports the auth layer as working.
   *
   * A correct secret reaches the body parse. An empty body is a 400 from the
   * handler's own `invalid JSON body` branch, still before any storage call —
   * so this asserts "not 401/500", which is exactly the claim being made.
   */
  const { POST } = await import("../app/api/ingest/unipile/route");
  const req = new NextRequest(INGEST, { method: "POST", headers: { "x-ingest-secret": SECRET } });
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () => POST(req));
  assert.equal(res.status, 400, "a valid secret must pass the auth gate");
  assert.equal((await res.json()).error, "invalid JSON body");
});

test("ingest: when a header is present, ?t= is NOT a second guess", async () => {
  // Documented in lib/secret-compare.ts: a caller who fails header auth must
  // not be able to retry against a different secret in the same request.
  const { POST } = await import("../app/api/ingest/unipile/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(`${INGEST}?t=${TOKEN}`, { "x-ingest-secret": "wrong" })),
  );
  assert.equal(res.status, 401, "a bad header must not fall through to the query token");
});

/* ─────────────────── /api/webhooks/unipile/account ─────────────────── */

const ACCOUNT = "https://navore.test/api/webhooks/unipile/account";

test("account webhook: a wrong header is refused 401", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/account/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(ACCOUNT, { "x-ingest-secret": "wrong" }, { status: "CREDENTIALS", account_id: "x" })),
  );
  assert.equal(res.status, 401);
});

test("account webhook: no carrier is refused 401", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/account/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(ACCOUNT, {}, { status: "CREDENTIALS", account_id: "x" })),
  );
  assert.equal(res.status, 401);
});

test("account webhook: a wrong ?t= is refused 401", async () => {
  // ingest and tracking both had this; the account route did not.
  const { POST } = await import("../app/api/webhooks/unipile/account/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(`${ACCOUNT}?t=nope`, {}, { status: "CREDENTIALS", account_id: "x" })),
  );
  assert.equal(res.status, 401);
});

test("account webhook: unconfigured auth is a 500, never an open door", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/account/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: undefined, INGEST_QUERY_TOKEN: undefined }, () =>
    POST(post(ACCOUNT, { "x-ingest-secret": "anything" }, { status: "CREDENTIALS", account_id: "x" })),
  );
  assert.equal(res.status, 500);
});

/* ────────────────── /api/webhooks/unipile/tracking ────────────────── */

const TRACKING = "https://navore.test/api/webhooks/unipile/tracking";
const TRACK_BODY = { message_id: "m1", event: "mail_opened", timestamp: "2026-07-26T09:12:00Z" };

test("tracking webhook: a wrong header is refused 401", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/tracking/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(TRACKING, { "x-ingest-secret": "wrong" }, TRACK_BODY)),
  );
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("tracking webhook: no carrier is refused 401", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/tracking/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(TRACKING, {}, TRACK_BODY)),
  );
  assert.equal(res.status, 401);
});

test("tracking webhook: a wrong ?t= is refused 401", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/tracking/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(`${TRACKING}?t=nope`, {}, TRACK_BODY)),
  );
  assert.equal(res.status, 401);
});

test("tracking webhook: unconfigured auth is a 500, never an open door", async () => {
  const { POST } = await import("../app/api/webhooks/unipile/tracking/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: undefined, INGEST_QUERY_TOKEN: undefined }, () =>
    POST(post(TRACKING, { "x-ingest-secret": "anything" }, TRACK_BODY)),
  );
  assert.equal(res.status, 500);
});

test("tracking webhook: a valid secret gets past auth — the 401 is not unconditional", async () => {
  /*
   * The positive counterpart. Without one, a route that refuses EVERY delivery
   * passes all four tests above while being completely broken — and for this
   * feed that failure is silent: open/click tracking simply stops, which looks
   * like counterparties not reading their mail.
   *
   * A recognised event with a valid secret reaches the DB lookup; an
   * UNRECOGNISED one is answered 200 by the handler's own branch before any
   * query, so it proves the auth gate opened without needing a database.
   */
  const { POST } = await import("../app/api/webhooks/unipile/tracking/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(TRACKING, { "x-ingest-secret": SECRET }, { message_id: "m1", event: "delivered" })),
  );
  assert.equal(res.status, 200, "a valid secret must pass the auth gate");
  assert.deepEqual(await res.json(), { ok: true, recorded: false, reason: "unrecognised event" });
});

test("account webhook: a valid secret gets past auth — the 401 is not unconditional", async () => {
  /*
   * The account route had three refusal tests and no positive one, so making it
   * refuse every legitimate delivery — `auth.ok ? {ok:false,status:401} : auth`
   * — was green. A dead account-status feed is exactly the silent-absence
   * failure this endpoint exists to detect: an expired mailbox token looks
   * identical to a slow week.
   *
   * A body with no account id is rejected 400 by the handler before it builds
   * a DB client, so this needs no fixture.
   */
  const { POST } = await import("../app/api/webhooks/unipile/account/route");
  const res = await withEnv({ INGEST_WEBHOOK_SECRET: SECRET, INGEST_QUERY_TOKEN: TOKEN }, () =>
    POST(post(ACCOUNT, { "x-ingest-secret": SECRET }, { status: "CREDENTIALS" })),
  );
  assert.notEqual(res.status, 401, "a valid secret must pass the auth gate");
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "no account id");
});
