/**
 * X55.6 — one lane per job: the three surviving parallel lanes close (X47.E0/E4).
 *
 *  1. match_opens is a THIN READ, not a lane and not deleted: it composes the
 *     same planes the real read instrument (registry tonnage_search) reads —
 *     declared_opens under the ONE shared validity rule (X55.7) ∪ RELEASED
 *     market_tonnage (is_released is that plane's gate) — keeping ONLY the
 *     desk-screening contract tonnage_search does not cover: the dwt band
 *     ±15% around a point and the geographic open-area gate (port/range/
 *     country text, 250nm coastal rule, null position fails named). Deletion
 *     was rejected: that screening contract would have no home on the MCP
 *     desk surface.
 *  2. mine-mailbox's hourly cron is DEAD (redundant with email-sync since
 *     X42.29): the residual duties (mined_at marker, suppression writes,
 *     contact materialization) are an EVENT-FIRED step of the email-sync
 *     cascade (new mail → {tenant_id}-scoped mining fire; zero ingest → no
 *     fire), the route stays the on-demand door, and the ops registries hold
 *     parity (UNSCHEDULED_WORKERS declares it; the anomalies WORKERS registry
 *     drops it with the cron).
 *  3. The legacy anonymized plane (market_observations /
 *     market_index_snapshots) is on LIFE-SUPPORT: the level-reading consumers
 *     (market_read, timing_verdict's level slot, run_cargo_matching,
 *     signals_impact) read signals_models — the verdict/impact routes' own
 *     source; the dated-series consumers (timing_verdict momentum,
 *     cellTrendFeeds, backtest realized level, watcher cell-move trail) stay
 *     with a "repoint pending" comment; the anonymizer names life-support and
 *     nothing was switched off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";

import { runMcpAction } from "../lib/mcp/dispatch";
import { getCapability } from "../lib/copilot/registry";
import { miningTenantsAfterSync } from "../lib/email/sync";
import { fakeSupabase } from "./fake-supabase";

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const dispatchSrc = read("lib/mcp/dispatch.ts");
const emailSyncRouteSrc = read("app/api/workers/email-sync/route.ts");
const mineRouteSrc = read("app/api/workers/mine-mailbox/route.ts");

/* ── 1: match_opens — the thin read ────────────────────────────────────── */

test("X55.6.1 wiring: match_opens composes declared_opens ∪ released market_tonnage, one shared validity rule", () => {
  const block = dispatchSrc.slice(dispatchSrc.indexOf('case "match_opens"'), dispatchSrc.indexOf("/* ── (f) DESK WRITES ── */"));
  assert.ok(block.includes('from("declared_opens")'), "the desk's declared opens stay a plane");
  assert.ok(block.includes('from("market_tonnage")'), "the released market plane joined the composition");
  assert.ok(block.includes('.eq("is_released", true)'), "the market plane's gate is the release lane's flag — no own release logic");
  assert.ok(block.includes("declaredOpenValidity(row, now)"), "the ONE shared validity rule (X55.7) screens both planes");
  assert.ok(block.includes('screen({ ...m, open_date_to: m.open_date ?? null, heard_at: m.released_at ?? null }, "market")'),
    "a market row rides the same rule — open_date is its window end, released_at its heard stamp");
  assert.ok(block.includes('source: "declared" | "market"') || block.includes('"declared" | "market"'), "every row names its plane");
  assert.ok(!block.includes("DECLARED_OPEN_GRACE_MS") && !block.includes("10 * 86_400_000"), "no validity arithmetic of its own survives");
  const tools = read("lib/mcp/tools.ts");
  const toolBlock = tools.slice(tools.indexOf("match_opens: {"), tools.indexOf("/* (f) desk writes"));
  assert.ok(toolBlock.includes("thin read") && toolBlock.includes("market tonnage"), "the tool surface names what it now is");
});

