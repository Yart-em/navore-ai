import { NextRequest, NextResponse } from "next/server";
import { authorizeIngest } from "@/lib/secret-compare";
import { ingestEvent } from "@/lib/ingest/store";
import { normalizeUnipileEvent } from "@/lib/unipile";
import { isReceiptEventName } from "@/lib/unipile-events";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

/**
 * POST /api/ingest/unipile — Zone 1 entry point.
 * Authenticate → normalize → the shared ingest path (lib/ingest/store.ts):
 * verbatim R2 first, atomic dedup claim, own-origin, ledger insert. The same
 * path serves the backfill worker, so a backfilled year and a live webhook
 * can never double-write.
 */
export async function POST(req: NextRequest) {
  /*
   * Header preferred, `?t=` accepted as a fallback — Unipile's webhook UI takes
   * a URL and nothing else, so a header-only endpoint cannot be fed by their
   * product. The query path uses INGEST_QUERY_TOKEN, deliberately NOT the
   * worker secret: see lib/secret-compare.ts for why that separation matters.
   */
  const auth = authorizeIngest(
    req.headers.get("x-ingest-secret"),
    req.nextUrl.searchParams.get("t"),
  );
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const event = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!event || typeof event !== "object") {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  // X42.28/X42.29 repair-round: TRACKING events (mail_opened / link clicks)
  // were arriving here and landing as sender-null inbound messages — the
  // entire "null cohort" (235 rows) was receipts misrouted into the mail
  // lane. lib/unipile-events.ts's own docstring warned: these must not share
  // this endpoint. They get forwarded to their own handler; dedup rides the
  // receipts ledger there.
  //
  // X55.12: the gate is the receipt parser's FULL event vocabulary, not the
  // opens/clicks subset — a bounce or delivery failure is delivery truth and
  // must land a message_receipts row, NEVER a message-ingest one. The old
  // mail_(opened|…)-only regex let exactly those fall through. The
  // tracking_id shape-heuristic stays as the catch for receipt payloads
  // whose event name we do not know yet.
  const evName = String(event.event ?? event.type ?? "").toLowerCase();
  const isTracking = isReceiptEventName(evName) ||
    (event.tracking_id != null && event.message == null && event.email == null);
  if (isTracking) {
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
    try {
      const res = await fetch(`${process.env.APP_ORIGIN ?? req.nextUrl.origin}/api/webhooks/unipile/tracking`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(15_000),
      });
      const json = await res.json().catch(() => ({}));
      return NextResponse.json({ rerouted: "tracking", ...(json as Record<string, unknown>) }, { status: res.ok ? 200 : 200 });
    } catch (e) {
      // a tracking event is a receipt, never a message — even a failed forward
      // must not fall through to ingestEvent (that is the bug being fixed)
      return NextResponse.json({ rerouted: "tracking", recorded: false, note: (e as Error).message.slice(0, 120) }, { status: 200 });
    }
  }

  try {
    const outcome = await ingestEvent(normalizeUnipileEvent(event), {
      // The query token lives in request logs, so a holder of it may be a
      // stranger. A stranger does not get to write to the object store for an
      // account we have never heard of.
      requireKnownAccount: auth.via === "query",
    });
    if (outcome.status === "unknown_account") {
      // 404, and it must NOT read as success: a 2xx here would tell a flooder
      // nothing is wrong, and would tell a genuine misconfiguration the same.
      return NextResponse.json({ error: "unknown account" }, { status: 404 });
    }
    if (outcome.status === "duplicate") return NextResponse.json({ status: "duplicate" }, { status: 200 });
    if (outcome.status === "stored_unassigned") return NextResponse.json(outcome, { status: 202 });
    // X42.24(c): the email hot path — a live email on an ACTIVE thread earns
    // an immediate out-of-band extraction, never a wait behind the backfill.
    // The 5 s doctrine: a timeout means it runs untethered; a failure is
    // named on the response, the message is stored either way.
    let hot: { fired: boolean; reason: string } | null = null;
    if (outcome.status === "ingested" && outcome.direction === "inbound" && outcome.channel === "email" && outcome.thread_ref && outcome.tenant_id && process.env.INGEST_WEBHOOK_SECRET) {
      try {
        const { maybeFireEmailHotPath } = await import("@/lib/ingest/hot-email");
        hot = await maybeFireEmailHotPath(
          supabaseAdmin(),
          { origin: process.env.APP_ORIGIN ?? req.nextUrl.origin, secret: process.env.INGEST_WEBHOOK_SECRET },
          { tenant_id: outcome.tenant_id, thread_ref: outcome.thread_ref, channel: outcome.channel, direction: outcome.direction },
        );
      } catch (e) {
        hot = { fired: false, reason: `hot-path check failed: ${(e as Error).message.slice(0, 120)} — the live queue still has it` };
      }
    }
    return NextResponse.json({ ...outcome, ...(hot ? { hot_path: hot } : {}) }, { status: 201 });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.startsWith("raw storage failed")) return NextResponse.json({ error: msg }, { status: 502 });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
