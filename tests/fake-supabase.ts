/**
 * A chainable stand-in for a Supabase query builder.
 *
 * NOT a database. Every PostgREST filter is a no-op, a `select` returns the
 * table verbatim, and an `insert` echoes back what it was handed. It cannot
 * check a `where` clause and it is not trying to.
 *
 * What it is for is the class of defect that this repo keeps shipping and that
 * neither `tsc` nor a pure-function test can see: code that never RUNS. A
 * temporal dead zone in the nightly profile job, a column the writer forgot to
 * pass, a select naming a column the table does not have. Those need the
 * function executed on realistic shapes, and every one of these modules reached
 * for `supabaseAdmin()` itself, so nothing could execute them.
 *
 * Assertions about filters belong against a real database; assertions about
 * WHICH COLUMNS A WRITE CARRIES belong here, and that is what `writes` is for.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { SupabaseClient } from "@supabase/supabase-js";

export type FakeRows = Record<string, Record<string, unknown>[]>;

/**
 * Columns each table has, READ FROM THE MIGRATIONS.
 *
 * PostgREST rejects the WHOLE query when a select names a column the table does
 * not have, and that is one of the few production failures a stub like this can
 * actually reproduce — so it does.
 *
 * The first version of this was a hand-copied list, and it was wrong in BOTH
 * directions on the very first table: it carried `estimates.created_by`, which
 * no migration ever creates, and omitted `estimates.desk_id`, which 0032 adds.
 * So the mechanism built to catch a select that would 500 in production
 * permitted one, and rejected one that was fine. A schema asserted by hand in a
 * second place is a schema that drifts — that is the whole defect class this
 * file exists to catch, reproduced inside the catcher.
 *
 * Parsing the DDL is not elegant, but it cannot disagree with the database:
 * every `create table` body and every `alter table … add column` in
 * `supabase/migrations`, comments stripped first so the prose in them cannot be
 * read as a column. Tables no migration creates are UNCHECKED, which is honest —
 * it says "nothing is asserted here" rather than pretending.
 */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");

let cachedColumns: Record<string, Set<string>> | null = null;

function knownColumns(): Record<string, Set<string>> {
  if (cachedColumns) return cachedColumns;
  const out: Record<string, Set<string>> = {};
  const add = (t: string, c: string) => { (out[t] ??= new Set()).add(c.toLowerCase()); };

  for (const file of readdirSync(MIGRATIONS_DIR).sort()) {
    if (!file.endsWith(".sql")) continue;
    // Block comments FIRST: 0025 documents its taxonomy inside `/** … */`, and
    // reading that as DDL invented columns called `and`, `not` and `then`.
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, "");

    for (const m of sql.matchAll(
      // The body ends at a close paren AT THE START OF A LINE — not at `);`.
      // `evidence` closes with `) partition by range (extracted_at);`, so
      // requiring the semicolon made the lazy match run on to the NEXT table's
      // `);` and swallow `cargo_orders` whole. Its columns then did not exist
      // as far as this stub was concerned, and the profile derivation failed on
      // a select that is perfectly correct — the same false rejection the
      // hand-copied list produced, from the other end.
      /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(\w+)\s*\(([\s\S]*?)\n\s*\)/gi,
    )) {
      const table = m[1].toLowerCase();
      // Split on top-level commas only — `numeric(4,3)` and `references x(id)`
      // both carry commas that are not column boundaries.
      let depth = 0;
      let cur = "";
      const parts: string[] = [];
      for (const ch of m[2]) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        if (ch === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
        cur += ch;
      }
      parts.push(cur);
      for (const part of parts) {
        const t = part.trim();
        if (!t || /^(primary|unique|foreign|constraint|check|exclude|like)\b/i.test(t)) continue;
        const name = /^"?(\w+)"?/.exec(t)?.[1];
        if (name) add(table, name);
      }
    }

    for (const m of sql.matchAll(
      /alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?(\w+)\s+add\s+column\s+(?:if\s+not\s+exists\s+)?"?(\w+)"?/gi,
    )) {
      add(m[1].toLowerCase(), m[2]);
    }
  }
  cachedColumns = out;
  return out;
}

/**
 * PostgREST's select grammar, reduced to what this codebase writes.
 *
 * Embeds (`routes(load_region_id)`) name the OTHER table's columns and are
 * skipped; an alias (`rate:inputs`) names the column on the RIGHT; a JSON arrow
 * (`inputs->>rate`) is a path into a column, so only the head is a column name.
 * Getting any of those backwards fabricates a 42703 on a select that is fine,
 * which is the same failure as missing one, pointed the other way.
 */
