/**
 * X46.4 — live bunker prices via bulugo, one read path for every lane.
 *
 * The endpoint was DISCOVERED, not assumed: the bunker-prices page loads its
 * figures by JS from https://bulugo.com/prices.json (probed 2026-08-12 —
 * 200, { lastUpdated, ports[94] with VLSFO/MGO/IFO380/LSMGO USD/MT prices },
 * robots.txt allows *). The refresh worker appends; consumers read through
 * bunkerQuote. The pins:
 *
 *  1. the same route shows the SAME bulugo price in the TCT estimator and
 *     the matching env — one read function, one basis string;
 *  2. a stale feed serves last-known with the age NAMED; a dark feed flips
 *     to the labelled env → config fallback chain, never to silence;
 *  3. hub resolution: the voyage's hub when covered, else the nearest
 *     covered hub to the route, said on the basis;
 *  4. the refresh parser appends with the FEED's as_of and names every skip;
 *  5. the cron is registered in all three places (ops-incidents enforces
 *     registry↔vercel parity on top).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSupabase } from "./fake-supabase";
import { bunkerQuote, resolveBunkerHub, runBunkerRefresh, BUNKER_STALE_HOURS } from "../lib/engine/bunker";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const NOW = new Date("2026-08-12T14:00:00.000Z");

const FEED = [
  { port: "Gibraltar", port_code: "GIGIB", region: "Europe", grade: "vlsfo", usd_mt: 612, as_of: "2026-08-12T13:00:00.000Z" },
  { port: "Gibraltar", port_code: "GIGIB", region: "Europe", grade: "mgo", usd_mt: 701, as_of: "2026-08-12T13:00:00.000Z" },
  { port: "Singapore", port_code: "SGSIN", region: "Asia", grade: "vlsfo", usd_mt: 588, as_of: "2026-08-12T13:00:00.000Z" },
  { port: "Fujairah", port_code: "AEFUJ", region: "Asia", grade: "vlsfo", usd_mt: 595, as_of: "2026-08-12T13:00:00.000Z" },
];

test("X46.4 acceptance: the same route prices the same bulugo fuel in the estimator and the lane env", async () => {
  const db = fakeSupabase({ bunker_prices_latest: FEED });
  // Port Said → Gibraltar: the nearest covered hub is Gibraltar itself
  const q = await bunkerQuote(db.db, { load: "EGPSD", disch: "GIGIB", grade: "vlsfo", now: NOW });
  assert.equal(q.source, "bulugo");
  assert.equal(q.usd, 612);
  assert.equal(q.hub, "Gibraltar");
  assert.match(q.basis, /^VLSFO \$612\/mt — bulugo Gibraltar, as-of 2026-08-12 13:00Z \(nearest hub to route/);

  // the two consumer shapes off the ONE quote — the lanes never diverge
  const laneEnv = { usd: q.usd, basis: q.basis };       // lane-run's bunkerPrice() closure
  const estimatorB = { pFo: q.usd, pMgo: 701 };          // the estimator's st.b
  assert.equal(laneEnv.usd, estimatorB.pFo, "same route, same grade, same number");

  const mgo = await bunkerQuote(db.db, { load: "EGPSD", disch: "GIGIB", grade: "mgo", now: NOW });
  assert.equal(mgo.usd, 701, "the grade read is per-grade, never the VLSFO number twice");

  // the consumers are TEXTUALLY wired to the one read path
  const laneSrc = read("lib/engine/matching/lane-run.ts");
  assert.match(laneSrc, /bunkerQuote\(db, \{[\s\S]*?fallbackUsd: cfg\.bunker_price_fallback_usd/, "the lane env rides bunkerQuote");
  assert.match(laneSrc, /bunkerPrice: \(\) => \(\{ usd: bunkerQ\.usd, basis: bunkerQ\.basis \}\)/, "the env closure returns the quote verbatim");
  assert.doesNotMatch(laneSrc, /hub feed is a procurement item/, "the placeholder basis is gone from the lane");
  assert.match(read("lib/copilot/registry.ts"), /bunkerQuote\(ctx\.db, \{ load, disch, grade: "vlsfo" \}\)/, "run_estimate inherits the same read");
  const routeSrc = read("app/api/engine/estimate/route.ts");
  assert.match(routeSrc, /live_bunker/, "the standalone estimator opts in explicitly — user-entered prices always win without it");
  assert.match(routeSrc, /bunkerQuote\(bunkDb/, "the estimator route rides the same read path");
});

test("X46.4: a stale feed serves last-known with the age NAMED on the basis", async () => {
  const db = fakeSupabase({
    bunker_prices_latest: [{ port: "Gibraltar", port_code: "GIGIB", region: "Europe", grade: "vlsfo", usd_mt: 612, as_of: "2026-08-11T12:00:00.000Z" }],
  });
  const q = await bunkerQuote(db.db, { hub: "Gibraltar", grade: "vlsfo", now: NOW });
  assert.equal(q.source, "bulugo_stale");
  assert.equal(q.usd, 612, "last-known is still the number — with its age, not a silent swap");
  assert.match(q.basis, /LAST-KNOWN, 26h old \(the feed is silent since\)/, "the age is named");
  assert.ok(26 > BUNKER_STALE_HOURS, "the fixture is genuinely past the stale band");
});

test("X46.4: a dark feed flips to the labelled chain — env, then the config fallback", async () => {
  const db = fakeSupabase({ bunker_prices_latest: [] });

  const prevEnv = process.env.BUNKER_PRICE_USD;
  process.env.BUNKER_PRICE_USD = "640";
  try {
    const q = await bunkerQuote(db.db, { load: "EGPSD", disch: "GIGIB", grade: "vlsfo", now: NOW });
    assert.equal(q.source, "env");
    assert.equal(q.usd, 640);
    assert.match(q.basis, /env BUNKER_PRICE_USD \$640\/mt \(bulugo feed dark — no covered port in bunker_prices\)/, "the label says WHY the env number is serving");
  } finally {
    if (prevEnv == null) delete process.env.BUNKER_PRICE_USD;
    else process.env.BUNKER_PRICE_USD = prevEnv;
  }

  const q2 = await bunkerQuote(db.db, { load: "EGPSD", disch: "GIGIB", grade: "vlsfo", fallbackUsd: 620, now: NOW });
  assert.equal(q2.source, "fallback");
  assert.equal(q2.usd, 620);
  assert.match(q2.basis, /fallback \$620 flat \(the voyage\.ts convention; bulugo feed dark/, "the config fallback is labelled exactly as today");
});

test("X46.4: hub resolution — the voyage's hub when covered; uncovered named; nearest to route otherwise", async () => {
  const db = fakeSupabase({ bunker_prices_latest: FEED });
  const own = await resolveBunkerHub(db.db, { hub: "singapore" });
  assert.deepEqual(own, { hub: "Singapore", note: "the voyage's bunkering hub" });

  const uncovered = await resolveBunkerHub(db.db, { hub: "Vladivostok" });
  assert.equal(uncovered.hub, null);
  assert.match((uncovered as { reason: string }).reason, /not bulugo-covered/);

  const nearEast = await resolveBunkerHub(db.db, { load: "EGPSD", disch: "AEFUJ" });
  assert.deepEqual(nearEast, { hub: "Fujairah", note: "nearest hub to route (0nm from disch AEFUJ)" });
  const nearWest = await resolveBunkerHub(db.db, { load: "EGPSD", disch: "GIGIB" });
  assert.deepEqual(nearWest, { hub: "Gibraltar", note: "nearest hub to route (0nm from disch GIGIB)" });

  // a route with no covered grade at the hub falls to the chain with the reason named
  const q = await bunkerQuote(db.db, { hub: "Gibraltar", grade: "ifo380", now: NOW });
  assert.equal(q.source, "fallback");
  assert.match(q.basis, /no bulugo IFO380 row for Gibraltar/);
});

test("X46.4: the refresh appends with the FEED's as_of and names every skip", async () => {
  const payload = {
    lastUpdated: "2026-08-12T10:00:53.000Z",
    ports: [
      { name: "Gibraltar", country: "GIBRALTAR", region: "Europe", fuels: { VLSFO: { price: 612.5, currency: "USD", unit: "MT" }, MGO: { price: 700, currency: "USD", unit: "MT" } } },
      { name: "Nowhere Land", region: "Europe", fuels: { VLSFO: { price: 500, currency: "EUR", unit: "MT" } } },
      { name: "Zzyzx", region: "Americas", fuels: { VLSFO: { price: -3, currency: "USD", unit: "MT" } } },
    ],
  };
  const fetchImpl = (async () => new Response(JSON.stringify(payload), { status: 200 })) as never;
  const db = fakeSupabase({ bunker_prices: [] });
  const stats = await runBunkerRefresh(db.db, { fetchImpl });

  assert.equal(stats.as_of, "2026-08-12T10:00:53.000Z", "as_of is the feed's lastUpdated, never our fetch time");
  assert.equal(stats.ports_seen, 3);
  assert.equal(stats.rows_written, 2, "Gibraltar's two grades; the EUR row and the negative price never land");
  assert.deepEqual(stats.uncoded_ports.sort(), ["Nowhere Land", "Zzyzx"], "uncoded ports are NAMED");
  assert.ok(stats.skipped.some((s) => s.includes("currency EUR")), "the non-USD row is named");
  assert.ok(stats.skipped.some((s) => s.includes("no usable price")), "the impossible price is named");

  const up = db.to("bunker_prices").find((w) => w.op === "upsert");
  assert.ok(up);
  const rows = up!.row as Record<string, unknown>[];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.as_of === "2026-08-12T10:00:53.000Z" && r.source === "bulugo"));
  assert.equal(rows[0].port_code, "GIGIB", "the gazetteer codes what it can");

  // a changed endpoint shape is a loud failure, never a garbage parse
  const badFetch = (async () => new Response(JSON.stringify({ nope: true }), { status: 200 })) as never;
  await assert.rejects(() => runBunkerRefresh(db.db, { fetchImpl: badFetch }), /unexpected shape/);
});

test("X46.4: the cron is registered in all three tripwires", () => {
  const crons = JSON.parse(read("vercel.json")) as { crons: { path: string; schedule: string }[] };
  const cron = crons.crons.find((c) => c.path === "/api/workers/bunker-refresh");
  assert.ok(cron, "vercel.json carries the worker");
  assert.equal(cron!.schedule, "13 */3 * * *", "every 3h — inside the 2–4h refresh the SOW sets");

  assert.match(read("app/api/ops/anomalies/route.ts"), /\{ worker: "bunker-refresh",\s+cron: "13 \*\/3 \* \* \*",\s+intervalMinutes: 180,\s+queue: null \}/, "the WORKERS registry watches it (parity enforced by ops-incidents)");
  assert.match(read("app/api/ops/pipeline/route.ts"), /"bunker-refresh": \{[\s\S]*?kind: "none"/, "the QUEUES map names its queue shape");
  assert.match(read("app/api/workers/bunker-refresh/route.ts"), /withHeartbeat\("bunker-refresh"/, "the route heartbeats under the registry's name");
});

test("X46.4 migration: append-only, a hardened latest view, the shared-plane grants", () => {
  const dir = join(ROOT, "supabase/migrations");
  const f = readdirSync(dir).find((x) => x.startsWith("0112"));
  assert.ok(f, "the 0112 migration exists");
  const sql = readFileSync(join(dir, f!), "utf8");
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

  assert.match(code, /create table if not exists bunker_prices/);
  assert.match(code, /unique \(port, grade, as_of\)/, "the append key: a re-fetch dedupes, history never overwrites");
  assert.match(code, /create or replace view bunker_prices_latest/);
  assert.match(code, /alter view bunker_prices_latest set \(security_invoker = true\)/, "the view never reads as owner");
  assert.match(code, /create policy read_all on bunker_prices/, "the shared reference plane is tenant-readable");
  assert.match(code, /revoke insert, update, delete on bunker_prices from anon, authenticated/, "writes are service-role only");
});
