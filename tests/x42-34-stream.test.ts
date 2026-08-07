/**
 * X42.34(ii) — the AISStream rolling feed: frame parsing, the bounded
 * subscription, MMSI→IMO linking, and the flush into vessel_positions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  circleToBox, parseAisFrame, aisEtaToIso, runAisStreamWindow, STREAM_MAX_BOXES,
  type StreamSocket, type StreamBox,
} from "../lib/ais/stream";

test("X42.34(ii): circle→box math — 1 nm = 1/60° lat, lon scaled by cos", () => {
  const b = circleToBox(44.0, 28.0, 60);
  assert.ok(Math.abs(b.latMin - 43) < 1e-9 && Math.abs(b.latMax - 45) < 1e-9, "60 nm = 1° of latitude");
  const dLon = b.lonMax - 28.0;
  assert.ok(dLon > 1.2 && dLon < 1.6, `lon degrees stretch by 1/cos(44°) ≈ 1.39 — got ${dLon.toFixed(2)}`);
});

test("X42.34(ii): position frames parse; junk drops with a reason; freshness is never fabricated", () => {
  const now = new Date("2026-08-07T10:00:00Z");
  const good = parseAisFrame({
    MessageType: "PositionReport",
    MetaData: { MMSI: 271000111, ShipName: "MV ROLLING", time_utc: "2026-08-07 09:59:58" },
    Message: { PositionReport: { UserID: 271000111, Latitude: 44.1, Longitude: 28.6, Sog: 0.2, Cog: 90, NavigationalStatus: 5 } },
  }, now);
  assert.ok(good.frame);
  assert.equal(good.frame.kind, "position");
  assert.equal(good.frame.mmsi, 271000111);
  assert.equal(good.frame.observedAt, "2026-08-07T09:59:58.000Z");

  const noTs = parseAisFrame({ MessageType: "PositionReport", MetaData: { MMSI: 1 }, Message: { PositionReport: { UserID: 1, Latitude: 1, Longitude: 1 } } }, now);
  assert.ok(noTs.frame && noTs.frame.observedAt === null, "no timestamp → null, never now");
  const junk = parseAisFrame({ MessageType: "PositionReport", MetaData: {}, Message: { PositionReport: { Latitude: 95, Longitude: 1 } } }, now);
  assert.equal(junk.frame, null);
  assert.ok(junk.note);

  const stat = parseAisFrame({
    MessageType: "ShipStaticData",
    MetaData: { MMSI: 271000111, time_utc: "2026-08-07 09:59:59" },
    Message: { ShipStaticData: { UserID: 271000111, ImoNumber: 9439566, MaximumStaticDraught: 12.3, Destination: "MUNDRA", Eta: { Month: 8, Day: 12, Hour: 6, Minute: 0 } } },
  }, now);
  assert.ok(stat.frame && stat.frame.kind === "static");
  assert.equal(stat.frame.imo, 9439566);
  assert.equal(stat.frame.draughtM, 12.3);
  assert.equal(stat.frame.destination, "MUNDRA");
  assert.equal(stat.frame.etaText, "2026-08-12T06:00:00.000Z");
});

test("X42.34(ii): the AIS ETA completes against now — a past date rolls forward, never backwards-guessed", () => {
  const now = new Date("2026-08-07T10:00:00Z");
  assert.equal(aisEtaToIso({ Month: 8, Day: 12, Hour: 6, Minute: 0 }, now), "2026-08-12T06:00:00.000Z");
  assert.equal(aisEtaToIso({ Month: 1, Day: 10, Hour: 0, Minute: 0 }, now), "2027-01-10T00:00:00.000Z", "January heard in August is next year's");
  assert.equal(aisEtaToIso(null, now), null);
  assert.equal(aisEtaToIso({ Month: 0, Day: 0 }, now), null);
});

// ---------- the window runner over a fake socket ----------

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: [string, string, unknown][] = [];
      const b: Row = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "not", "order", "select"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rows.push(p as never); return chain(); };
      let pendingUpdate: Row | null = null;
      b.update = (p: unknown) => { pendingUpdate = p as Row; return chain(); };
      b.upsert = (p: unknown) => {
        for (const row of (Array.isArray(p) ? p : [p]) as Row[]) {
          const key = row.mmsi != null ? `mmsi:${row.mmsi}` : row.imo != null ? `imo:${row.imo}:${row.ts}` : `id:${row.id}`;
          const ix = rows.findIndex((r) => (r.mmsi != null ? `mmsi:${r.mmsi}` : r.imo != null ? `imo:${r.imo}:${r.ts}` : `id:${r.id}`) === key);
          if (ix >= 0) rows[ix] = { ...rows[ix], ...row };
          else rows.push(row as never);
        }
        return chain();
      };
      b.then = (ok: (v: unknown) => unknown) => {
        if (pendingUpdate) {
          const matched = filtered();
          for (const r of matched) Object.assign(r, pendingUpdate);
          return Promise.resolve({ data: matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, tables };
}

function fakeSocket(frames: unknown[]): StreamSocket & { sent: string[] } {
  const cbs: { message: ((d: string) => void)[] } = { message: [] };
  const sent: string[] = [];
  const sock = {
    sent,
    send: (d: string) => {
      sent.push(d);
      // on subscribe, the fixture frames stream in
      for (const f of frames) for (const cb of cbs.message) cb(JSON.stringify(f));
    },
    close: () => {},
    onMessage: (cb: (d: string) => void) => cbs.message.push(cb),
    // the open event fires once a listener attaches — the runner registers
    // after its (async) box read, so construction-time firing would be missed
    onOpen: (cb: () => void) => { queueMicrotask(cb); },
    onError: () => {},
  };
  return sock;
}

test("X42.34(ii): one window subscribes BOUNDED, links MMSI→IMO, writes positions; unlinked hulls hit the MMSI lane", async () => {
  process.env.AISSTREAM_API_KEY = "test-key";
  const db = fakeDb({
    cargo_orders: [{ id: "o1", status: "active", load_lat: 19.0, load_lon: 72.8, reach_radius_nm: 600 }],
    sweep_geometry: [{ lat: 41.1, lon: 29.1, radius_nm: 60, priority: 20, enabled: true }],
    vessels: [{ imo: 9439566, mmsi: 271000111 }],
    vessel_mmsi_stubs: [],
    vessel_positions: [],
  });
  const frames = [
    { MessageType: "PositionReport", MetaData: { MMSI: 271000111, ShipName: "MV LINKED", time_utc: "2026-08-07 09:59:58" },
      Message: { PositionReport: { UserID: 271000111, Latitude: 19.2, Longitude: 72.5, Sog: 0.1, Cog: 0, NavigationalStatus: 1 } } },
    { MessageType: "ShipStaticData", MetaData: { MMSI: 271000111, time_utc: "2026-08-07 09:59:59" },
      Message: { ShipStaticData: { UserID: 271000111, ImoNumber: 9439566, MaximumStaticDraught: 12.3, Destination: "MUNDRA" } } },
    { MessageType: "PositionReport", MetaData: { MMSI: 355999000, ShipName: "UNKNOWN HULL", time_utc: "2026-08-07 09:59:57" },
      Message: { PositionReport: { UserID: 355999000, Latitude: 20.0, Longitude: 72.9, Sog: 11, Cog: 180, NavigationalStatus: 0 } } },
  ];
  const sock = fakeSocket(frames);
  const stats = await runAisStreamWindow(db.client as never, {
    connect: () => sock,
    durationMs: 60,
    flushMs: 20,
    now: () => new Date("2026-08-07T10:00:00Z"),
  });
  const sub = JSON.parse(sock.sent[0]);
  assert.equal(sub.APIKey, "test-key");
  assert.ok(sub.BoundingBoxes.length >= 2 && sub.BoundingBoxes.length <= STREAM_MAX_BOXES, "bounded by the order circle + geometry");
  assert.deepEqual(sub.FilterMessageTypes, ["PositionReport", "ShipStaticData"]);
  assert.equal(stats.positions_written, 1, "the linked hull's position landed");
  const pos = db.tables.vessel_positions.find((r) => r.imo === 9439566)!;
  assert.ok(pos, "imo-keyed");
  assert.equal(pos.source, "ais_stream");
  assert.equal(stats.statics_applied, 1, "the static frame applied draught/destination");
  assert.equal(db.tables.vessel_positions[0].draught_m, 12.3);
  assert.equal(stats.unlinked_mmsi, 1);
  assert.equal(stats.mmsi_stubs_touched, 1, "the unknown hull took the MMSI lane — never a synthetic imo");
  assert.ok(db.tables.vessel_mmsi_stubs.some((r) => r.mmsi === 355999000));
});

test("X42.34(ii): nothing to watch is a named no-op, never a planet-wide subscription", async () => {
  const db = fakeDb({ cargo_orders: [], sweep_geometry: [], vessels: [], vessel_mmsi_stubs: [], vessel_positions: [] });
  let connected = false;
  const stats = await runAisStreamWindow(db.client as never, {
    connect: () => { connected = true; return fakeSocket([]); },
    durationMs: 30,
    flushMs: 10,
  });
  assert.equal(connected, false, "no boxes → the socket never opens");
  assert.ok(stats.notes.some((n) => n.includes("NOTHING to watch")), "named");
});
