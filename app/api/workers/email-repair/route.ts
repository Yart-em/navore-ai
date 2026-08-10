import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { getRawObject } from "@/lib/r2";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/email-repair — X42.28(e), corrected after the live fire
 * (235 scanned / 0 repaired / every vendor call 404): the stored
 * provider_event_id is the webhook EVENT id, not the email object id, and —
 * the real finding — most of the "null cohort" are TRACKING events
 * (mail_opened/link-clicked) that were misrouted into the messages lane.
 *
 * The repair is raw-first (the worker reads R2 server-side):
 *   1. raw is a TRACKING event → re-route it to the receipts handler (the
 *      internal tracking webhook, one code path) and mark the message row
 *      processed with the misroute named — it was never inbound mail;
 *   2. raw is a genuine mail WITH from_attendee → stamp sender/thread/folder
 *      straight from the raw, no vendor call;
 *   3. genuine mail WITHOUT from_attendee → GET /emails/{email_id} — the id
 *      read from the RAW (never the dedup ledger's event id).
 * Bounded: limit per invocation; re-invoke until scanned === 0.
 */

const Body = z.object({
  limit: z.number().int().min(1).max(500).optional(),
  tenant_id: z.string().uuid().optional(),
  inspect: z.boolean().optional(),
  newest: z.boolean().optional(),
});

interface RepairStats {
  scanned: number;
  reclassified_tracking: number;
  repaired_from_raw: number;
  repaired_from_vendor: number;
  vendor_miss: number;
  no_raw: number;
  errors: string[];
}

const TRACKING_RE = /^mail_(opened|link_clicked|clicked|opened_pixel)$/i;

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
  const limit = parsed.data.limit ?? 100;

  try {
    // diagnostics: the REAL production shape, from one raw
    if (parsed.data.inspect === true) {
      const db = supabaseAdmin();
      const { data: row } = await db.from("messages")
        .select("id, raw_ref, received_at")
        .eq("channel", "email").eq("direction", "inbound").is("sender", null)
        .order("received_at", { ascending: parsed.data.newest !== true }).limit(1).maybeSingle();
      if (!row?.raw_ref) return NextResponse.json({ error: "no null-sender row with a raw_ref" }, { status: 404 });
      const raw = (await getRawObject(row.raw_ref as string)) as Record<string, unknown>;
      const shape = (v: unknown, depth: number): unknown => {
        if (depth > 2 || v == null || typeof v !== "object") return typeof v === "string" ? v.slice(0, 120) : v;
        if (Array.isArray(v)) return v.slice(0, 2).map((x) => shape(x, depth + 1));
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shape(x, depth + 1)]));
      };
      return NextResponse.json({ message_id: row.id, received_at: row.received_at, top_keys: Object.keys(raw), shape: shape(raw, 0) });
    }

    const apiKey = process.env.UNIPILE_API_KEY;
    // same doubled-/api/v1 class as the email-sync 953-cycle bug (2026-08-10):
    // UNIPILE_DSN includes /api/v1 — use the canonical base, never a local join
    const { unipileBase } = await import("@/lib/unipile-connect");
    const base = unipileBase();
    const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;

    const result = await withHeartbeat("email-repair", async (): Promise<RepairStats> => {
      const db = supabaseAdmin();
      const stats: RepairStats = { scanned: 0, reclassified_tracking: 0, repaired_from_raw: 0, repaired_from_vendor: 0, vendor_miss: 0, no_raw: 0, errors: [] };

      let q = db.from("messages")
        .select("id, tenant_id, raw_ref, received_at")
        .eq("channel", "email")
        .eq("direction", "inbound")
        .is("sender", null)
        .is("processed_at", null) // already-reclassified rows never re-scan (a reclassified receipt KEEPS sender null)
        .order("received_at", { ascending: true })
        .limit(limit);
      if (parsed.data.tenant_id) q = q.eq("tenant_id", parsed.data.tenant_id);
      const { data: rows, error } = await q;
      if (error) throw new Error(`cohort read: ${error.message}`);
      stats.scanned = (rows ?? []).length;

      for (const row of rows ?? []) {
        const messageId = row.id as string;
        if (!row.raw_ref) { stats.no_raw++; continue; }
        try {
          const raw = (await getRawObject(row.raw_ref as string)) as Record<string, unknown>;
          const evName = String(raw.event ?? raw.type ?? "").toLowerCase();

          // 1. a TRACKING event — never inbound mail; re-route to receipts, close the row
          if (TRACKING_RE.test(evName) || (raw.tracking_id != null && raw.message == null && raw.email == null)) {
            try {
              await fetch(`${origin}/api/webhooks/unipile/tracking`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-ingest-secret": secret },
                body: JSON.stringify(raw),
                signal: AbortSignal.timeout(15_000),
              });
            } catch (e) {
              stats.errors.push(`${messageId}: receipt re-route failed (${(e as Error).message.slice(0, 80)}) — reclassifying anyway`);
            }
            const { error: upErr } = await db.from("messages")
              .update({
                processed_at: new Date().toISOString(),
                triage_labels: { labels: ["tracking_event_misrouted"], confidence: 1, gate: "x42.28e-repair" },
              })
              .eq("id", messageId).is("sender", null);
            if (upErr) stats.errors.push(`${messageId}: ${upErr.message}`);
            else stats.reclassified_tracking++;
            continue;
          }

          // 2. genuine mail — the raw may carry the fields itself
          const mailObj = (raw.message && typeof raw.message === "object" ? raw.message : raw.email && typeof raw.email === "object" ? raw.email : raw) as Record<string, unknown>;
          const from = (mailObj.from_attendee ?? mailObj.from) as Record<string, unknown> | string | undefined;
          const sender = (typeof from === "string" ? from : null) ??
            (from && typeof from === "object" ? ((from.identifier ?? from.address ?? from.email) as string | undefined) : undefined) ?? null;
          const threadRef = (mailObj.conversation_id ?? mailObj.thread_id ?? mailObj.chat_id ?? raw.conversation_id ?? raw.thread_id) as string | undefined;
          const folders = mailObj.folders;
          const folder = Array.isArray(folders) && folders.length ? String(folders[0]) : null;

          if (sender || threadRef) {
            const patch: Record<string, unknown> = {};
            if (sender) patch.sender = sender;
            if (threadRef) patch.thread_ref = threadRef;
            if (folder) patch.folder = folder;
            const { error: upErr } = await db.from("messages").update(patch).eq("id", messageId).is("sender", null);
            if (upErr) stats.errors.push(`${messageId}: ${upErr.message}`);
            else stats.repaired_from_raw++;
            continue;
          }

          // 3. the vendor call — with the email id from the RAW, never the event id
          const emailId = (mailObj.id ?? raw.email_id ?? mailObj.email_id) as string | undefined;
          if (!emailId) { stats.vendor_miss++; stats.errors.push(`${messageId}: no email id in the raw either`); continue; }
          if (!apiKey) { stats.errors.push("UNIPILE_API_KEY not configured — vendor path off"); break; }
          const res = await fetch(`${base}/emails/${encodeURIComponent(emailId)}`, {
            headers: { "x-api-key": apiKey, accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) { stats.vendor_miss++; stats.errors.push(`${messageId}: vendor ${res.status} for email ${emailId.slice(0, 8)}…`); continue; }
          const item = (await res.json()) as Record<string, unknown>;
          const vFrom = item.from_attendee as Record<string, unknown> | undefined;
          const vSender = (vFrom?.identifier as string | undefined) ?? (vFrom?.address as string | undefined) ?? null;
          const vThread = (item.conversation_id as string | undefined) ?? (item.thread_id as string | undefined) ?? null;
          const vFolders = item.folders as unknown[] | undefined;
          const vFolder = Array.isArray(vFolders) && vFolders.length ? String(vFolders[0]) : null;
          if (!vSender && !vThread) { stats.vendor_miss++; stats.errors.push(`${messageId}: API object carries neither sender nor thread`); continue; }
          const patch: Record<string, unknown> = {};
          if (vSender) patch.sender = vSender;
          if (vThread) patch.thread_ref = vThread;
          if (vFolder) patch.folder = vFolder;
          const { error: upErr } = await db.from("messages").update(patch).eq("id", messageId).is("sender", null);
          if (upErr) stats.errors.push(`${messageId}: ${upErr.message}`);
          else stats.repaired_from_vendor++;
        } catch (e) {
          stats.errors.push(`${messageId}: ${(e as Error).message.slice(0, 120)}`);
        }
      }
      return stats;
    }, (s) => ({ processed: s.reclassified_tracking + s.repaired_from_raw + s.repaired_from_vendor, failed: s.errors.length ? 1 : 0, errors: s.errors.slice(0, 10) }));
    return NextResponse.json({ status: "ok", ...result, note: "tracking events re-route to receipts; genuine mail stamps from raw or the vendor by email-id. Re-invoke until scanned === 0" });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
