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

// ---------------------------------------------------------------------------
// Per-desk grain (0032). Which picture a desk gets, and why.
// ---------------------------------------------------------------------------

const DESK_B = "44444444-4444-4444-8444-444444444444";

const order = (id: string, deskId: string | null, load: string, disch: string) => ({
  id, desk_id: deskId, load_port: load, disch_port: disch,
  laycan_from: "2026-08-01", laycan_to: FUTURE, status: "active",
  stem_qty: 55_000, terms: { cargo: "urea" },
});

function twoDesks(rows: Record<string, unknown>[]): FakeRows {
  const base = busyTenant();
  return {
    ...base,
    desks: [{ id: DESK, tenant_id: TENANT }, { id: DESK_B, tenant_id: TENANT }],
    cargo_orders: rows,
    estimates: [],
    ports: [
      { unlocode: "EGALY", name: "Alexandria", region_id: 1 },
      { unlocode: "USNYC", name: "New York", region_id: 2 },
      { unlocode: "BRSSZ", name: "Santos", region_id: 3 },
      { unlocode: "CNSHA", name: "Shanghai", region_id: 4 },
    ],
    regions: [
      { id: 1, name: "Med" }, { id: 2, name: "USAC" },
      { id: 3, name: "ECSA" }, { id: 4, name: "FEast" },
    ],
  };
}

const profileFor = (fake: ReturnType<typeof fakeSupabase>, deskId: string) =>
  fake.to("client_profiles")
    .map((w) => w.row as Record<string, unknown>)
    .find((r) => r.desk_id === deskId)!;

test("a desk with enough attributed rows is derived from its OWN rows", async () => {
  // 0032 put `desk_id` on the deal tables, so "every desk in this tenant shares
  // one derived picture" stopped being true. Two desks trading different lanes
  // must not read as one desk trading both — that is the shared picture wearing
  // a per-desk label.
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC")),
    ...Array.from({ length: 5 }, (_, i) => order(`b${i}`, DESK_B, "BRSSZ", "CNSHA")),
  ];
  const fake = fakeSupabase(twoDesks(rows));
  const stats = await runClientProfileDerivation(fake.db);

  assert.equal(stats.errors.length, 0, stats.errors.join("; "));
  assert.equal(stats.desks_own_grain, 2, "both desks cleared the floor");

  const a = profileFor(fake, DESK);
  const b = profileFor(fake, DESK_B);
  assert.deepEqual(a.watched_ports, ["EGALY", "USNYC"]);
  assert.deepEqual(b.watched_ports, ["BRSSZ", "CNSHA"]);
  assert.equal((a.derivation as Record<string, unknown>).grain, "desk");
  assert.equal((b.derivation as Record<string, unknown>).grain, "desk");
  // And neither desk's active inquiries contain the other's stems.
  const aIds = (a.active_inquiries as { id: string }[]).map((i) => i.id);
  assert.equal(aIds.some((id) => id.startsWith("b")), false, "desk A must not hold desk B's stems");
});

test("a desk below the attribution floor gets the tenant picture, labelled as such", async () => {
  // A two-order "desk profile" reads as specific and is noise — worse than the
  // shared picture it replaces, which is at least honestly labelled. The count
  // behind the decision is recorded so the choice is auditable.
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC")),
    order("b0", DESK_B, "BRSSZ", "CNSHA"),
    order("b1", DESK_B, "BRSSZ", "CNSHA"),
  ];
  const fake = fakeSupabase(twoDesks(rows));
  const stats = await runClientProfileDerivation(fake.db);

  assert.equal(stats.desks_own_grain, 1, "only the attributed desk gets its own grain");
  const b = profileFor(fake, DESK_B);
  const d = b.derivation as Record<string, unknown>;
  assert.equal(d.grain, "tenant");
  assert.equal(d.attributed_rows, 2);
  assert.match(String(d.grain_note), /floor 5/);
  // The tenant picture is the union — which is exactly why it must not be
  // labelled "desk".
  assert.deepEqual(b.watched_ports, ["BRSSZ", "CNSHA", "EGALY", "USNYC"]);
});

