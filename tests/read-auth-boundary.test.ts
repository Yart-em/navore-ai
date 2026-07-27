import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

/**
 * `authenticateRead` — the tenant read boundary — driven by CALLING it.
 *
 * It had no behavioural coverage at all: only `bearerToken`/`parseJwtClaims`
 * unit tests and two env cases. Nothing reached the body, and five mutations
 * survived a full suite run. The worst:
 *
 *     createClient(url, anonKey, …)
 *   → createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? anonKey, …)
 *
 * which serves EVERY tenant read with RLS bypassed, platform-wide, with tsc
 * clean and 1201 tests green. The others: deleting the Authorization header
 * (RLS evaluates as anon, so `current_tenant_id()` is null and every desk sees
 * an empty product), `userOk = true` (a userless response passes the gate),
 * `getUser()` without the token (the token is no longer what is verified), and
 * defaulting a claimless token to a tenant instead of the 403 — the "plausible
 * empty board" this file's own docstring bans by name.
 *
 * The asymmetry that let this sit: `authenticateOperator` HAS executed
 * fail-closed tests. The tenant surface, which every customer request goes
 * through, did not.
 */

const req = createRequire(import.meta.url);

interface Captured {
  url?: string;
  key?: string;
  opts?: { global?: { headers?: Record<string, string> } };
  getUserArgs: unknown[];
}

/** Install a stub `@supabase/supabase-js` and load a fresh copy of read-auth. */
function load(opts: {
  user?: { id: string } | null;
  authError?: { name?: string; status?: number } | null;
  throwOnGetUser?: boolean;
} = {}) {
  const cap: Captured = { getUserArgs: [] };
  const id = req.resolve("@supabase/supabase-js");
  req.cache[id] = {
    id, filename: id, path: id, loaded: true, children: [], paths: [],
    exports: {
      createClient: (url: string, key: string, o: unknown) => {
        cap.url = url; cap.key = key; cap.opts = o as Captured["opts"];
        return {
          auth: {
            getUser: async (...args: unknown[]) => {
              cap.getUserArgs.push(args);
              if (opts.throwOnGetUser) throw new Error("socket hang up");
              return { data: { user: opts.user === undefined ? { id: "u1" } : opts.user }, error: opts.authError ?? null };
            },
          },
        };
      },
    },
  } as never;
  delete req.cache[req.resolve("../lib/read-auth")];
  const mod = req("../lib/read-auth") as { authenticateRead: (a: string | null) => Promise<Record<string, unknown>> };
  return { cap, authenticateRead: mod.authenticateRead };
}

/** A token whose payload carries the given claims. */
function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256" })}.${b64(claims)}.sig`;
}

const ANON = "anon-key-aaa";
const SERVICE = "service-role-key-sss";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_ANON_KEY = ANON;
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;

test("the client is built with the ANON key — never the service role", async () => {
  /*
   * The service-role key bypasses RLS entirely. Swapping it in here would serve
   * every tenant every other tenant's rows, from the one function every
   * customer request passes through.
   */
  const { cap, authenticateRead } = load();
  const r = await authenticateRead(`Bearer ${jwt({ tenant_id: "t1", sub: "u1" })}`);
  assert.equal(r.ok, true);
  assert.equal(cap.key, ANON, "RLS is the tenant boundary; the service role has none");
  assert.notEqual(cap.key, SERVICE);
});

test("the caller's token is attached, so RLS evaluates as that user", async () => {
  /*
   * Without the Authorization header PostgREST evaluates as anon,
   * `current_tenant_id()` is null, and every desk sees an empty product — which
   * reads as "we have no data" rather than as a bug.
   */
  const token = jwt({ tenant_id: "t1", sub: "u1" });
  const { cap, authenticateRead } = load();
  await authenticateRead(`Bearer ${token}`);
  assert.equal(cap.opts?.global?.headers?.Authorization, `Bearer ${token}`);
  // And the token is what gets VERIFIED, not merely carried.
  assert.deepEqual(cap.getUserArgs[0], [token], "getUser() with no argument verifies the wrong thing");
});

test("a token with no tenant_id claim is REFUSED, never defaulted", async () => {
  const { authenticateRead } = load();
  const r = await authenticateRead(`Bearer ${jwt({ sub: "u1" })}`);
  assert.equal(r.ok, false);
  assert.equal(r.status, 403, "RLS would silently return zero rows — a plausible empty board");
  assert.match(String(r.error), /tenant_id/);

  for (const bad of [{ tenant_id: "" }, { tenant_id: 42 }, { tenant_id: null }]) {
    const x = await authenticateRead(`Bearer ${jwt(bad)}`);
    assert.equal(x.ok, false, `${JSON.stringify(bad)} must not pass as a tenant`);
    assert.equal(x.status, 403);
  }
});

test("a verified response with no user does not pass the gate", async () => {
  const { authenticateRead } = load({ user: null });
  const r = await authenticateRead(`Bearer ${jwt({ tenant_id: "t1" })}`);
  assert.equal(r.ok, false);
  assert.equal(r.status, 401, "no user means no verified identity, whatever else came back");
});

test("an auth OUTAGE is a 503; a bad token is a 401", async () => {
  /*
   * The same rule `isRetryableAuthError` encodes, asserted end-to-end here
   * because this is the surface every customer request uses.
   */
  for (const e of [{ name: "AuthRetryableFetchError" }, { name: "AuthApiError", status: 500 }, { name: "AuthApiError", status: 429 }]) {
    const { authenticateRead } = load({ authError: e });
    const r = await authenticateRead(`Bearer ${jwt({ tenant_id: "t1" })}`);
    assert.equal(r.status, 503, `${JSON.stringify(e)} is our downtime, not their token`);
  }
  const { authenticateRead } = load({ authError: { name: "AuthApiError", status: 401 } });
  const r = await authenticateRead(`Bearer ${jwt({ tenant_id: "t1" })}`);
  assert.equal(r.status, 401);

  // A thrown client is unreachable, not unauthorised.
  const t = load({ throwOnGetUser: true });
  const rt = await t.authenticateRead(`Bearer ${jwt({ tenant_id: "t1" })}`);
  assert.equal(rt.status, 503);
});

test("a missing Authorization header never reaches the database", async () => {
  const { cap, authenticateRead } = load();
  const r = await authenticateRead(null);
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  assert.equal(cap.key, undefined, "no client may be built for an unauthenticated caller");
});
