import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import {
  checkPassword, cleanDeskName, deskNameFromEmail, passwordBytes,
  MIN_PASSWORD_LENGTH, MAX_PASSWORD_BYTES,
} from "../lib/auth/password";
import { provisionTenantForUser } from "../lib/auth/provision";

/**
 * Sign-up, desk provisioning, and the password policy.
 *
 * The provisioning half is the dangerous one: it runs with the service-role key
 * and decides WHICH tenant a user belongs to. Everything here is executed —
 * pure functions directly, the route through a stub client — because a grep for
 * `.eq("id", userId)` cannot tell a scoped write from an unscoped one.
 */

/* ── password policy ──────────────────────────────────────────────────── */

test("the policy is length-first, and the rules are reported individually", () => {
  const good = "correct-horse-battery-staple";
  assert.equal(checkPassword(good).ok, true);

  const short = checkPassword("short1");
  assert.equal(short.ok, false);
  assert.equal(short.rules.find((r) => r.id === "length")!.ok, false);
  assert.match(short.firstProblem ?? "", new RegExp(String(MIN_PASSWORD_LENGTH)));

  // Every rule comes back with its state, not just the failing one — the form
  // renders them as a live checklist, so a rule that vanishes when met would
  // make the list jump around as you type.
  assert.equal(short.rules.length, checkPassword(good).rules.length);
  assert.equal(checkPassword(good).firstProblem, null);
});

test("the length ceiling is in BYTES, because bcrypt truncates at 72 of them", () => {
  /*
   * The rule here that is not about guessing. Supabase hashes with bcrypt,
   * which silently ignores everything past 72 BYTES — so two passwords sharing
   * a 72-byte prefix both open the account.
   *
   * Counting CHARACTERS would miss it: "é" is two bytes and an emoji is four,
   * so a 40-character password can be over the limit while a naive
   * `pw.length <= 72` waves it through.
   */
  assert.equal(passwordBytes("a".repeat(72)), 72);
  assert.equal(checkPassword("a".repeat(72)).rules.find((r) => r.id === "bytes")!.ok, true);
  assert.equal(checkPassword("a".repeat(73)).rules.find((r) => r.id === "bytes")!.ok, false);

  // 40 characters, 80 bytes: under any character-count check, over the real one.
  const multibyte = "é".repeat(40);
  assert.equal(multibyte.length, 40);
  assert.equal(passwordBytes(multibyte), 80);
  assert.ok(multibyte.length <= MAX_PASSWORD_BYTES, "the trap: it passes a character-length check");
  assert.equal(
    checkPassword(multibyte).rules.find((r) => r.id === "bytes")!.ok,
    false,
    "…and must still be refused, because bcrypt would silently drop the tail",
  );
});

test("a password of spaces is refused, and so is one built from the email", () => {
  // Long enough for the length rule, invisible to the person retyping it.
  assert.equal(checkPassword(" ".repeat(20)).rules.find((r) => r.id === "not-blank")!.ok, false);

  const emailish = checkPassword("artem-artem-artem", "artem@bunn.world");
  assert.equal(emailish.rules.find((r) => r.id === "not-email")!.ok, false);
  // …and the SAME password is fine for a different account: the rule is
  // relational, not a blocklist entry.
  assert.equal(checkPassword("artem-artem-artem", "someone@else.com").rules.find((r) => r.id === "not-email")!.ok, true);
  // A 2-character local part would reject almost everything containing "jo";
  // below three characters the rule does not apply.
  assert.equal(checkPassword("jointventure-2026", "jo@x.com").rules.find((r) => r.id === "not-email")!.ok, true);
});

test("the obvious passwords are refused, case-insensitively", () => {
  for (const pw of ["passwordpassword", "PasswordPassword", "QWERTYUIOP12"]) {
    assert.equal(checkPassword(pw).rules.find((r) => r.id === "not-common")!.ok, false, pw);
  }
  assert.equal(checkPassword("thoroughbred-jetty-9").rules.find((r) => r.id === "not-common")!.ok, true);
});

test("a desk name is cleaned, never stored raw", () => {
  // Control characters break every log line and CSV that ever touches the name.
  assert.equal(cleanDeskName("Oldendorff\nCarriers"), "Oldendorff Carriers");
  assert.equal(cleanDeskName("  spaced   out  "), "spaced out");
  assert.equal(cleanDeskName("x".repeat(200))!.length, 80);
  // "nothing usable" is null, not "", so the caller substitutes a default
  // rather than storing an empty name.
  assert.equal(cleanDeskName("   "), null);
  assert.equal(cleanDeskName(null), null);
  assert.equal(cleanDeskName(42), null);
});

