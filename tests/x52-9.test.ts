/**
 * X52.9 — the small-standing-items rollup, pinned item by item.
 *
 *  1. summer_draft_m semantic lie (X47.B.16): 0124's view alias
 *     (draught_max_observed_m) + the estimate intake's ASSUMED flag.
 *  2. declared_opens (X42.6): the X42.18 read plane's validity window —
 *     rows past their window read as stale/expired, NAMED, never silently
 *     absent; absorption into the evidence lane is commissioned, not built.
 *  3. find_attempted_at (X35.0): the 7d → 30d backoff ladder at the :51
 *     cron's due-selection (built earlier; pinned here so it can't regress
 *     back into a permanent stamp).
 *  4. reach_basins (X49 follow-through): register_order computes basins for
 *     every new order; the isochrone graph covers the Americas.
 *  5. people_search_results (X47.C.23): 0125's staging table + the X42.16
 *     producer writes there — never near `leads` (SaaS signups).
 *  6. desks.market_role / default_seat (0126): an explicit desk default wins
 *     over any inferred seat; null keeps today's inference exactly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { intakeAtDraft } from "../lib/engine/matching/cargo-spec";
import { DECLARED_OPEN_GRACE_MS, getCapability } from "../lib/copilot/registry";
import { findBackoffDue, FIND_BACKOFF_DAYS } from "../lib/pipeline/vessel-find";
import {
  ISOCHRONE_BASINS, ISOCHRONE_CHOKEPOINTS, ISOCHRONE_STATIC_EDGES,
  ISOCHRONE_MAX_BUYS, ISOCHRONE_POL_BASIN_SPOKES, budgetWalk,
} from "../lib/ais/isochrone";
import { CHOKEPOINT_TOLLS } from "../lib/engine/matching/sea-gate";
import { greatCircleNm } from "../lib/engine/routing/geodesy";
import { resolveSeat, resolveSeatWithDeskDefault, readDeskDefaultSeat } from "../lib/copilot/reasoning-loop";
import { fakeSupabase } from "./fake-supabase";
import type { SupabaseClient } from "@supabase/supabase-js";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── item 1: the summer_draft_m semantic lie (X47.B.16) ─────────────── */

test("X52.9.1: 0124 exposes the honest name via a VIEW alias — the column stays for its readers", () => {
  const mig = read("../supabase/migrations/0124_draught_observed_view.sql");
  assert.ok(mig.includes("X52.9") && mig.includes("X47.B.16"), "the X52.9/X47.B.16 provenance");
  assert.match(mig, /create or replace view vessel_draught_observed/, "the view alias, idempotent");
  assert.match(mig, /summer_draft_m\s+as draught_max_observed_m/, "the honest name aliases the stored value");
  assert.ok(!/alter table vessels\s+rename/i.test(mig) && !/rename column/i.test(mig), "the column is NOT renamed — too many readers");
  assert.match(mig, /alter view vessel_draught_observed set \(security_invoker = true\)/, "the view-hardening doctrine");
  assert.ok(mig.includes("notify pgrst, 'reload schema'"), "the REST-cache reload");
});

test("X52.9.1: the intake flags the AIS-observed mark ASSUMED until a registry summer draft lands", () => {
  // the legacy call shape (no draft_source) keeps its basis VERBATIM
  const legacy = intakeAtDraft({ dwt: 50_000, summer_draft_m: 12.5, allowed_draft_m: 14 });
  assert.equal(
    legacy.basis,
    "allowed 14 m ≥ her 12.5 m marks — she loads full: 50,000 dwt − 1300 t constants (handymax_supramax) = 48,700 mt intake",
    "no flag without the provenance arg — every pre-existing caller is byte-stable",
  );
  // full-load branch flagged
  const observed = intakeAtDraft({ dwt: 50_000, summer_draft_m: 12.5, allowed_draft_m: 14, draft_source: "ais_observed" });
  assert.match(observed.basis, /ASSUMED as the summer marks until a registry summer draft lands/, "the assumed marker rides the full-load basis");
  assert.match(observed.basis, /AIS-OBSERVED max draught/, "what the value IS is named");
  // part-load branch flagged too
  const part = intakeAtDraft({ dwt: 50_000, summer_draft_m: 12.5, allowed_draft_m: 7, draft_source: "ais_observed" });
  assert.match(part.basis, /linear-immersion approximation/, "the approximation flag survives");
  assert.match(part.basis, /ASSUMED as the summer marks until a registry summer draft lands/, "the assumed marker rides the part-load basis");
  // a registry-sourced mark never carries the flag
  const registry = intakeAtDraft({ dwt: 50_000, summer_draft_m: 12.5, allowed_draft_m: 14, draft_source: "registry" });
  assert.equal(registry.basis, legacy.basis, "a registry summer draft retires the assumption");
});