test("X55.6.1 behavior: the composition screens BOTH planes — band, validity, geographic area", async () => {
  const now = Date.now();
  const day = 86_400_000;
  const future = new Date(now + 5 * day).toISOString();
  const { db } = fakeSupabase({
    ports: [], // the geo gate's country/range rungs unused — load/opens resolve as artifact ports
    declared_opens: [
      // valid window + in-band + open at the load port → survives
      { tenant_id: "t1", vessel_name: "DECLARED LIVE", dwt: 38_000, open_port: "CASABLANCA", open_date_from: new Date(now - day).toISOString(), open_date_to: future, heard_at: new Date(now - day).toISOString() },
      // unparseable end + heard 30d ago → past the heard+10d decay → excluded
      { tenant_id: "t1", vessel_name: "DECLARED EXPIRED", dwt: 38_000, open_port: "CASABLANCA", open_date_to: "END JUNE", heard_at: new Date(now - 30 * day).toISOString() },
      // valid + co-located but 80k dwt against a 38k spec → band fails → excluded
      { tenant_id: "t1", vessel_name: "DECLARED FAT", dwt: 80_000, open_port: "CASABLANCA", open_date_to: future, heard_at: new Date(now - day).toISOString() },
      // another tenant's row never crosses the tenant filter
      { tenant_id: "t2", vessel_name: "DECLARED STRANGER", dwt: 38_000, open_port: "CASABLANCA", open_date_to: future, heard_at: new Date(now - day).toISOString() },
    ],
    market_tonnage: [
      // released, in-band, open 60nm down the coast, open_date in the window → survives as source "market"
      { imo: 9600001, vessel_name: "MARKET LIVE", vessel_class: "supramax", dwt: 40_000, open_port: "JORF LASFAR", open_date: future, released_at: new Date(now - day).toISOString(), is_released: true },
      // released but open_date 30d past (and released 31d ago) → stale under the ONE rule → excluded
      { imo: 9600002, vessel_name: "MARKET STALE", vessel_class: "supramax", dwt: 40_000, open_port: "CASABLANCA", open_date: new Date(now - 30 * day).toISOString(), released_at: new Date(now - 31 * day).toISOString(), is_released: true },
      // unreleased → the query's gate keeps it off the plane entirely
      { imo: 9600003, vessel_name: "MARKET UNRELEASED", vessel_class: "supramax", dwt: 40_000, open_port: "CASABLANCA", open_date: future, released_at: new Date(now - day).toISOString(), is_released: false },
      // released + valid + in-band but 2,185nm away → the geographic area gate excludes, named
      { imo: 9600004, vessel_name: "MARKET FAR", vessel_class: "supramax", dwt: 40_000, open_port: "NOVOROSSIYSK", open_date: future, released_at: new Date(now - day).toISOString(), is_released: true },
    ],
  });
  const res = await runMcpAction(
    { db: db as unknown as SupabaseClient, origin: "https://navore.test", secret: "s" },
    "match_opens",
    "t1",
    { dwt: 38_000, load_text: "casablanca" },
  );
  assert.equal(res.status, 200);
  const body = res.body as { matches: Record<string, unknown>[]; basis: string };
  const byName = new Map(body.matches.map((m) => [m.vessel_name as string, m]));
  assert.ok(byName.has("DECLARED LIVE"), "the valid in-band declared open survives — the pre-X55.6 fixture result is unchanged");
  assert.ok(byName.has("MARKET LIVE"), "the released market row joins the read — the thin composition's new half");
  for (const gone of ["DECLARED EXPIRED", "DECLARED FAT", "DECLARED STRANGER", "MARKET STALE", "MARKET UNRELEASED", "MARKET FAR"]) {
    assert.ok(!byName.has(gone), `${gone} is screened out`);
  }
  const decl = byName.get("DECLARED LIVE")!;
  assert.equal(decl.source, "declared");
  assert.equal(decl.band_ok, true);
  assert.equal(decl.valid_now, true);
  assert.match(decl.valid_basis as string, /\+ 3d \(X42\.4\)/, "the shared rule's basis rides the row");
  assert.equal(decl.area_match, true);
  const mkt = byName.get("MARKET LIVE")!;
  assert.equal(mkt.source, "market");
  assert.equal(mkt.valid_now, true);
  assert.equal(mkt.band_ok, true);
  assert.equal(mkt.area_match, true);
  assert.match(mkt.area_basis as string, /250 nm coastal rule/, "the coastal rule passed her, named");
  assert.match(body.basis, /THIN READ \(X55\.6\)/, "the response names what the action now is");
});

/* ── 2: mine-mailbox — cron dead, duties event-fired from email-sync ───── */

