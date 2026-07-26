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

import type { SupabaseClient } from "@supabase/supabase-js";

export type FakeRows = Record<string, Record<string, unknown>[]>;

/**
 * Columns each table is allowed to be asked for.
 *
 * PostgREST rejects the WHOLE query when a select names a column the table does
 * not have, and that is one of the few production failures a stub like this can
 * actually reproduce — so it does. Without it, a test asserting "the seed reads
 * only columns `estimates` has" passed against a select with a bogus column in
 * it, because `.select()` was a no-op that returned the table verbatim. A test
 * that cannot fail is worse than no test: it reads as coverage.
 *
 * Only tables under test need an entry. An unlisted table is unchecked, which
 * is honest — it says "nothing is asserted here" rather than pretending.
 */
const KNOWN_COLUMNS: Record<string, string[]> = {
  // 0001. Notably NO `graph_version` — the revision seed named it once and it
  // would have 500'd the first POST for every estimate.
  estimates: [
    "id", "tenant_id", "cargo_order_id", "inputs", "outputs", "engine_version",
    "created_by", "created_at",
  ],
  // 0001 + 0025.
  estimate_revisions: [
    "id", "tenant_id", "estimate_id", "parent_revision_id", "revision_no",
    "inputs", "outputs", "edited_fields", "edit_classes", "engine_version",
    "graph_version", "created_by", "source", "created_at",
    "confirmed", "confirmed_at", "confirmed_by",
    "retracted_at", "retracted_by", "retraction_reason",
  ],
  corrections: [
    "id", "tenant_id", "target_ref", "field", "old_value", "new_value",
    "source", "created_by", "created_at", "eval_case_ref",
  ],
};

/**
 * PostgREST's select grammar, reduced to what this codebase writes: a
 * comma-separated list, optionally with `table(col, col)` embeds and a
 * `count`/`head` options object handled by the caller. Embeds are skipped —
 * their columns belong to the other table.
 */
function unknownColumns(table: string, cols: string): string[] {
  const known = KNOWN_COLUMNS[table];
  if (!known || cols.trim() === "*") return [];
  const bare = cols.replace(/\w+\s*\([^)]*\)/g, "");
  return bare
    .split(",")
    .map((c) => c.trim().split(/\s|:/)[0])
    .filter((c) => c.length > 0 && c !== "*")
    .filter((c) => !known.includes(c));
}

export interface FakeWrite {
  table: string;
  op: "insert" | "upsert" | "update" | "delete";
  row: Record<string, unknown> | Record<string, unknown>[] | undefined;
}

export interface FakeDb {
  db: SupabaseClient;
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
   * Per-table error, returned by every read and write on it. `{message, code}`
   * matches what the callers actually branch on — Supabase errors are VALUES,
   * not throws, which is its own recurring source of defects here.
   */
  errors?: Record<string, { message: string; code?: string }>;
}

export function fakeSupabase(
  tables: FakeRows,
  opts: FakeOptions = {},
): FakeDb {
  const writes: FakeWrite[] = [];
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
            const row = args[0] as Record<string, unknown> | undefined;
            writes.push({ table, op: prop, row });
            // An insert resolves to what it wrote; a delete to nothing. An
            // UPDATE resolves to a LIST, because `.update().select()` returns
            // `[]` on zero rows — the distinction several callers here branch on.
            payload = prop === "delete" ? []
              : prop === "update" ? (row === undefined ? [] : [row])
                : (row ?? []);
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
        const handler = opts.rpc?.[name];
        if (!handler) {
          throw new Error(
            `fakeSupabase: rpc("${name}") was called but no stub was given — ` +
            `pass { rpc: { "${name}": () => ({ status: "…" }) } } and assert on it`,
          );
        }
        return { data: handler(params), error: null };
      },
    } as unknown as SupabaseClient,
    rpcCalls,
    writes,
    to: (table: string) => writes.filter((w) => w.table === table),
  };
}