test("X52.9.1: the lane's intake call passes the provenance; the candidates mapping names the alias", () => {
  const lane = read("../lib/engine/matching/x40-lane.ts");
  assert.ok(lane.includes('draft_source: "ais_observed"'), "x40-lane prices the intake with the observed-provenance flag");
  assert.ok(lane.includes("marksAisObserved"), "…only when the marks ARE the registry column (the class-curve estimate carries its own flag)");
  const candidates = read("../lib/engine/matching/candidates.ts");
  assert.ok(candidates.includes("draught_max_observed_m"), "candidates.ts names the honest alias where the lie is read");
});

/* ── item 2: declared_opens validity on the read plane (X42.6/X42.18) ── */

test("X52.9.2: the X42.4 window is one named constant; the absorption is commissioned, not built", () => {
  assert.equal(DECLARED_OPEN_GRACE_MS, 3 * 86_400_000, "X42.4: the window ends 3 days after the last date");
  const registry = read("../lib/copilot/registry.ts");
  assert.ok(registry.includes("ABSORPTION of declared_opens into the evidence lane is\n    // COMMISSIONED"), "the absorption migration is recorded as commissioned");
  assert.ok(!read("../supabase/migrations/0124_draught_observed_view.sql").includes("declared_opens"), "no absorption DDL smuggled into 0124");
  // no migration in this rollup touches declared_opens — the interim table stays as-is
  for (const f of ["0124_draught_observed_view.sql", "0125_people_search_results.sql", "0126_desks_market_role.sql"]) {
    assert.ok(!read(`../supabase/migrations/${f}`).includes("declared_opens"), `${f} leaves the interim table alone`);
  }
});

test("X52.9.2: the honest read — valid rows join the plane, expired rows are NAMED stale/expired, never silently absent", async () => {
  const now = new Date("2026-08-23T12:00:00.000Z");
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const { db } = fakeSupabase({
    declared_opens: [
      // inside the window: end 5d out
      { tenant_id: "t1", vessel_name: "VALID SHIP", dwt: 30000, open_port: "FCONST", open_date_from: iso(now), open_date_to: iso(new Date(+now + 5 * 86_400_000)), heard_at: iso(now) },
      // 10d past the window end → stale/expired (grace is 3d)
      { tenant_id: "t1", vessel_name: "EXPIRED SHIP", dwt: 28000, open_port: "ROCMV", open_date_from: "2026-08-01", open_date_to: "2026-08-10", heard_at: "2026-07-30" },
      // inside the grace: ended 2d ago → still valid
      { tenant_id: "t1", vessel_name: "GRACE SHIP", dwt: 32000, open_port: "ESAQQ", open_date_from: "2026-08-15", open_date_to: "2026-08-21", heard_at: "2026-08-14" },
      // an unparseable end is the volatility-decay class, never expired early
      { tenant_id: "t1", vessel_name: "ODDBALL SHIP", dwt: 25000, open_port: "TRKZK", open_date_to: "prompt", heard_at: "2026-08-20" },
    ],
  });
  const cap = getCapability("tonnage_search");
  assert.ok(cap, "the read-plane capability exists");
  const res = await cap!.handler(
    {},
    { db: db as unknown as SupabaseClient, tenantId: "t1", deskId: null, now, threadIsPrivate: false },
  );
  const vessels = (res.payload.vessels as { vessel?: string; source?: string }[]).map((v) => v.vessel);
  assert.ok(vessels.includes("VALID SHIP"), "a declared open inside its window joins the read plane");
  assert.ok(vessels.includes("GRACE SHIP"), "inside the 3-day grace still reads live (X42.4)");
  assert.ok(vessels.includes("ODDBALL SHIP"), "an unparseable end is never expired early");
  assert.ok(!vessels.includes("EXPIRED SHIP"), "past the window it is off the live list…");
  const expiredNote = res.gaps.find((g) => g.includes("stale/expired"));
  assert.ok(expiredNote, "…and the expiry is a NAMED gap, never a silent absence");
  assert.ok(expiredNote!.includes("EXPIRED SHIP"), "the expired row is named per row");
  assert.ok(expiredNote!.includes("X42.4"), "the doctrine is named");
  assert.equal(res.payload.total_found, vessels.length, "the count agrees with the list");
});

