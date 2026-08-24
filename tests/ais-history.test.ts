import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { reconstructCalls, runHistoryBackfill, HISTORY_WINDOW_TIERS } from "../lib/ais/history";
import { __primeGazetteerCache } from "../lib/engine/matching/gazetteer";
import { fakeSupabase } from "./fake-supabase";

/**
 * X16.3 history backfill: dwell reconstruction over a vessel_history fix
 * stream (stationary gaps EXTEND a segment; movement closes it), the 30-day
 * vendor cap chunked, overlap dedup against live-observed calls, the
 * backfilled flag on every insert. Ports: ROCND (44.15, 28.7), BGVAR
 * (43.18, 27.95) — primed into the gazetteer index (X55.10: the attribution
 * index is the gazetteer's; the primed rows carry the demoted baseline's
 * positions).
 */
__primeGazetteerCache([
  { code: "ROCND", name: "Constanta", lat: 44.15, lon: 28.7 },
  { code: "BGVAR", name: "Varna", lat: 43.18, lon: 27.95 },
]);

const REAL_FETCH = globalThis.fetch;
const KEY = "DATALASTIC_API_KEY";

beforeEach(() => { process.env[KEY] = "test-key"; });
afterEach(() => { globalThis.fetch = REAL_FETCH; delete process.env[KEY]; });

const near = (lat: number, lon: number) => ({ lat: lat + 0.01, lon: lon + 0.01 });
const fix = (lat: number, lon: number, speed: number, at: string, destination?: string) =>
  ({ lat, lon, speedKn: speed, destinationText: destination ?? null, observedAt: at });

test("reconstructCalls: a stationary segment closes on movement; the window-end segment stays OPEN", () => {
  const cnd = near(44.15, 28.7);
  const fixes = [
    fix(cnd.lat, cnd.lon, 0.2, "2026-07-01T00:00:00Z"),
    fix(cnd.lat, cnd.lon, 0.0, "2026-07-03T12:00:00Z"), // stationary gap — same segment
    fix(44.0, 29.5, 11, "2026-07-04T00:00:00Z"),        // underway — closes it
    fix(cnd.lat, cnd.lon, 0.1, "2026-07-10T00:00:00Z"), // back alongside — still there at window end
  ];
  const calls = reconstructCalls(9439566, fixes);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].port, "ROCND");
  assert.equal(calls[0].first_seen_at, "2026-07-01T00:00:00Z");
  assert.equal(calls[0].departed_at, "2026-07-04T00:00:00Z");
  assert.equal(calls[0].fixes_count, 2);
  assert.equal(calls[1].departed_at, null, "open at window end — she may still be there");
});

test("reconstructCalls: a port hop closes the first segment at its last sighting, not at the next port", () => {
  const cnd = near(44.15, 28.7);
  const var_ = near(43.18, 27.95);
  const calls = reconstructCalls(9439566, [
    fix(cnd.lat, cnd.lon, 0.1, "2026-07-01T00:00:00Z"),
    fix(var_.lat, var_.lon, 0.1, "2026-07-05T00:00:00Z"),
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].port, "ROCND");
  assert.equal(calls[0].departed_at, "2026-07-01T00:00:00Z", "last sighting at the old port — the transit itself is unobserved");
  assert.equal(calls[1].port, "BGVAR");
});

const historyPayload = (positions: Record<string, unknown>[]) => ({
  data: { uuid: "u", name: "MV TEST", mmsi: "271000001", imo: "9439566", positions },
  meta: { duration: 0.04, endpoint: "/api/v0/vessel_history", success: true },
});

test("runHistoryBackfill: chunks the vendor 30-day cap, inserts flagged backfilled rows, skips overlaps", async () => {
  const cnd = near(44.15, 28.7);
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    // the fixes land in the chunk that contains them; the other two chunks
    // come back empty (a stationary vessel has gaps, per the vendor docs)
    const positions = urls.length === 1 ? [
      { lat: cnd.lat, lon: cnd.lon, speed: 0.1, course: 0, heading: 0, destination: "", last_position_epoch: 1784000000, last_position_UTC: "2026-07-10T00:00:00Z" },
      { lat: cnd.lat, lon: cnd.lon, speed: 0.2, course: 0, heading: 0, destination: "ROUAN", last_position_epoch: 1784100000, last_position_UTC: "2026-07-12T00:00:00Z" },
    ] : [];
    return new Response(JSON.stringify(historyPayload(positions)), { status: 200 });
  }) as typeof fetch;

  const { db, writes } = fakeSupabase({ port_calls: [] });
  const stats = await runHistoryBackfill(db, 9439566, "repeat_trader", { now: new Date("2026-07-28T00:00:00Z") });
  assert.equal(stats.days, HISTORY_WINDOW_TIERS.repeat_trader); // 90
  assert.equal(stats.credits_spent, 90, "1 credit per vessel-day, stated");
  assert.equal(urls.length, 3, "90 days at the vendor's 30-day from→to cap = 3 calls");
  assert.ok(urls.every((u) => /vessel_history\?/.test(u) && /from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}/.test(u)));

  const inserted = writes.filter((w) => w.table === "port_calls" && w.op === "insert");
  assert.equal(inserted.length, 1);
  const row = inserted[0].row as Record<string, unknown>;
  assert.equal(row.backfilled, true);
  assert.equal(row.source, "datalastic_history");
  assert.equal(row.port, "ROCND");
  assert.equal(row.fixes_count, 2);
  assert.match(String(row.inferred_note), /backfilled/);
});