test("the default desk name uses the firm, and refuses to invent one", () => {
  assert.equal(deskNameFromEmail("ops@oldendorff.com"), "Oldendorff");
  // A public mailbox says nothing about the firm — "Gmail" as a desk name is
  // worse than no guess at all.
  for (const generic of ["a@gmail.com", "a@outlook.com", "a@proton.me", "a@yandex.ru"]) {
    assert.equal(deskNameFromEmail(generic), "My desk", generic);
  }
  assert.equal(deskNameFromEmail(null), "My desk");
  assert.equal(deskNameFromEmail("no-at-sign"), "My desk");
});

/* ── provisioning ─────────────────────────────────────────────────────── */

/**
 * A stub that records writes and can be told to fail or to race.
 *
 * Filters are recorded WITH their values: the whole safety property here is
 * "reads and writes are scoped to this user id", and an assertion on
 * `eq:id` without the value cannot see a lookup pointed at the wrong row.
 */
function stubDb(opts: {
  existingUser?: Record<string, unknown> | null;
  lookupError?: string;
  tenantError?: string;
  deskError?: string;
  userInsertError?: { message: string; code?: string };
  /** Row that appears on the SECOND users lookup — models losing the race. */
  racedUser?: Record<string, unknown> | null;
} = {}) {
  const ops: { op: string; table: string; payload?: Record<string, unknown>; filters: [string, string, unknown][] }[] = [];
  let userLookups = 0;
  const client = {
    from(table: string) {
      const rec: (typeof ops)[number] = { op: "select", table, filters: [] };
      ops.push(rec);
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "select", "limit", "order"]) {
        b[m] = (a?: unknown, v?: unknown) => {
          if (m === "eq") rec.filters.push([m, String(a), v]);
          return chain();
        };
      }
      b.insert = (payload: Record<string, unknown>) => {
        rec.op = "insert"; rec.payload = payload;
        if (table === "tenants" && opts.tenantError) return { ...chain(), __err: opts.tenantError };
        if (table === "desks" && opts.deskError) return { ...chain(), __err: opts.deskError };
        if (table === "users" && opts.userInsertError) {
          return Promise.resolve({ data: null, error: opts.userInsertError });
        }
        return chain();
      };
      b.maybeSingle = () => {
        if (table === "users" && rec.op === "select") {
          userLookups++;
          if (opts.lookupError) return Promise.resolve({ data: null, error: { message: opts.lookupError } });
          if (userLookups === 1) return Promise.resolve({ data: opts.existingUser ?? null, error: null });
          return Promise.resolve({ data: opts.racedUser ?? null, error: null });
        }
        if (table === "tenants") {
          return Promise.resolve(
            opts.tenantError
              ? { data: null, error: { message: opts.tenantError } }
              : { data: { id: "tenant-new" }, error: null },
          );
        }
        if (table === "desks") {
          return Promise.resolve(
            opts.deskError
              ? { data: null, error: { message: opts.deskError } }
              : { data: { id: "desk-new" }, error: null },
          );
        }
        return Promise.resolve({ data: null, error: null });
      };
      b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: null }).then(ok, bad);
      return b;
    },
  };
  return { client, ops, writes: () => ops.filter((o) => o.op === "insert") };
}

const USER = "11111111-1111-1111-1111-111111111111";

test("a new user gets a BRAND NEW tenant, and is its owner", async () => {
  const db = stubDb();
  const r = await provisionTenantForUser(db.client as never, USER, "ops@oldendorff.com");
  assert.equal(r.status, "created");
  assert.equal(r.status === "created" && r.tenantId, "tenant-new");

  const tenants = db.writes().filter((w) => w.table === "tenants");
  assert.equal(tenants.length, 1, "exactly one tenant");
  assert.equal(tenants[0].payload!.name, "Oldendorff");

  const users = db.writes().filter((w) => w.table === "users");
  assert.deepEqual(users[0].payload, { id: USER, tenant_id: "tenant-new", desk_id: "desk-new", role: "owner" });
});

test("an already-provisioned user gets their EXISTING tenant, and nothing is created", async () => {
  /*
   * Called on every sign-in whose token lacks a claim, so it must be safe to
   * repeat. A second tenant for one person silently splits their data in half —
   * every fixture, thread and message written before the split becomes
   * unreachable, with no error anywhere.
   */
  const db = stubDb({ existingUser: { tenant_id: "tenant-original", desk_id: "desk-original" } });
  const r = await provisionTenantForUser(db.client as never, USER, "ops@oldendorff.com");
  assert.deepEqual(r, { status: "existing", tenantId: "tenant-original", deskId: "desk-original" });
  assert.equal(db.writes().length, 0, "no tenant, desk or user row may be written");
});