test("X55.6.2: the cron is gone and the ops registries hold parity", () => {
  const crons = (JSON.parse(read("vercel.json")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path === "/api/workers/mine-mailbox"), "the hourly mine-mailbox cron is deleted");
  // ops-incidents binds the anomalies WORKERS registry to vercel.json EXACTLY — the entry went with the cron
  const anomalies = read("app/api/ops/anomalies/route.ts");
  assert.ok(!anomalies.includes('{ worker: "mine-mailbox"'), "the anomalies WORKERS registry dropped mine-mailbox with its cron");
  // the X55.2 vessel-find precedent: a cron-shaped worker with no schedule is DECLARED, not omitted
  const pipeline = read("app/api/ops/pipeline/route.ts");
  const unscheduled = /const UNSCHEDULED_WORKERS[\s\S]*?\n\];/.exec(pipeline)?.[0] ?? "";
  assert.ok(unscheduled.includes('worker: "mine-mailbox"'), "UNSCHEDULED_WORKERS declares the gap — the route stays the on-demand door");
  assert.ok(unscheduled.includes("EVENT-FIRED"), "the declaration names where the duties went");
  const queues = /const QUEUES:[\s\S]*?\n};/.exec(pipeline)?.[0] ?? "";
  assert.ok(queues.includes('"mine-mailbox"'), "the queue mapping stays (per-tenant state, kind none)");
});

test("X55.6.2: email-sync fires the mining step on new mail — the wiring", () => {
  assert.ok(emailSyncRouteSrc.includes('import { fireWorker } from "@/lib/ops/dispatch"'), "the X42.35 fire primitive");
  assert.ok(emailSyncRouteSrc.includes("miningTenantsAfterSync(runs)"), "the decision is the pure helper over the sync runs");
  assert.ok(emailSyncRouteSrc.includes('fireWorker(origin, secret, "/api/workers/mine-mailbox", { tenant_id })'),
    "new mail → the tenant's mining fires, tenant-scoped — one mailbox's drain, never the plane");
  assert.ok(emailSyncRouteSrc.includes("mining_fired"), "the fire is named on the response, never silent");
});

test("X55.6.2 behavior: new mail lands → mining fires for that tenant; zero new mail → no mining run", () => {
  const t1 = "11111111-1111-4111-8111-111111111111";
  const t2 = "22222222-2222-4222-8222-222222222222";
  // a run that ingested new mail fires that tenant's mining — deduped across its accounts
  assert.deepEqual(
    miningTenantsAfterSync([
      { tenant_id: t1, ingested: 3 },
      { tenant_id: t1, ingested: 1 },
      { tenant_id: t2, ingested: 0 },
    ]),
    [t1],
  );
  // duplicates/unassigned are not new mail; a failed run (tenant_id "") fires nothing
  assert.deepEqual(miningTenantsAfterSync([{ tenant_id: t1, ingested: 0 }, { tenant_id: "", ingested: 0 }]), [], "zero new mail → no mining run");
});

test("X55.6.2: the route stays the on-demand door — tenant-scoped AND unscoped, the extract parity fire intact", () => {
  assert.ok(mineRouteSrc.includes("tenant_id?: string"), "POST accepts the event-fired scope");
  assert.ok(mineRouteSrc.includes("runMining(body.tenant_id)"), "a scoped call mines that one tenant");
  assert.ok(mineRouteSrc.includes("runMiningAllTenants(body.tenants ?? 10)"), "an unscoped call keeps the all-active rotation");
  assert.ok(mineRouteSrc.includes("fireExtractForActiveTenants"), "the X42.25(c) mine → extract parity fire survives both doors");
  assert.ok(/export\s+async\s+function\s+GET/.test(mineRouteSrc) && mineRouteSrc.includes("CRON_SECRET"),
    "the CRON_SECRET-gated GET stays (the UNSCHEDULED_WORKERS declaration is what makes that honest)");
});

/* ── 3: the legacy anonymized plane — repoint, not switch-off ──────────── */

test("X55.6.3 wiring: the level-reading consumers read signals_models, not the legacy snapshots", () => {
  const registry = read("lib/copilot/registry.ts");
  const slice = (from: string, to: string) => registry.slice(registry.indexOf(from), registry.indexOf(to));
  for (const [name, from, to] of [
    ["market_read", "const market_read", "const timing_verdict"],
    ["run_cargo_matching", "const run_cargo_matching", "const run_laytime"],
    ["signals_impact", "const signals_impact", "/* ─────────────────────────── DRAFT class"],
  ] as const) {
    const body = slice(from, to);
    assert.ok(body.includes('from("signals_models")'), `${name} reads the fitted model`);
    assert.ok(!body.includes('from("market_index_snapshots")'), `${name} is OFF the legacy plane`);
  }
  // timing_verdict mirrors /api/signals/verdict's split: level ← signals_models…
  const timing = slice("const timing_verdict", "const fixture_search");
  assert.ok(timing.includes('from("signals_models")'), "the verdict's LEVEL slot reads the fitted model");
  const levelSlot = timing.slice(timing.indexOf("level: {"), timing.indexOf("momentum:"));
  assert.ok(levelSlot.includes("model?.level_usd_mt"), "the level slot's value is the fitted level");
  // …momentum stays on the legacy plane, named pending
  assert.ok(timing.includes('from("market_index_snapshots")'), "momentum keeps the dated series it needs");
  assert.ok(timing.includes("X55.6: legacy plane, repoint pending"), "the stay is NAMED, with what's missing");
});

