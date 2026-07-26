import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HARD_MIN_ROWS } from "../lib/desk/coarsen.ts";

/**
 * The desk-visibility gate, asserted where it actually lives.
 *
 * The rule this feature enforces is spread across three artefacts that cannot
 * import each other: a zod schema in `app/api/admin/route.ts`, CHECK
 * constraints in `0030`, and a clamp in `lib/desk/coarsen.ts`. An adversarial
 * review found the seam twice — the API accepted eight spaces as a "reason"
 * that the DB would later reject with a 500, and the coarsening floor was
 * written as a literal `2` in SQL beside an imported constant in TypeScript.
 *
 * These tests read the sources as text. That is unusual and deliberate: the
 * alternative is a live Postgres, and a rule that is only checked when someone
 * remembers to spin one up is not checked.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ROOT, "supabase/migrations");
const route = () => readFileSync(join(ROOT, "app/api/admin/route.ts"), "utf8");
const migration = (n: string) => {
  const f = readdirSync(MIGRATIONS).find((x) => x.startsWith(n) && x.includes("desk_visibility"));
  assert.ok(f, `no desk_visibility migration numbered ${n}`);
  return readFileSync(join(MIGRATIONS, f), "utf8");
};

test("the coarsening floor is the same number in TypeScript and in SQL", () => {
  // `0030` cannot import HARD_MIN_ROWS, so the constant and the constraint can
  // drift. The drift is silent and one-directional-safe (coarsenSiblingRows
  // clamps UP), which is exactly why nothing would ever surface it: the admin
  // screen would display a floor the engine quietly raised. 0030's own header
  // promises "the number a human reads is the number that is enforced".
  const m = /check \(min_rows >= (\d+) and min_rows <= (\d+)\)/.exec(migration("0030"));
  assert.ok(m, "0030 no longer declares the min_rows range check");
  assert.equal(
    Number(m[1]), HARD_MIN_ROWS,
    `0030's floor (${m[1]}) and HARD_MIN_ROWS (${HARD_MIN_ROWS}) disagree — change both together`,
  );
  // ...and the API must not accept anything the DB will refuse.
  assert.match(
    route(), new RegExp(`min_rows: z\\.number\\(\\)\\.int\\(\\)\\.min\\(HARD_MIN_ROWS\\)\\.max\\(${m[2]}\\)`),
    `the route's min_rows bounds must match 0030's CHECK (${m[1]}..${m[2]}) or a valid request becomes a 500`,
  );
});

test("a reason is trimmed BEFORE it is length-checked", () => {
  // Eight spaces passed `.min(8)`, stored as a truthy whitespace string, and
  // rendered on the admin card as "Reason given:" followed by nothing — never
  // falling back to "none recorded". The attribution rule was defeated by the
  // space bar.
  const src = route();
  assert.match(
    src, /reason: z\.string\(\)\.transform\(\(v\) => v\.trim\(\)\)\.pipe\(/,
    "the reason must be trimmed before its length is checked, not after",
  );
  assert.match(
    migration("0030"), /length\(btrim\(enabled_reason\)\) >= 8/,
    "0030 must check the TRIMMED length, so the two layers agree on what counts",
  );
});

test("enabling the layer requires attribution; disabling requires nothing", () => {
  const sql = migration("0030");
  // One-directional by design: the safe state must never be harder to reach
  // than the unsafe one. If this ever becomes symmetric, a firm that wants to
  // shut the boundary could be blocked by a validation error.
  assert.match(sql, /sibling_layer = false\s*\n?\s*or \(enabled_by is not null and enabled_reason is not null/);
  assert.doesNotMatch(
    sql, /disabled_by|disable_reason/,
    "turning the layer OFF must not require a reason",
  );
});

test("the desk on a visibility row must belong to the tenant on the same row", () => {
  // `desks` is global and FK validation bypasses RLS. Without the composite FK
  // a service-role write could point one firm's gate at another firm's desk —
  // and `desk_sees_siblings(uuid)` has no tenant predicate to catch it.
  const sql = migration("0030");
  assert.match(sql, /create unique index if not exists desks_id_tenant_uniq on desks \(id, tenant_id\)/);
  assert.match(sql, /foreign key \(desk_id, tenant_id\) references desks \(id, tenant_id\)/);
});

test("every desk_id a caller supplies is checked against their own desks", () => {
  const src = route();
  // The 0011 `watch_prefs` bug class: `.eq("tenant_id", …)` scopes which ROW is
  // written, never the desk VALUE written into it. All three arms that accept a
  // desk_id must go through the same lookup, and it must use the RLS-scoped
  // client — `supabaseAdmin()` would see every firm's desks and always pass.
  assert.match(src, /const rlsDb = auth\.db;/);
  assert.match(src, /async function ownDesk\(deskId: string \| null \| undefined\)/);
  assert.match(src, /await rlsDb\.from\("desks"\)\.select\("id"\)\.eq\("id", deskId\)/);
  const guards = src.match(/if \(!\(await ownDesk\(/g) ?? [];
  assert.equal(
    guards.length, 3,
    "invite, set_role and set_desk_visibility must each validate their desk_id",
  );
});

test("upstream error text never reaches the client", () => {
  // The catch block used to return `(e as Error).message` verbatim. Two leaks
  // rode on it: a Postgres constraint violation published table and constraint
  // names, and GoTrue's reply to inviteUserByEmail told the caller whether an
  // address already had an account — a cross-tenant existence oracle usable to
  // probe a rival firm's brokers by email.
  const src = route();
  assert.doesNotMatch(
    src, /error: \(e as Error\)\.message/,
    "the 500 handler must not echo the upstream message",
  );
  assert.doesNotMatch(
    src, /error: error\.message/,
    "GET leaked PostgREST's text the same way — no handler may echo it",
  );
  assert.match(src, /console\.error\(`\[admin:\$\{b\.action\}\]/, "the detail belongs in the server log");
});

test("a non-owner cannot read another desk's enabled_reason", () => {
  // 0027 scoped the read by TENANT while claiming to scope it by desk, so any
  // analyst could read every desk's free-text reason — through the API, or
  // straight through PostgREST, since only DML was revoked.
  const sql = migration("0031");
  assert.match(sql, /drop policy if exists tenant_read on desk_visibility/);
  assert.match(sql, /desk_id in \(select desk_id from users where id = auth\.uid\(\)/);
  assert.match(sql, /role = 'owner'/);
  assert.doesNotMatch(
    sql, /for all|with check/,
    "0031 narrows a SELECT policy; it must not hand back any write path",
  );
});

test("desk_visibility DML stays revoked from tenant JWTs", () => {
  // The whole design depends on the route being the only writer. RLS scopes
  // rows; grants scope writes. If this revoke is ever dropped, an analyst can
  // PostgREST their own desk's sibling_layer to true and the owner check in
  // /api/admin becomes decorative.
  assert.match(
    migration("0027"),
    /revoke insert, update, delete on desk_visibility from anon, authenticated/,
  );
});
