/**
 * The nightly client-profile derivation, RUN rather than read.
 *
 * Everything in this file exists because of one defect class: `codeToRegion`
 * was read inside a `.map()` forty lines above its own `const`, which is a
 * temporal dead zone and therefore a `ReferenceError` — not a wrong number, a
 * crash. It killed the whole nightly run at the first tenant holding one live
 * cargo order, and `client_profiles` is read on every chat turn, so every desk
 * ran profile-less until someone looked at the worker logs.
 *
 * `tsc --noEmit` was green: TS2448 does not fire through a nested arrow. No
 * test touched the function, because it called `supabaseAdmin()` itself and
 * there is no database here. So the fix is not only the move — it is making the
 * function runnable, and running it.
 *
 * `fakeSupabase` is deliberately dumb: every PostgREST filter is a no-op and
 * every read returns the table verbatim. It cannot check a `where` clause, and
 * it is not trying to. What it proves is that the code PATH executes end to end
 * on realistic shapes, which is exactly the thing nothing else here could do.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { runClientProfileDerivation } from "../lib/pipeline/client-profile";
import { fakeSupabase, type FakeRows } from "./fake-supabase";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DESK = "22222222-2222-4222-8222-222222222222";

/** A year out, so the laycan filter treats these as live however long this sits. */
const FUTURE = new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10);

function busyTenant(): FakeRows {
  return {
    desks: [{ id: DESK, tenant_id: TENANT }],
    // Two orders on the same lane so it clears MIN_LANE_N and `laneCodes` is
    // non-empty — an empty lane set skips the ports read entirely and would
    // have walked straight past the dead zone.
    cargo_orders: [
      {
        id: "o1", load_port: "EGALY", disch_port: "USNYC", laycan_from: "2026-08-01",
        laycan_to: FUTURE, status: "active", stem_qty: 55_000, terms: { cargo: "urea" },
      },
      {
        id: "o2", load_port: "EGALY", disch_port: "USNYC", laycan_from: "2026-09-01",
        laycan_to: FUTURE, status: "active", stem_qty: 60_000, terms: { cargo: "urea" },
      },
    ],
    estimates: [{ inputs: { load_port: "EGALY", disch_port: "USNYC" } }],
    fixtures: [{ imo: "9123456", fixed_on: "2026-06-01", disputed: false }],
    corrections: [
      { field: "terms.cargo", old_value: "fert", new_value: "urea", source: null },
    ],
    market_cells: [
      { id: 7, vessel_class: "supramax", route_id: 3, routes: { load_region_id: 1, disch_region_id: 2 } },
    ],
    regions: [{ id: 1, name: "Med" }, { id: 2, name: "USAC" }],
    ports: [
      { unlocode: "EGALY", name: "Alexandria", region_id: 1 },
      { unlocode: "USNYC", name: "New York", region_id: 2 },
    ],
    negotiations: [{ id: "n1", state: {}, ladder_events: [], cargo_order_id: "o1" }],
    companies: [{ id: "c1", name: "Acme Chartering", role: "charterer" }],
    client_profiles: [],
    audit_log: [],
  };
}

test("the derivation runs to completion for a tenant with a live cargo order", async () => {
  // THE REGRESSION. Before the fix this threw
  // `ReferenceError: Cannot access 'codeToRegion' before initialization`
  // on the `active` map — a throw, not the `continue` the rest of the loop
  // uses, so one busy tenant took the entire nightly run down with it.
  const fake = fakeSupabase(busyTenant());
  const stats = await runClientProfileDerivation(fake.db);

  assert.equal(stats.errors.length, 0, `no errors: ${stats.errors.join("; ")}`);
  assert.equal(stats.tenants, 1);
  assert.equal(stats.desks_written, 1, "the desk's profile was written");
  assert.equal(fake.to("client_profiles").length, 1);
});

test("a live order carries its resolved regions, not just the port codes", async () => {
  // The dead-zone read was not decorative — but be precise about who reads it.
  // `lib/watcher/score.ts` currently scores on `load_port`/`disch_port` and
  // falls back to parsing the label, so `load_region`/`disch_region` are
  // WRITE-ONLY today; they exist so that parse can go away, and they are noted
  // for the watcher's owner in HANDOFF. What this test protects is that the
  // resolution HAPPENS: a "fix" that moved the declaration but left the map
  // empty would write nulls here and still pass the crash test above.
  const fake = fakeSupabase(busyTenant());
  await runClientProfileDerivation(fake.db);

  const profile = fake.to("client_profiles")[0].row as Record<string, unknown>;
  const active = profile.active_inquiries as Record<string, unknown>[];
  assert.equal(active.length, 2);
  assert.equal(active[0].load_port, "EGALY");
  assert.equal(active[0].load_region, "Med", "resolved from ports.region_id");
  assert.equal(active[0].disch_region, "USAC");
  assert.equal(active[0].label, "EGALY→USNYC 55000mt laycan 08-01");

  // And the region map is still doing its other job downstream.
  assert.deepEqual(profile.watched_cells, [7], "Med→USAC is a cell this desk trades");
  assert.deepEqual(profile.watched_ports, ["EGALY", "USNYC"]);
});

test("a tenant with no lanes writes an empty profile rather than crashing or inventing one", async () => {
  // The other side of the same ordering: with no lanes, `laneCodes` is empty,
  // the ports read is skipped, and `codeToRegion` stays empty. Everything
  // downstream must still be defined.
  const rows = busyTenant();
  rows.cargo_orders = [
    {
      id: "o1", load_port: "EGALY", disch_port: "USNYC", laycan_from: "2026-08-01",
      laycan_to: FUTURE, status: "active", stem_qty: 55_000, terms: { cargo: "urea" },
    },
  ];
  rows.estimates = [];

  const fake = fakeSupabase(rows);
  const stats = await runClientProfileDerivation(fake.db);

  assert.equal(stats.errors.length, 0);
  assert.equal(stats.desks_written, 1);
  const profile = fake.to("client_profiles")[0].row as Record<string, unknown>;
  assert.deepEqual(profile.lanes, [], "one order is below the observation floor");
  assert.deepEqual(profile.watched_cells, []);
  const active = profile.active_inquiries as Record<string, unknown>[];
  assert.equal(active.length, 1, "the order is still a live inquiry");
  // A one-off stem is exactly when a desk most wants the relevance watcher
  // awake, so the port is still resolved to its region even though the lane is
  // below the observation floor. The lanes decide what is WATCHED; they do not
  // decide what can be NAMED. (This assertion previously pinned the opposite,
  // which made a gap read as a decision.)
  assert.equal(active[0].load_region, "Med", "a below-floor lane still names its region");
  assert.equal(active[0].disch_region, "USAC");
  assert.ok(
    stats.warnings.some((w) => w.includes("no lanes met")),
    "and the empty picture is stated rather than passed off as a pattern",
  );
});

test("no desks is a warning and a clean exit, not an error", async () => {
  const fake = fakeSupabase({ desks: [] });
  const stats = await runClientProfileDerivation(fake.db);
  assert.equal(stats.tenants, 0);
  assert.equal(stats.desks_written, 0);
  assert.equal(stats.errors.length, 0);
  assert.equal(fake.to("client_profiles").length, 0);
});