test("runHistoryBackfill: a live-observed overlapping call wins — no duplicate", async () => {
  const cnd = near(44.15, 28.7);
  globalThis.fetch = (async () => new Response(JSON.stringify(historyPayload([
    { lat: cnd.lat, lon: cnd.lon, speed: 0.1, last_position_UTC: "2026-07-10T00:00:00Z" },
  ])), { status: 200 })) as typeof fetch;

  // an existing live call overlapping the reconstruction window
  const { db, writes } = fakeSupabase({
    port_calls: [{ id: "pc1", imo: 9439566, port: "ROCND", first_seen_at: "2026-07-09T00:00:00Z", last_seen_at: "2026-07-11T00:00:00Z", departed_at: null }],
  });
  const stats = await runHistoryBackfill(db, 9439566, "wave1", { now: new Date("2026-07-28T00:00:00Z") });
  assert.equal(stats.calls_skipped_overlap, 1);
  assert.equal(stats.calls_inserted, 0);
  assert.ok(!writes.some((w) => w.table === "port_calls" && w.op === "insert"));
});

test("runHistoryBackfill: vendor 404 = honest empty (unseen vessel), never an error", async () => {
  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
  const { db } = fakeSupabase({});
  const stats = await runHistoryBackfill(db, 9999999, "wave1", { now: new Date("2026-07-28T00:00:00Z") });
  assert.equal(stats.fixes_read, 0);
  assert.equal(stats.calls_inserted, 0);
  assert.equal(stats.errors.length, 0);
});

test("reconstructCalls: a speedless fix neither extends nor closes a segment — no fabricated departure", () => {
  const cnd = near(44.15, 28.7);
  const calls = reconstructCalls(9439566, [
    fix(cnd.lat, cnd.lon, 0.1, "2026-07-01T00:00:00Z"),
    { lat: cnd.lat, lon: cnd.lon, speedKn: null, destinationText: null, observedAt: "2026-07-02T00:00:00Z" },
    fix(cnd.lat, cnd.lon, 0.2, "2026-07-03T00:00:00Z"),
  ]);
  assert.equal(calls.length, 1, "the null-speed gap must not split one stay into two calls");
  assert.equal(calls[0].fixes_count, 2);
  assert.equal(calls[0].departed_at, null);
});

test("runHistoryBackfill: a mid-window 404 is NAMED, billed days are honest, the note says what it covers", async () => {
  const cnd = near(44.15, 28.7);
  let call = 0;
  globalThis.fetch = (async () => {
    call++;
    if (call === 1) {
      return new Response(JSON.stringify(historyPayload([
        { lat: cnd.lat, lon: cnd.lon, speed: 0.1, last_position_UTC: "2026-07-10T00:00:00Z" },
      ])), { status: 200 });
    }
    return new Response("not found", { status: 404 }); // older chunks: no vendor coverage
  }) as typeof fetch;
  const { db, writes } = fakeSupabase({ port_calls: [] });
  const stats = await runHistoryBackfill(db, 9439566, "repeat_trader", { now: new Date("2026-07-28T00:00:00Z") });
  assert.equal(stats.credits_spent, 30, "only the successful chunk bills — a 404 chunk is free");
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0], /truncated/);
  const row = writes.find((w) => w.table === "port_calls")!.row as Record<string, unknown>;
  assert.match(String(row.inferred_note), /truncated/, "the insert must not claim the full 90 d it did not read");
  assert.match(String(row.inferred_note), /18 d/);
});

test("X23.5: segments at the same port within 36 h merge (anchorage drift is not two calls)", () => {
  const cnd = near(44.15, 28.7);
  const calls = reconstructCalls(9439566, [
    fix(cnd.lat, cnd.lon, 0.2, "2026-07-01T00:00:00Z"),
    fix(cnd.lat, cnd.lon, 1.5, "2026-07-02T00:00:00Z"), // swings across 1 kn — old logic split here
    fix(cnd.lat, cnd.lon, 0.1, "2026-07-02T12:00:00Z"), // back to anchor, 12 h later — ONE call
    fix(cnd.lat, cnd.lon, 0.3, "2026-07-05T00:00:00Z"),
  ]);
  assert.equal(calls.length, 1, "the swing at anchor is one call, not two");
  assert.equal(calls[0].fixes_count, 3);
  assert.equal(calls[0].departed_at, null);
});

test("X23.5: a gap over 36 h does NOT merge (that IS two calls)", () => {
  const cnd = near(44.15, 28.7);
  const calls = reconstructCalls(9439566, [
    fix(cnd.lat, cnd.lon, 0.2, "2026-07-01T00:00:00Z"),
    fix(44.0, 29.5, 11, "2026-07-02T00:00:00Z"),
    fix(cnd.lat, cnd.lon, 0.1, "2026-07-04T00:00:00Z"), // 2 days later
  ]);
  assert.equal(calls.length, 2);
});
