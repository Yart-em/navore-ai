/**
 * The 2026-08-09 order-text repair: pre-change heard rows get the order's
 * own words stamped from the raw, idempotently — a stamped row never
 * rescans, a missing raw counts loudly, the live path's stamp wins races.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { repairOrderTexts, ORDER_TEXT_CAP } from "../lib/mining/order-text-repair";

type Row = Record<string, unknown>;

/** Purpose-built fake: arrow-path filters resolved against terms jsonb. */
function fakeDb(orders: Row[], messages: Row[]) {
  const updates: { id: string; terms: Record<string, unknown> }[] = [];
  const arrow = (r: Row, col: string): unknown => {
    const m = /^(\w+)->>(\w+)$/.exec(col);
    if (!m) return r[col];
    return (r[m[1]] as Record<string, unknown> | null)?.[m[2]] ?? null;
  };
  const client = {
    from(table: string) {
      const rows = table === "cargo_orders" ? orders : messages;
      const filters: [string, string, unknown][] = [];
      let op = "select";
      let payload: Row | null = null;
      const match = (r: Row) => filters.every(([m, col, v]) => {
        if (m === "eq") return String(arrow(r, col)) === String(v);
        if (m === "is") return v === null ? arrow(r, col) == null : arrow(r, col) != null;
        if (m === "gte") return String(arrow(r, col) ?? "") >= String(v);
        return true;
      });
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "is", "gte", "select", "limit"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m === "eq" || m === "is" || m === "gte") filters.push([m, String(a), c ?? (m === "is" ? null : a)]); return chain(); };
      }
      // eq/gte carry (col, val); is carries (col, null) — fix the arg mapping
      b.eq = (col: string, v: unknown) => { filters.push(["eq", col, v]); return chain(); };
      b.is = (col: string, v: unknown) => { filters.push(["is", col, v]); return chain(); };
      b.gte = (col: string, v: unknown) => { filters.push(["gte", col, v]); return chain(); };
      b.update = (p: Row) => { op = "update"; payload = p; return chain(); };
      b.maybeSingle = () => Promise.resolve({ data: rows.find(match) ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => {
        if (op === "update") {
          for (const r of rows.filter(match)) {
            Object.assign(r, payload);
            updates.push({ id: String(r.id), terms: (payload!.terms ?? {}) as Record<string, unknown> });
          }
          return Promise.resolve({ data: null, error: null }).then(ok);
        }
        return Promise.resolve({ data: rows.filter(match), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, updates };
}

const order = (id: string, terms: Record<string, unknown>): Row => ({
  id, status: "heard", terms: { source: "desk_evidence", ...terms },
});

test("repair stamps the capped text from the raw; stamped and textless rows behave correctly", async () => {
  const long = "ORDER FULL TEXT ".repeat(1000); // > cap
  const db = fakeDb(
    [
      order("o-1", { source_message_id: "m-1", heard_at: "2026-08-07T08:00:00Z" }),
      order("o-2", { source_message_id: "m-2", heard_at: "2026-08-07T09:00:00Z", source_text: "already there" }),
      order("o-3", { heard_at: "2026-08-07T10:00:00Z" }), // no source_message_id
      order("o-4", { source_message_id: "m-4", heard_at: "2026-08-05T09:00:00Z" }), // before `since`
    ],
    [
      { id: "m-1", raw_ref: "r2://raw/m-1" },
      { id: "m-4", raw_ref: "r2://raw/m-4" },
    ],
  );
  const stats = await repairOrderTexts(db.client as never, {
    since: "2026-08-07",
    readRaw: async (ref) => ({ ref }),
    toText: (raw) => ((raw as { ref: string }).ref === "r2://raw/m-1" ? long : "other"),
  });
  assert.equal(stats.scanned, 2, "o-2 (stamped) and o-4 (before since) never scan");
  assert.equal(stats.repaired, 1);
  assert.equal(stats.no_message, 1, "o-3 counted loudly, not fatal");
  assert.equal(db.updates.length, 1);
  assert.equal(db.updates[0].id, "o-1");
  const t = db.updates[0].terms;
  assert.equal(String(t.source_text).length, ORDER_TEXT_CAP, "capped at the extractor's number");
  assert.ok(t.source_text_repaired_at, "the repair is dated — provenance for the stamp");
  assert.equal(t.source_message_id, "m-1", "existing terms keys survive the merge");
});

test("a missing raw counts as no_raw and the run continues", async () => {
  const db = fakeDb(
    [order("o-1", { source_message_id: "m-1" }), order("o-2", { source_message_id: "m-2" })],
    [{ id: "m-2", raw_ref: "r2://raw/m-2" }], // m-1 has no message row at all
  );
  const stats = await repairOrderTexts(db.client as never, {
    readRaw: async () => ({}),
    toText: () => "the words",
  });
  assert.equal(stats.no_raw, 1);
  assert.equal(stats.repaired, 1);
  assert.equal(stats.errors.length, 0);
});
