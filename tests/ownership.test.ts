import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ownershipFromVendor, syncOwnership } from "../lib/discovery/ownership";
import { fakeSupabase } from "./fake-supabase";

/**
 * X16.1 ownership lane: vendor mapping (documented names, string built_year),
 * refresh + persist, operator sync, the registry-name alias lane. fetch is
 * stubbed; the assertable surface is the mapping and WHICH columns are written.
 */

const REAL_FETCH = globalThis.fetch;
const KEY = "DATALASTIC_API_KEY";

beforeEach(() => { process.env[KEY] = "test-key"; });
afterEach(() => { globalThis.fetch = REAL_FETCH; delete process.env[KEY]; });

const ownershipPayload = (row: Record<string, unknown>) => ({
  data: [row],
  meta: { duration: 0.01, endpoint: "/api/maritime_reports/ownership", success: true },
});

const VERTOM_ROW = {
  id: 1, imo: "9558050", vessel_name: "KIMBERLY C",
  beneficial_owner: "Vertom Group", beneficial_owner_country: "Netherlands",
  operator: "Vertom Group", operator_country: "Netherlands",
  flag_name: "Netherlands", vessel_type_code: "Bulk", built_year: "2010",
  buyer: null, dwt_design: 11800, class1_code: "BV",
  technical_manager: "Vertom Group", technical_manager_country: "Netherlands",
  commercial_manager: "Vertom Group", commercial_manager_country: "Netherlands",
  modified_at: "2026-01-01T00:00:00Z",
};

test("vendor mapping: documented field names, built_year as STRING, nulls stay null", () => {
  const rec = ownershipFromVendor(9558050, VERTOM_ROW);
  assert.equal(rec.registered_name, "KIMBERLY C");
  assert.equal(rec.commercial_manager, "Vertom Group");
  assert.equal(rec.commercial_manager_country, "Netherlands");
  assert.equal(rec.built_year, 2010); // the vendor sends it as a string
  assert.equal(rec.dwt, 11800);
  assert.equal(rec.class_society, "BV");
  // the HENKE class: all parties null is honest data, not a parse failure
  const henke = ownershipFromVendor(1234567, { ...VERTOM_ROW, imo: "1234567", beneficial_owner: null, operator: null, technical_manager: null, commercial_manager: null });
  assert.equal(henke.commercial_manager, null);
  assert.equal(henke.beneficial_owner, null);
});

test("syncOwnership: record upserted registry_confirmed, operator synced, AIS-name divergence aliased", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(ownershipPayload(VERTOM_ROW)), { status: 200 })) as typeof fetch;
  const { db, writes } = fakeSupabase({
    vessels: [{ imo: 9558050, name: "SEA KEEL" }], // broadcasts a different name
  });
  const stats = await syncOwnership(db, [9558050]);
  assert.equal(stats.fetched, 1);
  assert.equal(stats.stored, 1);
  assert.equal(stats.errors.length, 0);

  const own = writes.find((w) => w.table === "vessel_ownership" && w.op === "upsert")!.row as Record<string, unknown>;
  assert.equal(own.confirmation_tier, "registry_confirmed");
  assert.equal(own.source, "datalastic_ownership_addon");
  assert.equal(own.commercial_manager, "Vertom Group");

  const op = writes.find((w) => w.table === "vessels" && w.op === "update")!.row as Record<string, unknown>;
  assert.equal(op.operator_name, "Vertom Group");
  assert.equal(op.operator_source, "datalastic_ownership_addon");

  // registry says KIMBERLY C, AIS broadcasts SEA KEEL — the alias lane records it
  const alias = writes.find((w) => w.table === "vessel_aliases");
  assert.ok(alias, "a divergent registry name must land in vessel_aliases");
  assert.equal((alias.row as Record<string, unknown>).alias, "KIMBERLY C");
  assert.equal(stats.aliases_written, 1);
});

test("syncOwnership: no alias when the registry name matches; 404 = honest not-covered", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(ownershipPayload(VERTOM_ROW)), { status: 200 })) as typeof fetch;
  const same = fakeSupabase({ vessels: [{ imo: 9558050, name: "kimberly c" }] });
  const s1 = await syncOwnership(same.db, [9558050]);
  assert.equal(s1.aliases_written, 0);
  assert.ok(!same.writes.some((w) => w.table === "vessel_aliases"));

  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
  const { db, writes } = fakeSupabase({});
  const s2 = await syncOwnership(db, [7740491]);
  assert.equal(s2.not_covered, 1);
  assert.equal(s2.stored, 0);
  assert.equal(s2.errors.length, 0); // a 404 is free and honest, not an error
  assert.ok(!writes.some((w) => w.table === "vessel_ownership"));
});

test("syncOwnership: a vendor failure is a named error, never a stored guess", async () => {
  globalThis.fetch = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
  const { db, writes } = fakeSupabase({});
  const stats = await syncOwnership(db, [9439566]);
  assert.equal(stats.stored, 0);
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0], /429/);
  assert.ok(!writes.some((w) => w.table === "vessel_ownership"));
});

test("the lane fails closed without DATALASTIC_API_KEY", async () => {
  delete process.env[KEY];
  const { db } = fakeSupabase({});
  await assert.rejects(() => syncOwnership(db, [9558050]), /not configured|not set/i);
});

test("a row for a DIFFERENT imo is never attributed to the one requested", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(ownershipPayload({ ...VERTOM_ROW, imo: "1111111", vessel_name: "WRONG VESSEL" })), { status: 200 })) as typeof fetch;
  const { db, writes } = fakeSupabase({});
  const stats = await syncOwnership(db, [9558050]);
  assert.equal(stats.stored, 0);
  assert.equal(stats.not_covered, 1);
  assert.match(stats.not_covered_detail[0], /imo_mismatch/);
  assert.ok(!writes.some((w) => w.table === "vessel_ownership"), "a wrong-vessel row must never reach the registry_confirmed table");
});

test("a vessel the registry has never seen gets an IMO-keyed stub BEFORE the paid record lands", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(ownershipPayload(VERTOM_ROW)), { status: 200 })) as typeof fetch;
  const { db, writes } = fakeSupabase({ vessels: [] }); // no vessel row
  const stats = await syncOwnership(db, [9558050]);
  assert.equal(stats.stubs_created, 1);
  assert.equal(stats.stored, 1);
  const stub = writes.find((w) => w.table === "vessels" && (w.op === "insert" || w.op === "upsert"))!.row as Record<string, unknown>;
  assert.equal(stub.imo, 9558050);
  assert.equal(stub.name, "KIMBERLY C", "the stub takes the REGISTRY name, never an invented one");
  // order matters: the stub precedes the ownership upsert (the FK demands it)
  const stubIdx = writes.findIndex((w) => w.table === "vessels");
  const ownIdx = writes.findIndex((w) => w.table === "vessel_ownership");
  assert.ok(stubIdx < ownIdx);
});
