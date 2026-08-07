import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runAisStreamWindow, STREAM_WINDOW_MS, AISSTREAM_URL, type StreamSocket } from "@/lib/ais/stream";

export const runtime = "nodejs";
export const maxDuration = 300; // one 240 s window + the flush margin

/**
 * X42.34(ii) — /api/workers/ais-stream: the rolling AIS feed. One bounded
 * websocket window per invocation; the cron re-fires it every 5 minutes, so
 * vessel_positions stays warm between vendor polls and the lane's S1/S4 go
 * DB-first. Fails closed and LOUD without AISSTREAM_API_KEY.
 */
function connectSocket(boxes: Parameters<typeof runAisStreamWindow>[1]["connect"] extends (b: infer B) => unknown ? B : never): StreamSocket {
  const WSImpl = globalThis.WebSocket;
  if (!WSImpl) throw new Error("no WebSocket in this runtime — the stream worker needs Node ≥ 22");
  const ws = new WSImpl(AISSTREAM_URL);
  const handlers: { message: ((d: string) => void)[]; open: (() => void)[]; error: ((e: unknown) => void)[] } = { message: [], open: [], error: [] };
  ws.addEventListener("message", (ev) => { for (const cb of handlers.message) cb(typeof ev.data === "string" ? ev.data : ""); });
  ws.addEventListener("open", () => { for (const cb of handlers.open) cb(); });
  ws.addEventListener("error", (ev) => { for (const cb of handlers.error) cb((ev as ErrorEvent).message ?? "socket error"); });
  void boxes;
  return {
    send: (d) => ws.send(d),
    close: () => ws.close(),
    onMessage: (cb) => handlers.message.push(cb),
    onOpen: (cb) => handlers.open.push(cb),
    onError: (cb) => handlers.error.push(cb),
  };
}

async function run() {
  if (!process.env.AISSTREAM_API_KEY) {
    return NextResponse.json({ error: "AISSTREAM_API_KEY not configured — the rolling feed is off (named, never faked)" }, { status: 500 });
  }
  const db = supabaseAdmin();
  const stats = await withHeartbeat(
    "ais-stream",
    () => runAisStreamWindow(db, { connect: () => connectSocket([]), durationMs: STREAM_WINDOW_MS }),
    (s) => ({ claimed: s.frames, processed: s.positions_written, failed: s.dropped, errors: [...s.errors, ...s.notes].slice(0, 12) }),
  );
  return NextResponse.json({ status: "ok", ...stats });
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return await run();
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return await run();
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
