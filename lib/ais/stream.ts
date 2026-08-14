/**
 * X42.34(ii) — THE AISSTREAM ROLLING FEED: geography becomes FREE at query
 * time. AISSTREAM_API_KEY was configured and unused; the vendor poll was the
 * only eyes. This worker holds the websocket open for one bounded window
 * (serverless: maxDuration, never a daemon), batches the frames into
 * vessel_positions, and the cron re-fires it — a rolling feed, so S1/S4 go
 * increasingly DB-first and Datalastic becomes the gap-filler.
 *
 * Doctrine carried over from the poll lanes:
 *  - a frame without a usable timestamp NEVER fabricates freshness;
 *  - positions are imo-keyed (vessel_positions.imo FK): the MMSI→IMO link
 *    comes from vessels.mmsi / vessel_mmsi_stubs, and an unlinked MMSI lands
 *    as an mmsi stub (X13.2), never a synthetic key;
 *  - ShipStaticData frames carry draught/destination/ETA/IMO — they UPDATE
 *    the hull's latest position row's static fields and teach the link;
 *  - the subscription is BOUNDED by the union of open-order circles and the
 *    watched sweep geometry (volume sanity), never the whole planet.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { basinForPoint, recordBasinPresence } from "@/lib/ais/basin-fleets";
import { orderCaptureCircles } from "@/lib/ais/isochrone";

export const AISSTREAM_URL = "wss://stream.aisstream.io/v0/stream";
/** One window's length — the route's maxDuration minus the flush margin. */
export const STREAM_WINDOW_MS = 240_000;
export const STREAM_FLUSH_MS = 10_000;
/** The subscription's box ceiling — open orders first, then watched geometry. */
export const STREAM_MAX_BOXES = 25;

export interface StreamBox { latMin: number; latMax: number; lonMin: number; lonMax: number }

/** A circle → the subscription's bounding box (1 nm = 1/60° lat; lon scales by cos). */
export function circleToBox(lat: number, lon: number, radiusNm: number): StreamBox {
  const dLat = radiusNm / 60;
  const dLon = radiusNm / (60 * Math.max(0.15, Math.cos((lat * Math.PI) / 180)));
  return {
    latMin: Math.max(-90, lat - dLat), latMax: Math.min(90, lat + dLat),
    lonMin: Math.max(-180, lon - dLon), lonMax: Math.min(180, lon + dLon),
  };
}

/** The boxes the feed watches: every active order's capture set — the X49.2
 *  basin circles when the order carries a complete isochrone, else the one
 *  legacy radial circle — then the enabled sweep geometry, capped. */
export async function streamBoxes(db: SupabaseClient): Promise<{ boxes: StreamBox[]; sources: { orders: number; geometry: number } }> {
  const boxes: StreamBox[] = [];
  let orders = 0;
  let geometry = 0;
  const { data: orderRows, error: oErr } = await db
    .from("cargo_orders")
    .select("id, load_lat, load_lon, reach_radius_nm, reach_basins")
    .eq("status", "active")
    .not("load_lat", "is", null)
    .not("reach_radius_nm", "is", null)
    .limit(50);
  if (oErr) throw new Error(`stream boxes (orders): ${oErr.message}`);
  for (const o of orderRows ?? []) {
    const circles = orderCaptureCircles(o as { load_lat: number; load_lon: number; reach_radius_nm: number; reach_basins?: unknown });
    for (const c of circles ?? [{ lat: o.load_lat as number, lon: o.load_lon as number, radius_nm: o.reach_radius_nm as number, basin: null }]) {
      boxes.push(circleToBox(c.lat, c.lon, c.radius_nm));
    }
    orders++;
  }
  if (boxes.length < STREAM_MAX_BOXES) {
    const { data: geom, error: gErr } = await db
      .from("sweep_geometry")
      .select("lat, lon, radius_nm, priority")
      .eq("enabled", true)
      .order("priority", { ascending: true })
      .limit(STREAM_MAX_BOXES);
    if (gErr) throw new Error(`stream boxes (geometry): ${gErr.message}`);
    for (const g of geom ?? []) {
      if (boxes.length >= STREAM_MAX_BOXES) break;
      boxes.push(circleToBox(g.lat as number, g.lon as number, g.radius_nm as number));
      geometry++;
    }
  }
  return { boxes: boxes.slice(0, STREAM_MAX_BOXES), sources: { orders, geometry } };
}

