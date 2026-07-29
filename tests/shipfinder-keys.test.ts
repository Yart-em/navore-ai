import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ShipFinderProvider, ShipFinderGrantMissing } from "../lib/ais/shipfinder";
import { detectKeyGrantLost } from "../lib/ops/detect";

/**
 * X22.1/X22.3: the ShipFinder provider speaks the verified doc shapes, the
 * History dataset refuses loudly until its grant lands, and the key
 * registry's detector fires on a lost grant.
 */

const REAL_FETCH = globalThis.fetch;
const KEY = "SHIPFINDER_API_KEY";
const NOW = new Date("2026-07-29T12:00:00Z");

beforeEach(() => { process.env[KEY] = "test-key"; });
afterEach(() => { globalThis.fetch = REAL_FETCH; delete process.env[KEY]; });

const sfOk = (data: unknown) => ({ status: 0, msg: "ok", data });

test("VesselSearch resolves imo→mmsi (match_type 5), position maps the documented fields, draught+dest ride", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    if (String(url).includes("VesselSearch")) {
      return new Response(JSON.stringify(sfOk([{ match_type: 5, mmsi: 273123456, imo: 9558050, ship_name: "KIMBERLY C", last_time: "2026-07-29 08:00:00" }])), { status: 200 });
    }
    return new Response(JSON.stringify(sfOk({
      mmsi: 273123456, imo: 9558050, ship_name: "KIMBERLY C", lat: 44.16, lng: 28.65,
      sog: 0.2, cog: 180, draught: 3.1, dest: "SULINA", destcode: "ROSUL", last_time: "2026-07-29 08:00:00",
    })), { status: 200 });
  }) as typeof fetch;

  const p = new ShipFinderProvider();
  const out = await p.latestPositions([9558050]);
  assert.equal(out.errors.length, 0);
  assert.equal(out.fixes.length, 1);
  assert.equal(out.fixes[0].lat, 44.16);
  assert.equal(out.fixes[0].lon, 28.65);
  assert.equal(out.fixes[0].draughtM, 3.1);
  assert.equal(out.fixes[0].destinationText, "ROSUL", "destcode preferred over free text");
  assert.ok(urls[0].includes("/v1/AIS/VesselSearch"), "the doc's path, never the legacy /apicall/v3/ one");
  assert.ok(urls[0].includes("key=test-key"), "?key= auth, never a Bearer header");
  assert.ok(urls[1].includes("/v1/AIS/VesselPositionSingle"));
});

test("a missing last_time is an error entry, never a fabricated fresh fix", async () => {
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("VesselSearch")) return new Response(JSON.stringify(sfOk([{ match_type: 5, mmsi: 1, imo: 1 }])), { status: 200 });
    return new Response(JSON.stringify(sfOk({ mmsi: 1, imo: 1, lat: 44, lng: 28 })), { status: 200 });
  }) as typeof fetch;
  const out = await new ShipFinderProvider().latestPositions([1]);
  assert.equal(out.fixes.length, 0);
  assert.match(out.errors[0], /no last_time/);
});

test("historyTrack maps the documented shape (epoch utc), and a revoked grant names itself", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(sfOk([
    { data_source: 0, utc: 1784728633, lng: 28.932027, lat: 40.977783, sog: 0.1, cog: 344 },
    { data_source: 0, utc: 1784728503, lng: 28.932, lat: 40.977722, sog: 0, cog: 14 },
  ])), { status: 200 })) as typeof fetch;
  const p = new ShipFinderProvider();
  const track = await p.historyTrack(255806518, new Date("2026-07-22T00:00:00Z"), new Date("2026-07-29T00:00:00Z"));
  assert.equal(track.length, 2);
  assert.equal(track[0].observedAt < track[1].observedAt, true, "sorted ascending — vendor order never assumed");
  assert.equal(track[1].courseDeg, 344);

  globalThis.fetch = (async () => new Response(JSON.stringify({ status: 21, msg: "No service usage permission" }), { status: 200 })) as typeof fetch;
  await assert.rejects(() => p.historyTrack(1, new Date(0), new Date(1)), ShipFinderGrantMissing);
});

test("vendor status 21 mid-call maps to the grant error, naming the dataset", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ status: 21, msg: "No service usage permission" }), { status: 200 })) as typeof fetch;
  await assert.rejects(() => new ShipFinderProvider().flagOf(273123456), /No service usage permission|grant/i);
});

test("detectKeyGrantLost: unhealthy depended-on key fires sev 3; unset depended-on key fires; healthy key silent", () => {
  const fired = detectKeyGrantLost([
    { env: "DATALASTIC_API_KEY", configured: true, hasVerifiedDependencies: true, health: { ok: false, detail: "key_status=expired" } },
    { env: "SHIPFINDER_API_KEY", configured: false, hasVerifiedDependencies: true, health: null },
    { env: "BETTERCONTACT_API_KEY", configured: true, hasVerifiedDependencies: true, health: { ok: true, detail: "fine" } },
    { env: "VESELFINDER_API_KEY", configured: false, hasVerifiedDependencies: false, health: null },
  ], NOW);
  assert.equal(fired.length, 2);
  assert.equal(fired[0].severity, 3);
  assert.match(fired[0].title, /DATALASTIC_API_KEY/);
  assert.equal(fired[1].severity, 2);
  assert.match(fired[1].title, /NOT SET/);
  assert.equal(detectKeyGrantLost([{ env: "X", configured: true, hasVerifiedDependencies: true, health: { ok: true, detail: "fine" } }], NOW).length, 0);
});