function unknownColumns(table: string, cols: string): string[] {
  const known = knownColumns()[table];
  if (!known || cols.trim() === "*") return [];
  // AN EMBED IS `name(...)`, AND BOTH HALVES BELONG TO THE OTHER TABLE.
  //
  // Stripping only the parentheses left the embed's NAME behind as a bare token
  // — `routes(load_region_id, …)` became `routes` — so every select carrying an
  // embed was rejected for a column that was never claimed to be one. The name
  // goes with its parens, and the scan is balanced so a nested embed cannot
  // leave a stray `)` either.
  let bare = "";
  let depth = 0;
  for (const ch of cols) {
    if (ch === "(") {
      if (depth === 0) bare = bare.replace(/[\w$.:]+\s*$/, "");
      depth++;
      continue;
    }
    if (ch === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) bare += ch;
  }
  return bare
    .split(",")
    .map((c) => {
      const t = c.trim();
      if (t.length === 0 || t === "*") return "";
      // `alias:column` — the column is on the right. An embed's alias is
      // followed by nothing once its parens are stripped, so it drops out.
      const afterAlias = t.includes(":") ? t.slice(t.lastIndexOf(":") + 1) : t;
      // `col->>path` / `col->path` — only the head names a column.
      return afterAlias.split(/->>?|\s/)[0].trim();
    })
    .filter((c) => c.length > 0)
    .filter((c) => !known.has(c.toLowerCase()));
}

export interface FakeWrite {
  table: string;
  op: "insert" | "upsert" | "update" | "delete";
  row: Record<string, unknown> | Record<string, unknown>[] | undefined;
}

export interface FakeRead {
  table: string;
  /** The column list, verbatim. */
  cols: string | undefined;
}

export interface FakeDb {
  db: SupabaseClient;
  /**
   * Every `select` issued, in order, INTERLEAVED with `rpcCalls` by `calls`.
   *
   * Reads were not logged at all, and that made a security property
   * untestable: the sibling lane must consult its gate BEFORE it fetches a
   * sibling row, and the only assertion available was over `rpcCalls`, which
   * cannot see a read. A mutation moving the read above the gate passed the
   * whole suite.
   */
  reads: FakeRead[];
  /** Reads and rpcs in one ordered list, so ORDERING is assertable. */
  calls: { kind: "read" | "rpc"; name: string }[];
  writes: FakeWrite[];
  /** Every `rpc()` call, in order. */
  rpcCalls: { name: string; params?: unknown }[];
  /** Every write to one table, in order. */
  to(table: string): FakeWrite[];
}

export interface FakeOptions {
  /** The token holder `db.auth.getUser()` reports. Null means unauthenticated. */
  authUser?: { id: string } | null;
  /** Stubs for `db.rpc(name, params)`. An unstubbed rpc THROWS rather than lying. */
  rpc?: Record<string, (params?: unknown) => unknown>;
  /**
   * Whether an `update` on a table matches a row. Defaults to "the table was
   * seeded non-empty", which is what makes the ZERO-ROW case reachable at all.
   */
  updateMatches?: Record<string, boolean>;
  /**
   * Per-table error, returned by every read and write on it. `{message, code}`
   * matches what the callers actually branch on — Supabase errors are VALUES,
   * not throws, which is its own recurring source of defects here.
   */
  errors?: Record<string, { message: string; code?: string }>;
}

/** Fixed clock for generated `created_at`s, so a run is reproducible. */
const FAKE_EPOCH = Date.parse("2026-01-01T00:00:00.000Z");