test("a failed lookup is fatal — it must never be read as 'no tenant yet'", async () => {
  /*
   * The worst bug available in this file, and one this repo has already shipped
   * once in lib/ingest/store.ts: the read fails transiently, the code concludes
   * "no row", and mints a SECOND tenant for a user who already has one.
   */
  const db = stubDb({ lookupError: "connection reset" });
  const r = await provisionTenantForUser(db.client as never, USER, "a@b.com");
  assert.equal(r.status, "error");
  assert.match(r.status === "error" ? r.error : "", /lookup failed/);
  assert.equal(db.writes().length, 0, "a transient read failure must not create a tenant");
});

test("losing the insert race returns the WINNER's tenant, never a second one", async () => {
  const db = stubDb({
    userInsertError: { message: "duplicate key", code: "23505" },
    racedUser: { tenant_id: "tenant-winner", desk_id: "desk-winner" },
  });
  const r = await provisionTenantForUser(db.client as never, USER, "a@b.com");
  assert.deepEqual(r, { status: "existing", tenantId: "tenant-winner", deskId: "desk-winner" });
});

test("a tenant or desk insert failure stops before the users row is written", async () => {
  /*
   * Ordering matters: tenant → desk → user. A `users` row pointing at a tenant
   * that does not exist is an outage for that person, whereas an orphaned
   * tenant row is inert. So a failure part-way must leave the orphan, never the
   * dangling user.
   */
  for (const [label, opts] of [
    ["tenant", { tenantError: "insert denied" }],
    ["desk", { deskError: "insert denied" }],
  ] as const) {
    const db = stubDb(opts);
    const r = await provisionTenantForUser(db.client as never, USER, "a@b.com");
    assert.equal(r.status, "error", label);
    assert.equal(db.writes().filter((w) => w.table === "users").length, 0, `${label}: no dangling users row`);
  }
});

test("the user row is looked up by the caller's own id", async () => {
  // Reads scoped to the id we were given — the value, not just the column.
  const db = stubDb({ existingUser: { tenant_id: "t", desk_id: "d" } });
  await provisionTenantForUser(db.client as never, USER, "a@b.com");
  const lookup = db.ops.find((o) => o.table === "users" && o.op === "select")!;
  assert.deepEqual(
    lookup.filters.map(([m, c, v]) => `${m}:${c}=${String(v)}`),
    [`eq:id=${USER}`],
  );
});

test("a supplied desk name is cleaned before it is stored", async () => {
  const db = stubDb();
  await provisionTenantForUser(db.client as never, USER, "a@gmail.com", "  Baltic\nChartering  ");
  assert.equal(db.writes().find((w) => w.table === "tenants")!.payload!.name, "Baltic Chartering");
});

/* ── the route ────────────────────────────────────────────────────────── */

test("provision refuses a request with no bearer token", async () => {
  const { POST } = await import("../app/api/auth/provision/route");
  const saved = { u: process.env.SUPABASE_URL, k: process.env.SUPABASE_ANON_KEY };
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-key";
  try {
    const res = await POST(new NextRequest("https://navore.test/api/auth/provision", { method: "POST", body: "{}" }));
    assert.equal(res.status, 401);
  } finally {
    if (saved.u === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = saved.u;
    if (saved.k === undefined) delete process.env.SUPABASE_ANON_KEY; else process.env.SUPABASE_ANON_KEY = saved.k;
  }
});

test("provision refuses when Supabase is not configured, rather than proceeding", async () => {
  const { POST } = await import("../app/api/auth/provision/route");
  const saved = { u: process.env.SUPABASE_URL, k: process.env.SUPABASE_ANON_KEY, p: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    const res = await POST(new NextRequest("https://navore.test/api/auth/provision", {
      method: "POST", headers: { authorization: "Bearer whatever" }, body: "{}",
    }));
    assert.equal(res.status, 500);
  } finally {
    if (saved.u !== undefined) process.env.SUPABASE_URL = saved.u;
    if (saved.k !== undefined) process.env.SUPABASE_ANON_KEY = saved.k;
    if (saved.p !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = saved.p;
  }
});

test("the route never reads an identity out of the request body", async () => {
  /*
   * The property that keeps this from being a cross-tenant write primitive: a
   * route that took `{user_id}` on trust would let any caller mint a tenant
   * for, or attach themselves to, anyone. Identity comes from
   * `auth.getUser(token)` and nothing else.
   *
   * Asserted on the module source because the alternative — reaching the
   * provisioning call with a forged body — requires a live Supabase to get
   * past `getUser`. This is a deliberately weak check standing in for a strong
   * one; the strong one is that `provisionTenantForUser` takes `userId` as an
   * argument and the route has exactly one call site for it.
   */
  const src = readFileSync(new URL("../app/api/auth/provision/route.ts", import.meta.url), "utf8");
  const call = /provisionTenantForUser\(([^)]*)\)/.exec(src);
  assert.ok(call, "the route must call provisionTenantForUser");
  assert.match(call[1], /\buserId\b/, "the user id must be the verified one");
  assert.doesNotMatch(call[1], /body/, "identity must never come from the body");
});