/* ── item 3: find_attempted_at — the 7d → 30d ladder (X35.0) ────────── */

test("X52.9.3: the decaying backoff — constants named in one place, the 7d/30d boundaries", () => {
  assert.deepEqual([...FIND_BACKOFF_DAYS], [7, 30], "the ladder: 7 days after the first miss, 30 after the next");
  const now = Date.parse("2026-08-23T00:00:00.000Z");
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  assert.equal(findBackoffDue(0, null, now), true, "never attempted = due");
  assert.equal(findBackoffDue(1, ago(3), now), false, "attempted <7d ago — skipped");
  assert.equal(findBackoffDue(1, ago(6.99), now), false, "still inside the first rung");
  assert.equal(findBackoffDue(1, ago(8), now), true, "past 7d — retried");
  assert.equal(findBackoffDue(2, ago(20), now), false, "the interval WIDENS: second rung waits 30d");
  assert.equal(findBackoffDue(5, ago(29), now), false, "later misses stay at the 30d rung");
  assert.equal(findBackoffDue(2, ago(31), now), true, ">30d — due again, the queue keeps draining");
});

test("X52.9.3: the :51 cron's due-selection is the ladder (query change, no new clock)", () => {
  const route = read("../app/api/workers/vessel-find/route.ts");
  assert.ok(route.includes("runVesselFind"), "the cron route runs the lane");
  const lane = read("../lib/pipeline/vessel-find.ts");
  assert.ok(
    lane.includes("findBackoffDue((a.find_attempts as number | null) ?? 0, (a.find_attempted_at as string | null) ?? null, now)"),
    "the due-selection filters each unresolved alias through findBackoffDue",
  );
  assert.ok(lane.includes('.order("find_attempted_at", { ascending: true, nullsFirst: true })'), "oldest attempt first — the due tail is reached");
});

/* ── item 4: reach_basins at registration + the Americas graph (X49) ── */

test("X52.9.4(a): register_order ensures the basin set for every new order", () => {
  const dispatch = read("../lib/mcp/dispatch.ts");
  const reg = dispatch.slice(dispatch.indexOf('case "register_order"'), dispatch.indexOf('case "match_opens"'));
  assert.ok(reg.includes("ensureReachBasins(db"), "the basin ensure is wired AT registration");
  assert.ok(reg.indexOf("ensureReachRadius(db") < reg.indexOf("ensureReachBasins(db"), "the radius still lands first (the named radial fallback)");
  assert.ok(reg.includes("reach_basins: basinsN"), "the response carries the basin count");
  assert.ok(reg.includes("catch (e)"), "a commissioning failure never blocks registration (named notes)");
});

test("X52.9.4(b): the Americas anchors exist with their corridor legs; tolls unchanged in kind", () => {
  const basins = new Map(ISOCHRONE_BASINS.map((b) => [b.key, b]));
  for (const key of ["us_gulf", "us_east", "n_brazil", "w_s_america"]) {
    assert.ok(basins.has(key), `${key} basin anchor exists`);
    assert.ok(basins.get(key)!.extentNm > 0, `${key} carries its extent cap`);
  }
  const choke = new Set(ISOCHRONE_CHOKEPOINTS.map((c) => c.key));
  for (const key of ["florida", "yucatan", "panama"]) assert.ok(choke.has(key), `${key} gate exists (zero-toll topology)`);
  assert.deepEqual(
    [...CHOKEPOINT_TOLLS.map((t) => t.key)].sort(),
    ["bosphorus", "kerch", "suez"],
    "the tolled set is UNCHANGED in kind — the Americas gates are zero-toll topology straits",
  );
  const edges = new Set(ISOCHRONE_STATIC_EDGES.map(([a, b]) => `${a}|${b}`));
  for (const leg of [
    "gibraltar|us_east", "us_east|florida", "florida|us_gulf", "us_gulf|yucatan",
    "yucatan|n_brazil", "n_brazil|w_africa", "yucatan|panama", "panama|w_s_america",
  ]) {
    assert.ok(edges.has(leg), `corridor leg ${leg} exists (one cached vendor route, bought once ever)`);
  }
  assert.ok(
    ISOCHRONE_MAX_BUYS >= ISOCHRONE_STATIC_EDGES.length + ISOCHRONE_CHOKEPOINTS.length + ISOCHRONE_POL_BASIN_SPOKES,
    "the buy budget still covers the whole graph, so a first-ever pass completes",
  );
});