export function fakeSupabase(
  tables: FakeRows,
  opts: FakeOptions = {},
): FakeDb {
  const writes: FakeWrite[] = [];
  const reads: FakeRead[] = [];
  const calls: { kind: "read" | "rpc"; name: string }[] = [];
  let generated = 0;
  const rpcCalls: { name: string; params?: unknown }[] = [];

  const builder = (table: string) => {
    let error: { message: string; code?: string } | null = opts.errors?.[table] ?? null;
    // What awaiting this chain resolves to. A write replaces it, so
    // `.insert(row).select("*").single()` gets the row back rather than the
    // table — which is how the real client behaves and what every insert path
    // here reads its return value from.
    let payload: unknown = tables[table] ?? [];
    /** `single()` errors on zero rows where `maybeSingle()` does not. */
    let expectOne = false;

    const proxy: unknown = new Proxy({}, {
      get(_target, prop) {
        // Symbols must NOT come back as callables, or `await` and any
        // accidental string coercion start behaving like query methods.
        if (typeof prop === "symbol") return undefined;
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => {
            // `.single()` on zero rows is PGRST116, not a null row. Resolving it
            // as `{data: null, error: null}` made every "not found" path look
            // like a successful read of nothing.
            if (!error && expectOne && payload === null) {
              error = { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" };
            }
            const rows = Array.isArray(payload) ? payload : [payload];
            resolve({
              data: error ? null : payload,
              error,
              count: error ? null : rows.length,
            });
          };
        }
        return (...args: unknown[]) => {
          if (prop === "select") {
            reads.push({ table, cols: typeof args[0] === "string" ? args[0] : undefined });
            calls.push({ kind: "read", name: table });
          }
          if (prop === "select" && typeof args[0] === "string") {
            // The one production failure a stub can genuinely reproduce.
            const bad = unknownColumns(table, args[0]);
            if (bad.length > 0 && !error) {
              error = {
                message: `column ${table}.${bad[0]} does not exist`,
                code: "42703",
              };
            }
          }
          if (prop === "insert" || prop === "upsert" || prop === "update" || prop === "delete") {
            let row = args[0] as Record<string, unknown> | undefined;
            // SERVER DEFAULTS, for the columns Postgres would fill. An insert
            // that reads its row back with `.select().single()` — which is how
            // every append path here learns the id it just created — got a row
            // with `id: undefined`, so any caller that used that id downstream
            // silently operated on nothing. Deterministic (a counter, not a
            // uuid) because a fake that is not reproducible is not a test.
            if (prop === "insert" && row !== undefined && !Array.isArray(row)) {
              const filled: Record<string, unknown> = { ...row };
              if (filled.id === undefined) filled.id = `${table}_${++generated}`;
              if (filled.created_at === undefined) {
                filled.created_at = new Date(FAKE_EPOCH + generated * 1000).toISOString();
              }
              row = filled;
            }
            writes.push({ table, op: prop, row });
            // An insert resolves to what it wrote; a delete to nothing. An
            // UPDATE resolves to a LIST, because `.update().select()` returns
            // `[]` on zero rows — the distinction several callers here branch on.
            //
            // AND AN UPDATE AGAINST AN EMPTY TABLE MATCHED NOTHING. Echoing the
            // written row back regardless meant the zero-row case could not be
            // produced at all, so the lost-race branch this fake was extended to
            // cover stayed unreachable — a harness that cannot observe the thing
            // it was extended for. `opts.updateMatches` overrides it where a
            // test wants the row-found case on a table it did not seed.
            const matched = opts.updateMatches?.[table]
              ?? (tables[table] ?? []).length > 0;
            payload = prop === "delete" ? []
              : prop === "update" ? (row !== undefined && matched ? [row] : [])
                : (row ?? []);
          }
          // ROW FILTERS ARE HONOURED — for the columns a test actually models.
          //
          // They used to be no-ops, and that made a whole class of security
          // test VACUOUS: the sibling lane excludes rows with a null `desk_id`
          // and rows belonging to the reader's own desk, and deleting either
          // filter changed nothing a test could see. A harness that cannot
          // observe the filter cannot test the boundary the filter IS.
          //
          // LENIENT PER ROW, deliberately: a row that does not carry the column
          // passes through. Most fixtures in this suite model three or four
          // columns and mean "everything else is irrelevant", and making them
          // declare every filtered column to stay visible would turn a stub
          // into a schema. A row that DOES carry the column is filtered on it,
          // which is the case every security assertion depends on.
          const keep = (
            col: string,
            pred: (v: unknown) => boolean,
          ) => {
            if (!Array.isArray(payload)) return;
            payload = payload.filter((r) => {
              const row = r as Record<string, unknown>;
              if (!(col in row)) return true;
              return pred(row[col]);
            });
          };
          if (prop === "eq" && typeof args[0] === "string") {
            keep(args[0], (v) => v === args[1]);
          }
          if (prop === "neq" && typeof args[0] === "string") {
            keep(args[0], (v) => v !== args[1]);
          }
          if (prop === "in" && typeof args[0] === "string" && Array.isArray(args[1])) {
            const set = new Set(args[1] as unknown[]);
            keep(args[0], (v) => set.has(v));
          }
          if (prop === "is" && typeof args[0] === "string") {
            keep(args[0], (v) => (args[1] === null ? v === null || v === undefined : v === args[1]));
          }
          if (prop === "not" && typeof args[0] === "string" && args[1] === "is") {
            keep(args[0], (v) => (args[2] === null ? v !== null && v !== undefined : v !== args[2]));
          }
          // ilike, as PostgREST does it: % wildcards, case-insensitive
          if ((prop === "ilike" || prop === "like") && typeof args[0] === "string") {
            const col = args[0];
            const pattern = String(args[1] ?? "");
            const re = new RegExp(
              "^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$",
              prop === "ilike" ? "i" : "",
            );
            keep(col, (v) => typeof v === "string" && re.test(v));
          }

          // ORDER AND LIMIT ARE HONOURED, unlike every other filter here.
          //
          // Not for fidelity's sake — because callers BUILD ON them. Several
          // reads in `store.ts` query newest-first and then `.reverse()` to get
          // oldest-first, so a stub that ignored `order` handed back a list in
          // exactly the wrong direction and every downstream slice took from
          // the wrong end. That is not a missing assertion, it is a test
          // asserting the opposite of production — the harness-cannot-observe
          // failure with the sign flipped.
          if (prop === "order" && typeof args[0] === "string") {
            const col = args[0];
            const asc = (args[1] as { ascending?: boolean } | undefined)?.ascending !== false;
            if (Array.isArray(payload)) {
              payload = [...payload].sort((a, b) => {
                const av = (a as Record<string, unknown>)[col];
                const bv = (b as Record<string, unknown>)[col];
                if (av === bv) return 0;
                if (av === undefined || av === null) return asc ? -1 : 1;
                if (bv === undefined || bv === null) return asc ? 1 : -1;
                return (av < bv ? -1 : 1) * (asc ? 1 : -1);
              });
            }
          }
          if (prop === "limit" && typeof args[0] === "number" && Array.isArray(payload)) {
            payload = payload.slice(0, args[0]);
          }
          // PostgREST range(from, to) is INCLUSIVE both ends — a pagination
          // loop that never sees its short page reads the table forever
          if (prop === "range" && Array.isArray(payload)) {
            const from = typeof args[0] === "number" ? args[0] : 0;
            const to = typeof args[1] === "number" ? args[1] : undefined;
            payload = payload.slice(from, to != null ? to + 1 : undefined);
          }
          if (prop === "single" || prop === "maybeSingle") {
            expectOne = prop === "single";
            const rows = Array.isArray(payload) ? payload : [payload];
            payload = rows.length > 0 ? rows[0] : null;
          }
          return proxy;
        };
      },
    });
    return proxy;
  };

  return {
    db: {
      from: (t: string) => builder(t),
      // Present so a route driven through this fake does not silently run with
      // a null actor. `resolveActor` swallows a throw and reports "auth service
      // unreachable", which would make every actor assertion vacuous.
      auth: {
        getUser: async () => ({ data: { user: opts.authUser ?? null }, error: null }),
      },
      // Deliberately NOT stubbed to a success value. `rpc` was absent entirely,
      // so a route that calls one died with "db.rpc is not a function" — loud,
      // which is right. A test that means to exercise an RPC must say what it
      // returns, via `opts.rpc`.
      rpc: async (name: string, params?: unknown) => {
        rpcCalls.push({ name, params });
        calls.push({ kind: "rpc", name });
        const handler = opts.rpc?.[name];
        if (!handler) {
          throw new Error(
            `fakeSupabase: rpc("${name}") was called but no stub was given — ` +
            `pass { rpc: { "${name}": () => ({ status: "…" }) } } and assert on it`,
          );
        }
        const out = handler(params);
        // A stub may return an ERROR VALUE, because that is how supabase-js
        // reports a failed rpc — it resolves, it does not reject. Testing only
        // the throwing shape left every `if (error)` branch unreachable, which
        // is the "Supabase errors are values" defect this repo keeps finding,
        // reproduced inside the harness built to catch it.
        if (out !== null && typeof out === "object" && "__error" in (out as object)) {
          return { data: null, error: (out as { __error: { message: string; code?: string } }).__error };
        }
        return { data: out, error: null };
      },
    } as unknown as SupabaseClient,
    rpcCalls,
    reads,
    calls,
    writes,
    to: (table: string) => writes.filter((w) => w.table === table),
  };
}
