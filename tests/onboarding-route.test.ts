import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

/**
 * `/api/onboarding`, driven by CALLING its handlers.
 *
 * Thirteen of fourteen sabotages on this route were green, because every test
 * watching it read the source. Among the survivors: dropping
 * `.eq("id", userId)` from the UPDATE, after which one POST rewrites every
 * user's seats in the tenant; dropping `.eq("tenant_id", …)`, which opens a
 * cross-tenant write; turning the no-roster 404 into `{status:"ok"}`, which
 * tells a user their seats were saved when nothing was written; and reporting a
 * database failure as success.
 *
 * `mock.module` is the obvious tool and the wrong one: it needs
 * `--experimental-test-module-mocks`, and this project runs `tsx --test
 * tests/*.test.ts`, so such a file would hard-error under the suite's own
 * command. `require.cache` injection needs no flag and drives the real handler.
 */

const req = createRequire(import.meta.url);

/** Put a module in the cache so the route's `import` resolves to our stub. */
function stubModule(specifier: string, exports: Record<string, unknown>) {
  const id = req.resolve(specifier);
  req.cache[id] = { id, filename: id, path: id, loaded: true, exports, children: [], paths: [] } as never;
}

interface Harness {
  writes: Record<string, unknown>[];
  filters: Record<string, unknown>[];
  selected: string[];
}

/**
 * @param rows what the UPDATE's `.select()` resolves to — `[]` models a user
 *             with no roster row, which is the case the 404 exists for.
 */
function install(opts: { rows?: unknown[]; userId?: string | null; updateError?: string } = {}): Harness {
  const h: Harness = { writes: [], filters: [], selected: [] };
  const userId = opts.userId === undefined ? "u1" : opts.userId;

  stubModule("../lib/read-auth", {
    authenticateRead: async () => ({
      ok: true,
      tenantId: "t1",
      db: {
        auth: { getUser: async () => ({ data: { user: userId ? { id: userId } : null } }) },
        from: () => {
          const f: Record<string, unknown> = {};
          const self = () => f;
          f.select = (c: string) => { h.selected.push(c); return f; };
          f.eq = (k: string, v: unknown) => { h.filters.push({ [k]: v }); return f; };
          f.maybeSingle = async () => ({ data: { seats: ["broker"], onboarded_at: null, desk_id: null, role: "member" }, error: null });
          return f;
        },
      },
      marketAccess: async () => ({ allowed: false, inbox_connected: false, terms_accepted: false, determined: true }),
    }),
    bearerToken: () => "x",
    parseJwtClaims: () => ({}),
    isRetryableAuthError: () => false,
  });

  stubModule("../lib/supabase-admin", {
    supabaseAdmin: () => ({
      from: () => {
        const c: Record<string, unknown> = {};
        c.update = (row: Record<string, unknown>) => { h.writes.push(row); return c; };
        c.eq = (k: string, v: unknown) => { h.filters.push({ [k]: v }); return c; };
        c.select = async () => (opts.updateError
          ? { data: null, error: { message: opts.updateError } }
          : { data: opts.rows ?? [{ id: "u1", seats: (h.writes[0] ?? {}).seats, onboarded_at: "2026-07-27T00:00:00Z" }], error: null });
        return c;
      },
    }),
  });
  return h;
}

/*
 * The ROUTE is evicted before each call, not just its dependencies. A module
 * captures its imports once, so a route required in the first test keeps the
 * first test's stubs — every later `install()` would be silently ignored and
 * the tests would all pass against one fixture.
 */
function route(): { POST: (r: unknown) => Promise<Response>; GET: (r: unknown) => Promise<Response> } {
  delete req.cache[req.resolve("../app/api/onboarding/route")];
  return req("../app/api/onboarding/route");
}

const post = (body: unknown) =>
  route().POST({ headers: { get: () => "Bearer x" }, json: async () => body });

const get = () => route().GET({ headers: { get: () => "Bearer x" } });

test("seats are de-duplicated before storage", async () => {
  // The DB CHECK is a subset test, which `["owner","owner"]` passes — so the
  // duplicate survives to render two chips.
  const h = install();
  const res = await post({ seats: ["owner", "owner", "broker"] });
  assert.equal(res.status, 200);
  assert.deepEqual(h.writes[0].seats, ["owner", "broker"]);
});

test("the write is scoped to ONE user and ONE tenant", async () => {
  /*
   * Dropping `.eq("id", userId)` means a single POST rewrites EVERY user's
   * seats in the tenant. Dropping `.eq("tenant_id", …)` opens a cross-tenant
   * write. Both were green.
   */
  const h = install();
  await post({ seats: ["owner"] });
  const merged = Object.assign({}, ...h.filters) as Record<string, unknown>;
  assert.equal(merged.id, "u1", "the update must name the acting user");
  assert.equal(merged.tenant_id, "t1", "and their tenant");
});

test("a user with no roster row is told the truth, not 'saved'", async () => {
  const h = install({ rows: [] });
  const res = await post({ seats: ["owner"] });
  assert.equal(res.status, 404, "nothing was written, so this is not a success");
  const body = await res.json() as { error?: string; status?: string };
  assert.match(String(body.error), /roster/i, "and the reason must be actionable");
  assert.notEqual(body.status, "ok");
  assert.equal(h.writes.length, 1, "the attempt is still made — we learn from its result");
});

test("a database failure is reported as a failure", async () => {
  // Its own fixture. The first version of this test relied on whatever the
  // PREVIOUS test had installed, which is how a suite starts passing for
  // reasons unrelated to the code.
  install();
  const res = await post({ seats: ["owner"] });
  assert.equal(res.status, 200, "the control: a healthy write succeeds");

  const failed = install({ updateError: "connection reset" });
  const res2 = await post({ seats: ["owner"] });
  assert.equal(res2.status, 500, "a failed write must not report success");
  assert.equal(failed.writes.length, 1);
});

test("an unauthenticated caller cannot write, whatever the body says", async () => {
  const h = install({ userId: null });
  const res = await post({ seats: ["owner"] });
  assert.equal(res.status, 401);
  assert.equal(h.writes.length, 0, "no write may be attempted without a verified user");
});

test("the seat vocabulary is enforced at the door", async () => {
  const h = install();
  for (const bad of [["owner", "pirate"], ["OWNER"], [123], "owner", { seats: "owner" }]) {
    const res = await post({ seats: bad });
    assert.equal(res.status, 400, `${JSON.stringify(bad)} must be rejected`);
  }
  assert.equal(h.writes.length, 0, "nothing invalid may reach the database");
});

test("GET reads the caller's OWN row", async () => {
  const h = install();
  const res = await get();
  assert.equal(res.status, 200);
  const merged = Object.assign({}, ...h.filters) as Record<string, unknown>;
  assert.equal(merged.id, "u1", "an unscoped read returns an arbitrary roster row's seats");
  const body = await res.json() as { known: boolean; seats: string[]; user_id: string | null };
  assert.equal(body.known, true);
  assert.deepEqual(body.seats, ["broker"], "the saved seats must come back, or the picker resets every load");
  assert.equal(body.user_id, "u1", "the local skip key is scoped by this");
});