test("unattributed rows are never folded into a desk's own picture", async () => {
  // Rows written before 0032, and every ingest-derived row, carry a null desk.
  // Treating "we do not know whose this is" as "this desk's" would widen what a
  // desk IS every time attribution failed — the mirror of the mistake the
  // sibling lane refuses about what a desk SEES.
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC")),
    ...Array.from({ length: 5 }, (_, i) => order(`u${i}`, null, "BRSSZ", "CNSHA")),
  ];
  const fake = fakeSupabase(twoDesks(rows));
  await runClientProfileDerivation(fake.db);

  const a = profileFor(fake, DESK);
  assert.equal((a.derivation as Record<string, unknown>).grain, "desk");
  assert.deepEqual(
    a.watched_ports, ["EGALY", "USNYC"],
    "the unattributed Santos lane belongs to the tenant scope, not to this desk",
  );

  // But they are NOT lost: the desk that falls back to the tenant picture sees
  // them, because that is what the tenant scope is for.
  const b = profileFor(fake, DESK_B);
  assert.equal((b.derivation as Record<string, unknown>).grain, "tenant");
  assert.ok((b.watched_ports as string[]).includes("BRSSZ"));
});

test("every field is at the row's own grain, or is NAMED as an exception", async () => {
  // `corrections` carries no desk_id at all (0001 has only `created_by`), and
  // negotiations are counted rather than attributed. A per-desk row that
  // silently implied otherwise would be provenance that is written down and
  // wrong — the failure this file's own window_days comment names.
  //
  // `counts` was the twin this missed: two of its four members switched to desk
  // grain and two did not, so a `grain: "desk"` row reported the whole tenant's
  // fixtures as its own. `fixtures` carries `desk_id` since 0032 and was simply
  // not attributed.
  const rows = Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC"));
  const tables = twoDesks(rows);
  tables.fixtures = [
    { imo: "9000001", desk_id: DESK, fixed_on: "2026-06-01", disputed: false },
    { imo: "9000002", desk_id: DESK_B, fixed_on: "2026-06-02", disputed: false },
    { imo: "9000003", desk_id: null, fixed_on: "2026-06-03", disputed: false },
  ];
  const fake = fakeSupabase(tables);
  await runClientProfileDerivation(fake.db);

  const d = profileFor(fake, DESK).derivation as Record<string, unknown>;
  assert.equal(d.grain, "desk");
  assert.deepEqual(
    d.tenant_grain_fields, ["vocabulary", "side_profile", "counts.corrections"],
    "the exceptions are enumerated, not implied",
  );
  const counts = d.counts as Record<string, number>;
  assert.equal(counts.orders, 5);
  assert.equal(
    counts.fixtures, 1,
    "a desk-grain row counts ITS OWN fixtures — not the tenant's three",
  );

  // The tenant-grain row still counts the tenant's.
  const tenantRow = profileFor(fake, DESK_B).derivation as Record<string, unknown>;
  assert.equal(tenantRow.grain, "tenant");
  assert.equal((tenantRow.counts as Record<string, number>).fixtures, 3);
});

test("the RUN's grain is the weaker of what it actually wrote", async () => {
  // `stats.grain` was initialised "tenant" and never assigned, so the run
  // summary asserted tenant grain while every desk in it got desk grain — the
  // same stale-label defect this change fixes one level down.
  const both = Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC"))
    .concat(Array.from({ length: 5 }, (_, i) => order(`b${i}`, DESK_B, "BRSSZ", "CNSHA")));
  const allDesk = await runClientProfileDerivation(fakeSupabase(twoDesks(both)).db);
  assert.equal(allDesk.desks_own_grain, 2);
  assert.equal(allDesk.grain, "desk", "every profile written was desk-grained");

  const mixed = Array.from({ length: 5 }, (_, i) => order(`a${i}`, DESK, "EGALY", "USNYC"))
    .concat([order("b0", DESK_B, "BRSSZ", "CNSHA")]);
  const partly = await runClientProfileDerivation(fakeSupabase(twoDesks(mixed)).db);
  assert.equal(partly.desks_own_grain, 1);
  assert.equal(partly.grain, "tenant", "one fallback makes the run mixed, so it claims the weaker");
});
