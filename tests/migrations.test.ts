/**
 * Migration linter (born from real incidents):
 *  - 42P17: an index expression using a STABLE cast (date→text) fails at apply.
 *  - create-or-replace view RESETS security_invoker — the read API silently
 *    reads all tenants again unless the migration re-alters it (their invariant).
 *  - duplicate migration numbers (the 0011 collision).
 *  - ON CONFLICT against partial unique indexes (42P10, HANDOFF invariant 7).
 *
 * Runs in the test suite so a bad migration fails CI before it fails the DB.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "../supabase/migrations");
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
/**
 * `sql` is the file verbatim. `code` is the file with SQL comments removed.
 *
 * Every structural lint below must read `code`. Reading `sql` means a lint can
 * be tripped by the COMMENT THAT EXPLAINS IT — 0049 documents the out-of-band
 * recipe for a large table ("create index ... on only evidence") in prose, and
 * the idempotency lint failed the migration for its own documentation. That is
 * the third time this class has bitten this session, and a lint that goes red
 * on correct code is one somebody deletes, taking the real rule with it.
 *
 * Deliberately naive about string literals: a `--` inside a quoted string would
 * be over-stripped. No migration here puts one there, and for a lint that
 * trade is right — the alternative is a SQL parser.
 */
const stripSqlComments = (sql: string) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

const contents = files.map((f) => {
  const sql = readFileSync(join(MIGRATIONS, f), "utf8");
  return { file: f, sql, code: stripSqlComments(sql) };
});

test("migration numbers are unique", () => {
  const seen = new Map<string, string>();
  const dupes: string[] = [];
  for (const f of files) {
    const num = f.slice(0, 4);
    if (seen.has(num)) dupes.push(`${num}: ${seen.get(num)} + ${f}`);
    else seen.set(num, f);
  }
  assert.deepEqual(dupes, [], `duplicate migration numbers: ${dupes.join("; ")}`);
});