test("X52.9.4(b): an Americas-load order reaches its basins — the graph CONNECTS them", () => {
  // a US Gulf POL with a 30-day window; legs are great-circle × 1.15 (the
  // doctrine numbers live in x49-2 — this pin is CONNECTIVITY)
  const POL = { lat: 29.3, lon: -94.8, label: "USHOU" };
  const nodes = new Map<string, { lat: number; lon: number }>();
  nodes.set("pol", POL);
  for (const c of ISOCHRONE_CHOKEPOINTS) nodes.set(c.key, c);
  for (const b of ISOCHRONE_BASINS) nodes.set(b.key, b);
  const legs = new Map<string, { nm: number; waypoints: [number, number][] | null }>();
  const addLeg = (a: string, b: string) => {
    const na = nodes.get(a)!, nb = nodes.get(b)!;
    legs.set(`${a}|${b}`, { nm: Math.round(greatCircleNm([na.lat, na.lon], [nb.lat, nb.lon]) * 1.15), waypoints: null });
  };
  for (const [a, b] of ISOCHRONE_STATIC_EDGES) addLeg(a, b);
  for (const c of ISOCHRONE_CHOKEPOINTS) addLeg("pol", c.key);
  for (const b of ISOCHRONE_BASINS) addLeg("pol", b.key); // every spoke the walk could ask for
  const walk = budgetWalk({ pol: POL, budgetNm: 30 * 13.5 * 24, speedKn: 13.5, legs });
  const swept = new Map(walk.basins.map((b) => [b.basin, b]));
  for (const key of ["us_gulf", "us_east", "n_brazil", "w_s_america"]) {
    assert.ok(swept.has(key), `${key} is swept from an Americas-load POL`);
    assert.ok(swept.get(key)!.radius_nm > 0, `${key} carries a positive circle`);
  }
  assert.ok(swept.get("w_s_america")!.via.includes("panama"), "the Pacific side only exists through Panama");
  assert.ok(
    walk.excluded.every((x) => x.reason.includes("budget exhausted")),
    "no basin reads 'no resolved path' — every anchor is connected (exclusions are the budget's, named)",
  );
});

/* ── item 5: people_search_results staging (X47.C.23) ────────────────── */

