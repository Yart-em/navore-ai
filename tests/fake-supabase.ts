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

export interface FakeWrite {
  table: string;
  op: "insert" | "upsert" | "update" | "delete";
  row: Record<string, unknown> | Record<string, unknown>[] | undefined;
}

export interface FakeDb {
  db: SupabaseClient;
  writes: FakeWrite[];
  /** Every write to one table, in order. */
  to(table: string): FakeWrite[];
}

export interface FakeOptions {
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

  const builder = (table: string) => {
    const error = opts.errors?.[table] ?? null;
    // What awaiting this chain resolves to. A write replaces it, so
    // `.insert(row).select("*").single()` gets the row back rather than the
    // table — which is how the real client behaves and what every insert path
    // here reads its return value from.
    let payload: unknown = tables[table] ?? [];

    const proxy: unknown = new Proxy({}, {
      get(_target, prop) {
        // Symbols must NOT come back as callables, or `await` and any
        // accidental string coercion start behaving like query methods.
        if (typeof prop === "symbol") return undefined;
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            resolve({
              data: error ? null : payload,
              error,
              count: error ? null : rows.length,
            });
          };
        }
        return (...args: unknown[]) => {
          if (prop === "insert" || prop === "upsert" || prop === "update" || prop === "delete") {
            const row = args[0] as Record<string, unknown> | undefined;
            writes.push({ table, op: prop, row });
            // An insert resolves to what it wrote; a delete to nothing.
            payload = prop === "delete" ? [] : (row ?? []);
          }
          if (prop === "single" || prop === "maybeSingle") {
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
    db: { from: (t: string) => builder(t) } as unknown as SupabaseClient,
    writes,
    to: (table: string) => writes.filter((w) => w.table === table),
  };
}