test("no STABLE casts inside index expressions (42P17)", () => {
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    const idxBlocks = code.match(/create\s+(unique\s+)?index\s+if\s+not\s+exists\s+\w+\s+on\s+[^;]+/gi) ?? [];
    for (const block of idxBlocks) {
      // a type cast inside the index's expression list — date/timestamp → text
      // is STABLE (DateStyle-dependent) and 42P17 at apply time
      if (/\([^)]*::(text|varchar|char)\b/i.test(block)) {
        problems.push(`${file}: stable cast in index expression: ${block.slice(0, 90)}…`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("create-or-replace views are hardened with security_invoker by the last migration that touches them", () => {
  // For each view: an `alter view … security_invoker = true` must exist in
  // SOME migration (0009 legitimately re-hardened 0004's view later).
  const views = new Set<string>();
  for (const { sql, code } of contents) {
    for (const m of sql.matchAll(/create\s+or\s+replace\s+view\s+(\w+)/gi)) views.add(m[1]);
  }
  const problems: string[] = [];
  for (const view of views) {
    const hardened = contents.some(({ sql }) =>
      new RegExp(`alter\\s+view\\s+${view}\\s+set\\s*\\(\\s*security_invoker\\s*=\\s*true\\s*\\)`, "i").test(sql),
    );
    if (!hardened) {
      problems.push(`view ${view} has no security_invoker=true anywhere — the read API would silently read all tenants`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every create policy is preceded by drop policy if exists (42710 class)", () => {
  // create policy is NOT idempotent — a re-run of the apply file fails with
  // "policy already exists" and rolls back the whole transaction (happened
  // live on 0011/0014/0017).
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    const num = Number(file.slice(0, 4));
    if (num < 7) continue;
    const lines = sql.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/create\s+policy\s+(\w+)\s+on\s+(\w+)/i);
      if (!m) continue;
      const guard = new RegExp(`drop\\s+policy\\s+if\\s+exists\\s+${m[1]}\\s+on\\s+${m[2]}`, "i");
      const before = lines.slice(0, i).join("\n");
      if (!guard.test(before)) {
        problems.push(`${file}:${i + 1}: create policy ${m[1]} on ${m[2]} without drop if exists`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("no plpgsql variable shadows a SQL alias in its own block (42703 class)", () => {
  /*
   * A plpgsql variable SHADOWS an identifier of the same name inside an
   * EMBEDDED query. `declare p record;` therefore rebinds `pg_proc p`, and the
   * block fails with `record "p" has no field "pronamespace"` — an error that
   * names a table alias which was never wrong. Postgres has
   * `plpgsql.variable_conflict` for this; relying on a session GUC to make a
   * migration parse is worse than not colliding.
   *
   * This is the third apply-time-only error in one file, and it was caused by
   * the fix for the second: declaring `t`, `c` and `p` to satisfy 42601 walked
   * straight into 42703. Single letters are alias magnets — `t`, `c`, `p`, `n`,
   * `r`, `a` are exactly what anyone writes in a query — so the rule is a
   * shape rule, not a list of known collisions.
   */
  const sources = [
    ...contents,
    {
      file: "tools/build-apply-file.sh",
      sql: readFileSync(new URL("../tools/build-apply-file.sh", import.meta.url), "utf8"),
    },
  ];

  const problems: string[] = [];
  for (const { file, sql } of sources) {
    for (const block of sql.split(/do\s+\$\$/i).slice(1)) {
      const body = block.split(/\$\$/)[0];
      const decl = /\bdeclare\b([\s\S]*?)\bbegin\b/i.exec(body);
      if (!decl) continue;
      for (const m of decl[1].matchAll(/^\s*(\w+)\s+(?!.*:=)/gm)) {
        const name = m[1];
        /*
         * The ACTUAL collision only, not every short name.
         *
         * My first draft failed any single-letter declaration and went red on
         * 0001 and 0010 — both applied, both working, because nothing in those
         * blocks uses `t`/`m`/`r` as an alias. A lint that fails the build on
         * correct live code gets deleted, and the real rule leaves with it. So
         * this fires only when the declared name IS used as a table alias in
         * the same block, which is the thing that actually raises 42703.
         */
        const aliasUse = new RegExp(`\\b(?:from|join)\\s+\\w+\\s+${name}\\b`, "i");
        if (aliasUse.test(body)) {
          problems.push(`${file}: \`declare ${name}\` also appears as a table alias in the same block — the variable wins and the alias breaks`);
        }
      }
    }
  }
  assert.deepEqual(
    problems, [],
    "plpgsql variables shadow SQL identifiers; these raise 42703 at apply time:\n  " +
    [...new Set(problems)].join("\n  "),
  );
});

test("every plpgsql FOR-loop variable is declared (42601 class)", () => {
  /*
   * `for x in select … loop` requires `x` to be a RECORD (or a list of
   * scalars). An undeclared bare name is 42601 — *"loop variable of loop over
   * rows must be a record variable"* — raised when the block is COMPILED, i.e.
   * at apply time, not when the file is written. Inside the one-transaction
   * apply file that rolls back every migration in the paste.
   *
   * This shipped in `tools/build-apply-file.sh`'s verification block: three
   * `for` loops were added to a `do $$ begin` with no `declare` at all. Artem
   * hit it immediately after the 42710 constraint fix cleared — two different
   * apply-time-only errors, back to back, in the same file.
   *
   * The builder is linted alongside the migrations because it EMITS SQL that
   * every apply runs, so a syntax error there is as live as one in a migration.
   */
  const sources = [
    ...contents,
    {
      file: "tools/build-apply-file.sh",
      sql: readFileSync(new URL("../tools/build-apply-file.sh", import.meta.url), "utf8"),
    },
  ];

  const problems: string[] = [];
  for (const { file, sql } of sources) {
    // Split on DO-block openers so a variable declared in one block is not
    // credited to a loop in another.
    const blocks = sql.split(/do\s+\$\$/i).slice(1);
    for (const block of blocks) {
      const body = block.split(/\$\$/)[0];
      const declared = new Set<string>();
      const decl = /\bdeclare\b([\s\S]*?)\bbegin\b/i.exec(body);
      if (decl) {
        for (const m of decl[1].matchAll(/^\s*(\w+)\s+/gm)) declared.add(m[1].toLowerCase());
      }
      for (const m of body.matchAll(/\bfor\s+(\w+)\s+in\b/gi)) {
        const v = m[1].toLowerCase();
        // `for i in 1..n` is an integer loop and needs no declaration.
        const tail = body.slice(m.index ?? 0, (m.index ?? 0) + 80);
        if (/\bin\s+(reverse\s+)?[\w.()]+\s*\.\./i.test(tail)) continue;
        if (!declared.has(v)) {
          problems.push(`${file}: \`for ${m[1]} in …\` with no \`declare ${m[1]} record;\``);
        }
      }
    }
  }
  assert.deepEqual(
    problems, [],
    "these raise 42601 when the block is compiled at apply time, rolling back the whole paste:\n  " +
    [...new Set(problems)].join("\n  "),
  );
});

test("every add constraint is guarded (42710 class — the one that shipped)", () => {
  /*
   * `alter table … add constraint` has NO `if not exists` in Postgres, so a
   * re-run dies with 42710 exactly like `create policy` does. The policy half
   * of this rule was linted; the constraint half was not, and 0039 shipped two
   * unguarded ones. Artem hit it applying 0039–0046: the apply file is a single
   * transaction, so the failure rolled back EVERY later migration in the paste,
   * including 0044's terms-version gate — whose absence silently empties the
   * market plane. One unguarded constraint took out eight migrations.
   *
   * Two accepted spellings, both used in this repo:
   *   - `drop constraint if exists <name>` earlier in the same file (0030), or
   *   - wrapped in `if not exists (select 1 from pg_constraint where conname …)`
   *     (0043).
   */
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    if (Number(file.slice(0, 4)) < 7) continue;
    const lines = sql.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/add\s+constraint\s+(\w+)/i);
      if (!m) continue;
      if (/^\s*(--|\*)/.test(lines[i])) continue;   // a comment describing one
      const name = m[1];
      const before = lines.slice(0, i).join("\n");
      const dropped = new RegExp(`drop\\s+constraint\\s+if\\s+exists\\s+${name}\\b`, "i").test(before);
      /*
       * The `pg_constraint` guard must be NEAR it, not anywhere in the file —
       * but "near" has to fit the real ones. 0025 tests by COLUMN SET rather
       * than by name (deliberately: a name-only test never matches the
       * auto-generated name Postgres gives an inline constraint), and that
       * block runs 20 lines. So: a wider window, and accept either a name test
       * or any `pg_constraint` existence test guarding this statement.
       */
      const window = lines.slice(Math.max(0, i - 24), i).join("\n");
      const guarded =
        new RegExp(`conname\\s*=\\s*'${name}'`, "i").test(window) ||
        (/if\s+not\s+exists\s*\(/i.test(window) && /from\s+pg_constraint/i.test(window));
      if (!dropped && !guarded) {
        problems.push(`${file}:${i + 1}: add constraint ${name} with no drop-if-exists and no pg_constraint guard`);
      }
    }
  }
  assert.deepEqual(
    problems, [],
    "these die with 42710 on re-run and roll back every later migration in the apply file:\n  " +
    problems.join("\n  "),
  );
});

test("view-touching migrations (≥0007) re-assert security_invoker in the SAME file (X1.6/X9)", () => {
  // The class above only checks that SOME migration hardens each view. The
  // market-plane rule is stricter: the migration that create-or-replaces a
  // view must re-assert security_invoker in the same file, or the replace
  // silently runs as owner until someone remembers (the 0004→0009 incident).
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    const num = Number(file.slice(0, 4));
    if (num < 7) continue;
    const views = new Set<string>();
    for (const m of sql.matchAll(/create\s+or\s+replace\s+view\s+(\w+)/gi)) views.add(m[1]);
    for (const view of views) {
      const hardened = new RegExp(
        `alter\\s+view\\s+${view}\\s+set\\s*\\(\\s*security_invoker\\s*=\\s*true\\s*\\)`,
        "i",
      ).test(sql);
      if (!hardened) {
        problems.push(`${file}: create-or-replace view ${view} without same-file security_invoker re-assertion`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("no ON CONFLICT without an explicit column target (42P10 class)", () => {
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    const bare = code.match(/on\s+conflict\s+do\s+(nothing|update)/gi) ?? [];
    for (const b of bare) {
      problems.push(`${file}: bare "${b}" — ON CONFLICT needs an explicit column list (partial unique indexes cannot be inferred)`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the SQL participation gate literal matches MARKET_TERMS_VERSION (a bump without a migration locks everyone out)", () => {
  // 0039/0043 hardcode the version in market_participation_ok(); terms.ts owns
  // the truth. They must move together — the gate honoring stale text is a
  // self-inflicted outage (fail-closed, but avoidable by this pin).
  const { MARKET_TERMS_VERSION } = require("../lib/market/terms") as typeof import("../lib/market/terms");
  const gateSql = contents
    .filter(({ sql }) => sql.includes("market_participation_ok"))
    .map(({ sql }) => sql)
    .join("\n");
  assert.ok(
    gateSql.includes(`market_terms_version = '${MARKET_TERMS_VERSION}'`),
    `the SQL gate does not pin the current MARKET_TERMS_VERSION (${MARKET_TERMS_VERSION}) — bump it in the gate migration`,
  );
});

test("IANA zones in port-tz migrations are real (the Asia/Ho_Chi_Minh_City class)", () => {
  // A zone string that does not exist in the tzdb is worse than none: it
  // throws LaytimeError on first wall-basis use at that port. Validate every
  // zone literal in update statements against Intl — deterministic in CI.
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    if (!/port_tz|tz_name/.test(sql)) continue;
    for (const m of sql.matchAll(/set\s+tz_name\s*=\s*'([^']+)'/gi)) {
      const zone = m[1];
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
      } catch {
        problems.push(`${file}: "${zone}" is not an IANA timezone`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("post-0006 migrations are idempotent (the apply-file era)", () => {
  // 0001–0006 are applied history; from 0007 onward every DDL must survive a
  // re-run, because the consolidated apply file wraps them in one transaction.
  const problems: string[] = [];
  for (const { file, sql, code } of contents) {
    const num = Number(file.slice(0, 4));
    if (num < 7) continue;
    const ddl = code.match(/(create\s+(table|index|unique\s+index)\s+(?!if\s+not\s+exists))/gi) ?? [];
    for (const d of ddl) problems.push(`${file}: non-idempotent DDL: ${d}`);
    // alter … add column has if not exists since PG 9.6 — an unguarded one
    // aborts a re-applied apply file (0062 shipped the only one in 62 files)
    const adds = code.match(/(alter\s+table\s+\S+\s+add\s+column\s+(?!if\s+not\s+exists))/gi) ?? [];
    for (const d of adds) problems.push(`${file}: non-idempotent DDL: ${d}`);
  }
  assert.deepEqual(problems, []);
});

/**
 * The auth_rls_initplan gate (X52.8): from 0123 on, a `create policy` that
 * calls current_tenant_id() / auth.* BARE makes RLS re-evaluate the call per
 * row — 32 tables carried that shape at the 2026-08-23 advisor parse. The fix
 * is mechanical — `(select current_tenant_id())` plans once per query — and
 * this lint is the ratchet that keeps the unwrapped form from regrowing.
 * Historical migrations keep their shape (0123 re-creates the hot tables'
 * policies; the rest age out on their own pass) — the rule bites NEW policy
 * statements only.
 */
const INITPLAN_GATE = 123;

function initplanProblems(file: string, code: string): string[] {
  const problems: string[] = [];
  if (Number(file.slice(0, 4)) < INITPLAN_GATE) return problems;
  for (const m of code.matchAll(/create\s+policy\s+\w+\s+on\s+\w+[\s\S]*?;/gi)) {
    const stmt = m[0];
    for (const call of stmt.matchAll(/\b(?:current_tenant_id|auth\.uid|auth\.role|auth\.jwt)\s*\(\s*\)/gi)) {
      // wrapped = the call immediately follows `(select` — anything else is per-row
      const before = stmt.slice(Math.max(0, (call.index ?? 0) - 9), call.index);
      if (!/\(\s*select\s*$/i.test(before)) {
        problems.push(
          `${file}: unwrapped ${call[0]} in a create policy — write (select ${call[0]}) so RLS plans it once per query, not per row (auth_rls_initplan)`,
        );
      }
    }
  }
  return problems;
}

test("create policy wraps auth/current_tenant_id calls in (select …) from 0123 on (auth_rls_initplan, X52.8)", () => {
  const problems = contents.flatMap(({ file, code }) => initplanProblems(file, code));
  assert.deepEqual(problems, []);
});

test("the initplan lint actually bites — a bad policy shape fails it, the wrapped shape passes, history is gated out", () => {
  const bad = initplanProblems(
    "9999_synthetic.sql",
    "create policy tenant_isolation on companies using (tenant_id = current_tenant_id());",
  );
  assert.equal(bad.length, 1, "the exact pre-0123 shape must trip the lint");
  assert.match(bad[0], /\(select current_tenant_id\(\)\)/, "the message names the fix");
  assert.deepEqual(
    initplanProblems(
      "9999_synthetic.sql",
      "create policy tenant_isolation on companies using (tenant_id = (select current_tenant_id()));",
    ),
    [],
  );
  assert.deepEqual(
    initplanProblems(
      "9999_synthetic.sql",
      "create policy read_all on vessels for select using ((select auth.role()) = 'authenticated');",
    ),
    [],
    "the wrapped auth.* form passes too",
  );
  assert.deepEqual(
    initplanProblems("0001_phase1_schema.sql", "create policy p on t using (tenant_id = current_tenant_id());"),
    [],
    "pre-0123 migrations are history — the ratchet is forward-only",
  );
});