/* ── the frame parsing (pure, pinned) ── */

export interface StreamFrame {
  mmsi: number;
  imo: number | null;
  name: string | null;
  lat: number | null;
  lon: number | null;
  sogKn: number | null;
  cogDeg: number | null;
  navStatus: number | null;
  draughtM: number | null;
  destination: string | null;
  etaText: string | null;
  observedAt: string | null;
  kind: "position" | "static";
}

const numOrNull = (x: unknown): number | null => {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

/** AISStream's ETA is MM-DD HH:MM UTC — no year; complete against now (a
 *  date already past rolls forward — never a guessed year backwards). */
export function aisEtaToIso(eta: { Month?: number; Day?: number; Hour?: number; Minute?: number } | null | undefined, now: Date): string | null {
  if (!eta || !eta.Month || !eta.Day) return null;
  let year = now.getUTCFullYear();
  const mk = (y: number) => Date.UTC(y, eta.Month! - 1, eta.Day!, eta.Hour ?? 0, eta.Minute ?? 0);
  if (mk(year) < now.getTime() - 7 * 86_400_000) year += 1; // over a week past → next year's
  return new Date(mk(year)).toISOString();
}

/** One raw frame → the normalized shape, or null with the reason when it's
 *  not a usable vessel frame. Never throws on vendor junk. */
export function parseAisFrame(raw: unknown, now: Date): { frame: StreamFrame | null; note?: string } {
  const m = raw as { MessageType?: string; MetaData?: Record<string, unknown>; Message?: Record<string, Record<string, unknown>> };
  const meta = m.MetaData ?? {};
  if (m.MessageType === "PositionReport") {
    const p = m.Message?.PositionReport ?? {};
    const mmsi = numOrNull(p.UserID ?? meta.MMSI);
    const lat = numOrNull(p.Latitude ?? meta.latitude);
    const lon = numOrNull(p.Longitude ?? meta.longitude);
    if (mmsi == null || lat == null || lon == null) return { frame: null, note: "position frame without mmsi/lat/lon — dropped" };
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return { frame: null, note: `position frame with out-of-range coords (${lat},${lon}) — dropped` };
    const ts = typeof meta.time_utc === "string" ? meta.time_utc : null;
    return {
      frame: {
        mmsi, imo: null, name: (meta.ShipName as string)?.trim() || null,
        lat, lon,
        sogKn: numOrNull(p.Sog), cogDeg: numOrNull(p.Cog), navStatus: numOrNull(p.NavigationalStatus),
        draughtM: null, destination: null, etaText: null,
        observedAt: ts ? new Date(ts.replace(" ", "T") + (ts.endsWith("Z") ? "" : "Z")).toISOString() : null,
        kind: "position",
      },
    };
  }
  if (m.MessageType === "ShipStaticData") {
    const s = m.Message?.ShipStaticData ?? {};
    const mmsi = numOrNull(s.UserID ?? meta.MMSI);
    if (mmsi == null) return { frame: null, note: "static frame without mmsi — dropped" };
    const ts = typeof meta.time_utc === "string" ? meta.time_utc : null;
    return {
      frame: {
        mmsi, imo: numOrNull(s.ImoNumber), name: (meta.ShipName as string)?.trim() || (s.Name as string)?.trim() || null,
        lat: null, lon: null, sogKn: null, cogDeg: null, navStatus: null,
        draughtM: numOrNull(s.MaximumStaticDraught ?? s.Draught),
        destination: typeof s.Destination === "string" && s.Destination.trim() ? s.Destination.trim() : null,
        etaText: aisEtaToIso(s.Eta as never, now),
        observedAt: ts ? new Date(ts.replace(" ", "T") + (ts.endsWith("Z") ? "" : "Z")).toISOString() : null,
        kind: "static",
      },
    };
  }
  return { frame: null }; // other message types — subscribed-out, ignore silently
}

/** The socket interface the window runner needs — the route's real socket
 *  and the tests' fake both satisfy it. */
export interface StreamSocket {
  send(data: string): void;
  close(): void;
  onMessage(cb: (data: string) => void): void;
  onOpen(cb: () => void): void;
  onError(cb: (err: unknown) => void): void;
}

export interface StreamRunStats {
  frames: number;
  positions_written: number;
  statics_applied: number;
  mmsi_stubs_touched: number;
  unlinked_mmsi: number;
  dropped: number;
  boxes: number;
  window_ms: number;
  errors: string[];
  notes: string[];
}

/**
 * One bounded window: subscribe, collect, flush every STREAM_FLUSH_MS (latest
 * per hull wins within the batch), close. The connect seam takes the socket
 * factory so the tests drive it with fixtures.
 */
export async function runAisStreamWindow(
  db: SupabaseClient,
  opts: {
    connect: (boxes: StreamBox[]) => StreamSocket;
    durationMs?: number;
    flushMs?: number;
    now?: () => Date;
  },
): Promise<StreamRunStats> {
  const now = opts.now ?? (() => new Date());
  const stats: StreamRunStats = {
    frames: 0, positions_written: 0, statics_applied: 0, mmsi_stubs_touched: 0,
    unlinked_mmsi: 0, dropped: 0, boxes: 0, window_ms: opts.durationMs ?? STREAM_WINDOW_MS,
    errors: [], notes: [],
  };
  const { boxes, sources } = await streamBoxes(db);
  stats.boxes = boxes.length;
  stats.notes.push(`subscription bounded by ${sources.orders} open-order circle(s) + ${sources.geometry} watched geometry rows → ${boxes.length} boxes`);
  if (boxes.length === 0) {
    stats.notes.push("no open-order circles and no enabled geometry — the feed has NOTHING to watch; the window is a named no-op");
    return stats;
  }

  // the MMSI→IMO link map, refreshed per flush from the registry
  const imoByMmsi = new Map<number, number>();
  let linkLoaded = false;
  const loadLinks = async () => {
    const [{ data: vRows }, { data: sRows }] = await Promise.all([
      db.from("vessels").select("imo, mmsi").not("mmsi", "is", null).limit(10000),
      db.from("vessel_mmsi_stubs").select("mmsi").limit(10000),
    ]);
    for (const v of vRows ?? []) if (v.mmsi != null) imoByMmsi.set(v.mmsi as number, v.imo as number);
    for (const s of sRows ?? []) if (!imoByMmsi.has(s.mmsi as number)) imoByMmsi.set(s.mmsi as number, -1); // known stub, no imo
    linkLoaded = true;
  };

  const pending = new Map<string, StreamFrame>(); // "mmsi:kind" → latest frame
  let socket: StreamSocket | null = null;
  let opened = false;
  let socketError: string | null = null;

  const flush = async () => {
    if (!linkLoaded) {
      try { await loadLinks(); } catch (e) { stats.errors.push(`link map: ${(e as Error).message.slice(0, 120)}`); return; }
    }
    if (!pending.size) return;
    const batch = [...pending.values()];
    pending.clear();
    const posRows: Record<string, unknown>[] = [];
    const staticPatches: { imo: number; patch: Record<string, unknown> }[] = [];
    for (const f of batch) {
      const imo = f.imo ?? imoByMmsi.get(f.mmsi) ?? null;
      if (f.kind === "static") {
        // the static frame TEACHES the link when it carries the IMO
        if (f.imo != null) imoByMmsi.set(f.mmsi, f.imo);
        if (imo != null && imo > 0) {
          const patch: Record<string, unknown> = {};
          if (f.draughtM != null) patch.draught_m = f.draughtM;
          if (f.destination != null) patch.destination_text = f.destination;
          if (Object.keys(patch).length) staticPatches.push({ imo, patch });
        }
        continue;
      }
      if (f.observedAt == null) { stats.dropped++; continue; } // freshness is never fabricated
      if (imo == null || imo <= 0) {
        // unlinked: the MMSI lane keeps her (X13.2) — a synthetic imo is forbidden
        stats.unlinked_mmsi++;
        if (!imoByMmsi.has(f.mmsi)) {
          imoByMmsi.set(f.mmsi, -1);
          const { error } = await db.from("vessel_mmsi_stubs").upsert({
            mmsi: f.mmsi, name: f.name ?? `mmsi ${f.mmsi}`, identity_confidence: "ais_stream",
            updated_at: now().toISOString(),
          }, { onConflict: "mmsi" });
          if (error) stats.errors.push(`mmsi stub ${f.mmsi}: ${error.message.slice(0, 100)}`);
          else stats.mmsi_stubs_touched++;
        }
        continue;
      }
      posRows.push({
        imo, ts: f.observedAt, geo: `(${f.lon},${f.lat})`, lat: f.lat, lon: f.lon,
        observed_at: f.observedAt, source: "ais_stream",
      });
    }
    // positions FIRST, then the static patches — a static frame arriving with
    // its position in the same batch must find the row to update
    if (posRows.length) {
      const { error } = await db.from("vessel_positions").upsert(posRows, { onConflict: "imo,ts" });
      if (error) stats.errors.push(`positions upsert: ${error.message.slice(0, 120)}`);
      else {
        stats.positions_written += posRows.length;
        // X44.7: presence accrues to the book on the rolling feed too
        const obs: { imo: number; basin: string; at: string }[] = [];
        for (const r of posRows) {
          try {
            const basin = await basinForPoint(db, r.lat as number, r.lon as number);
            if (basin) obs.push({ imo: r.imo as number, basin, at: r.observed_at as string });
          } catch { /* a basin miss never kills a flush */ }
        }
        if (obs.length) {
          const book = await recordBasinPresence(db, obs);
          stats.errors.push(...book.errors.slice(0, 3));
        }
      }
    }
    for (const { imo, patch } of staticPatches) {
      const { error } = await db.from("vessel_positions").update(patch).eq("imo", imo);
      if (error) stats.errors.push(`static apply ${imo}: ${error.message.slice(0, 100)}`);
      else stats.statics_applied++;
    }
  };

  await new Promise<void>((resolve) => {
    const duration = opts.durationMs ?? STREAM_WINDOW_MS;
    const flushEvery = opts.flushMs ?? STREAM_FLUSH_MS;
    const flusher = setInterval(() => { void flush(); }, flushEvery);
    const timer = setTimeout(() => {
      clearInterval(flusher);
      try { socket?.close(); } catch { /* closing is best-effort */ }
      resolve();
    }, duration);

    socket = opts.connect(boxes);
    socket.onOpen(() => {
      opened = true;
      // the subscription: our boxes, the two frame types we read
      socket!.send(JSON.stringify({
        APIKey: process.env.AISSTREAM_API_KEY,
        BoundingBoxes: boxes.map((b) => [[b.latMin, b.lonMin], [b.latMax, b.lonMax]]),
        FilterMessageTypes: ["PositionReport", "ShipStaticData"],
      }));
    });
    socket.onError((err) => {
      socketError = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
    });
    socket.onMessage((data) => {
      let raw: unknown;
      try { raw = JSON.parse(data); } catch { stats.dropped++; return; }
      const { frame, note } = parseAisFrame(raw, now());
      if (note) stats.notes.push(note);
      if (!frame) { stats.dropped++; return; }
      stats.frames++;
      // latest per hull PER KIND — a static frame must never evict the
      // position it accompanies (the mmsi-keyed map lost exactly that race)
      pending.set(`${frame.mmsi}:${frame.kind}`, frame);
    });
    void opened; void socketError;
  });

  await flush(); // the tail
  if (socketError) stats.errors.push(`socket: ${socketError}`);
  return stats;
}