test("X52.9.5: 0125 creates the staging table with the rls-lint shape", () => {
  const mig = read("../supabase/migrations/0125_people_search_results.sql");
  assert.ok(mig.includes("X52.9") && mig.includes("X47.C.23"), "the X52.9/X47.C.23 provenance");
  assert.match(mig, /create table if not exists people_search_results \(/, "idempotent create");
  for (const col of ["id", "tenant_id", "company_id", "company_name", "domain", "person", "provenance", "created_at"]) {
    assert.match(mig, new RegExp(`\\n\\s+${col}\\s`), `column ${col}`);
  }
  assert.match(mig, /\bperson\s+jsonb not null/, "the person payload jsonb");
  assert.ok(mig.includes("alter table people_search_results enable row level security"), "RLS enabled");
  assert.ok(mig.includes("drop policy if exists tenant_read on people_search_results"), "the policy re-create is guarded");
  assert.ok(
    mig.includes("create policy tenant_read on people_search_results for select using (tenant_id = (select current_tenant_id()))"),
    "tenant_read select policy, initplan-wrapped (the X52.8 ratchet)",
  );
  assert.ok(mig.includes("revoke insert, update, delete on people_search_results from anon, authenticated"), "DML revoked from anon/authenticated");
  assert.ok(mig.includes("notify pgrst, 'reload schema'"), "the REST-cache reload");
});

test("X52.9.5: the X42.16 producer stages into people_search_results — `leads` is SaaS signups only", () => {
  const pipeline = read("../lib/contacts/enrich-pipeline.ts");
  assert.ok(pipeline.includes('from("people_search_results")'), "the producer's staging write exists");
  assert.ok(pipeline.includes('producer: "people_search"'), "provenance per staged person");
  assert.ok(!pipeline.includes('from("leads")'), "the producer writes NOTHING near leads");
  const peopleSearch = read("../lib/contacts/people-search.ts");
  assert.ok(!peopleSearch.includes('from("leads")'), "the producer module itself never touches leads");
  // the ONLY leads writer in the repo stays the pricing-page signup route
  const leadsRoute = read("../app/api/leads/route.ts");
  assert.ok(leadsRoute.includes('from("leads").insert'), "the signup route's write is untouched");
  const registry = read("../lib/copilot/registry.ts");
  assert.ok(!registry.includes('from("leads")'), "the read plane never read leads either");
});

/* ── item 6: desks.market_role / default_seat (0126) ─────────────────── */

test("X52.9.6: 0126 adds the desk's declared role + optional default side", () => {
  const mig = read("../supabase/migrations/0126_desks_market_role.sql");
  assert.ok(mig.includes("X52.9"), "the X52.9 provenance");
  assert.ok(mig.includes("alter table desks add column if not exists market_role text check (market_role in ('shipowner', 'charterer'))"), "market_role, checked, idempotent");
  assert.ok(mig.includes("alter table desks add column if not exists default_seat text check (default_seat in ('shipowner', 'charterer'))"), "default_seat nullable, checked, idempotent");
  assert.ok(mig.includes("notify pgrst, 'reload schema'"), "the REST-cache reload");
});

test("X52.9.6: the desk default is read from the desk row; nulls and failures degrade to inference", async () => {
  const { db } = fakeSupabase({
    desks: [
      { id: "d-role", market_role: "shipowner", default_seat: null },
      { id: "d-seat", market_role: "charterer", default_seat: "shipowner" },
      { id: "d-none", market_role: null, default_seat: null },
    ],
  });
  const client = db as unknown as SupabaseClient;
  assert.equal(await readDeskDefaultSeat(client, "d-role"), "shipowner", "market_role is the desk's declared side");
  assert.equal(await readDeskDefaultSeat(client, "d-seat"), "shipowner", "an explicit default_seat wins over market_role");
  assert.equal(await readDeskDefaultSeat(client, "d-none"), null, "nothing declared → nothing to defer to");
  assert.equal(await readDeskDefaultSeat(client, "d-missing"), null, "an unknown desk degrades to inference");
  assert.equal(await readDeskDefaultSeat(client, null), null, "no desk on the session → inference");
  const erring = fakeSupabase({ desks: [] }, { errors: { desks: { message: "rls" } } });
  assert.equal(await readDeskDefaultSeat(erring.db as unknown as SupabaseClient, "d-role"), null, "a read failure degrades to inference, never blocks the turn");
});

test("X52.9.6: an explicit desk default wins over ANY inferred seat; null keeps today's inference exactly", () => {
  // the inference this would produce WITHOUT the default
  const inferred = resolveSeat({ cargo_order_id: "o1", text: "find vessels for this cargo" });
  assert.equal(inferred.seat, "charterer", "the cargo ask infers the charterer seat today");
  const pinned = resolveSeatWithDeskDefault({ cargo_order_id: "o1", text: "find vessels for this cargo" }, "shipowner");
  assert.equal(pinned.seat, "shipowner", "the desk's declared owner seat wins over the cargo inference");
  assert.equal(pinned.inferred, false, "a declared default is not an inference");
  assert.equal(pinned.needsClarification, false, "and it settles the ambiguous case without a clarifying question");
  assert.match(pinned.basis, /desk's declared default seat/, "the basis names the source, never silent");
  // null default → byte-identical inference
  assert.deepEqual(
    resolveSeatWithDeskDefault({ cargo_order_id: "o1", text: "find vessels for this cargo" }, null),
    inferred,
    "null keeps today's inference exactly",
  );
  assert.deepEqual(
    resolveSeatWithDeskDefault({ vessel_imo: 9123456 }, null),
    resolveSeat({ vessel_imo: 9123456 }),
    "…on the owner path too",
  );
});

test("X52.9.6: the copilot's seat resolution reads the desk default first", () => {
  const turn = read("../lib/copilot/reasoning-turn.ts");
  assert.ok(turn.includes("readDeskDefaultSeat(args.db, args.env.deskId)"), "the desk row is read on the turn's own client");
  assert.ok(turn.includes("resolveSeatWithDeskDefault("), "the default is applied over the per-thread inference");
});

/* ── migrations: the apply-chunks are byte-identical copies ──────────── */

test("X52.9: migrations 0124/0125/0126 have byte-identical apply-chunks", () => {
  for (const f of ["0124_draught_observed_view.sql", "0125_people_search_results.sql", "0126_desks_market_role.sql"]) {
    assert.equal(
      read(`../supabase/apply-chunks/${f}`),
      read(`../supabase/migrations/${f}`),
      `${f}: the apply-chunk is byte-identical to the migration`,
    );
  }
});