test("X55.6.3 behavior: market_read serves the fitted level with its note verbatim; no model → absent, named", async () => {
  const cap = getCapability("market_read");
  assert.ok(cap, "the capability exists");
  const ctx = (db: ReturnType<typeof fakeSupabase>["db"]) => ({ db: db as unknown as SupabaseClient, tenantId: "t1", deskId: null, now: new Date("2026-08-24T12:00:00.000Z"), threadIsPrivate: false });
  const { db } = fakeSupabase({
    market_cells: [{ id: 7, vessel_class: "supramax", route_id: null }],
    market_cell_lanes: [],
    signals_models: [
      { market_cell_id: 7, level_usd_mt: 23.5, sigma: 1.2, basis: "cell", note: "cell-level model, 12 fixtures", fitted_at: "2026-08-20T00:00:00.000Z", n_fixtures: 12, n_quotes: 3 },
    ],
    market_cargoes: [],
    market_tonnage: [],
  });
  const res = await cap!.handler({}, ctx(db));
  const p = res.payload as Record<string, unknown>;
  assert.equal(p.level, 23.5, "the level is the signals_models fit, not a legacy snapshot");
  assert.equal(p.level_at, "2026-08-20T00:00:00.000Z");
  assert.equal(p.level_basis, "cell");
  assert.equal(p.level_note, "cell-level model, 12 fixtures", "the basis sentence rides VERBATIM");
  assert.equal(p.n_observations, 15, "fixtures + quotes, honestly named — never 'contributors'");
  assert.match(res.summary, /23\.5/, "the summary quotes the fitted level");

  const empty = fakeSupabase({
    market_cells: [{ id: 7, vessel_class: "supramax", route_id: null }],
    market_cell_lanes: [],
    signals_models: [],
    market_cargoes: [],
    market_tonnage: [],
  });
  const res2 = await cap!.handler({}, ctx(empty.db));
  const p2 = res2.payload as Record<string, unknown>;
  assert.equal(p2.level, null, "no fitted level → absent, never interpolated");
  assert.ok(res2.gaps.some((g) => g.includes("no fitted level yet for this cell (signals_models, the monthly fit)")), "the absence names the plane");
});

test("X55.6.3: the dated-series consumers stay on the legacy plane — pending, named; the anonymizer is life-support", () => {
  for (const [file, what] of [
    ["lib/signals/feeds.ts", "the w/w cell trend"],
    ["lib/signals/backtest.ts", "the realized level"],
    ["lib/watcher/run.ts", "the cell-move trail"],
  ] as const) {
    const src = read(file);
    assert.ok(src.includes("X55.6: legacy plane, repoint pending"), `${file}: ${what} names its pending repoint`);
    assert.ok(src.includes('from("market_index_snapshots")'), `${file}: still reads the plane — nothing was switched off early`);
  }
  const anonRoute = read("app/api/workers/anonymize/route.ts");
  assert.ok(anonRoute.includes("LIFE-SUPPORT"), "the anonymize worker names the plane life-support");
  const anonLib = read("lib/pipeline/anonymize.ts");
  assert.ok(anonLib.includes("LIFE-SUPPORT") && anonLib.includes("grows NO new consumers"), "the anonymizer module carries the same naming");
  // the plane itself is untouched: the cron and both writes survive until the LAST consumer moves
  const crons = (JSON.parse(read("vercel.json")) as { crons: { path: string; schedule: string }[] }).crons;
  assert.ok(crons.some((c) => c.path === "/api/workers/anonymize" && c.schedule === "57 * * * *"), "the anonymize cron stays while dated-series consumers remain");
  assert.ok(anonLib.includes('from("market_observations")') && anonLib.includes('from("market_index_snapshots")'), "the anonymizer still writes both tables");
});
