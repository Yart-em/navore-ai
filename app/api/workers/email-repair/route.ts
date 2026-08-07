import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/email-repair — X42.28(e): the null cohort's repair. The 228+
 * live-window email rows landed sender=NULL/thread_ref=NULL under the webhook's
 * broken shape. The webhook RAW may itself lack from_attendee, so repair runs
 * from the API OBJECT — GET /emails/{provider_event_id} — never the raw.
 * Stamps sender/thread_ref/folder; mining/graph re-attribute on their next
 * pass. Bounded: one vendor call per null row, batch-limited per invocation
 * (re-invoke until repaired === 0).
 */

const Body = z.object({
  limit: z.number().int().min(1).max(500).optional(),
  tenant_id: z.string().uuid().optional(),
  /** diagnostics: read ONE cohort row's R2 raw and return its key structure
   *  (no writes, no vendor calls) — the production webhook shape, captured.
   *  newest: true samples the newest null-sender row (default oldest). */
  inspect: z.boolean().optional(),
  newest: z.boolean().optional(),
});

interface RepairStats {
  scanned: number;
  repaired: number;
  no_event_id: number;
  vendor_miss: number;
  errors: string[];
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
  const limit = parsed.data.limit ?? 100;

  const apiKey = process.env.UNIPILE_API_KEY;

  try {
    // diagnostics first: the REAL production webhook shape, from one raw
    if (parsed.data.inspect === true) {
      const db = supabaseAdmin();
      const { data: row } = await db.from("messages")
        .select("id, raw_ref, received_at")
        .eq("channel", "email").eq("direction", "inbound").is("sender", null)
        .order("received_at", { ascending: parsed.data.newest !== true }).limit(1).maybeSingle();
      if (!row?.raw_ref) return NextResponse.json({ error: "no null-sender row with a raw_ref" }, { status: 404 });
      const { getRawObject } = await import("@/lib/r2");
      const raw = (await getRawObject(row.raw_ref as string)) as Record<string, unknown>;
      const shape = (v: unknown, depth: number): unknown => {
        if (depth > 2 || v == null || typeof v !== "object") return typeof v === "string" ? v.slice(0, 120) : v;
        if (Array.isArray(v)) return v.slice(0, 2).map((x) => shape(x, depth + 1));
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shape(x, depth + 1)]));
      };
      return NextResponse.json({
        message_id: row.id, received_at: row.received_at,
        top_keys: Object.keys(raw),
        shape: shape(raw, 0),
      });
    }

  if (!apiKey) return NextResponse.json({ error: "UNIPILE_API_KEY not configured" }, { status: 500 });
  const dsn = (process.env.UNIPILE_DSN ?? "api.unipile.com").replace(/^https?:\/\//, "");

    const result = await withHeartbeat("email-repair", async (): Promise<RepairStats> => {
      const db = supabaseAdmin();
      const stats: RepairStats = { scanned: 0, repaired: 0, no_event_id: 0, vendor_miss: 0, errors: [] };

      // the null cohort: inbound email rows with no sender, oldest first
      let q = db.from("messages")
        .select("id, tenant_id, raw_ref, received_at")
        .eq("channel", "email")
        .eq("direction", "inbound")
        .is("sender", null)
        .order("received_at", { ascending: true })
        .limit(limit);
      if (parsed.data.tenant_id) q = q.eq("tenant_id", parsed.data.tenant_id);
      const { data: rows, error } = await q;
      if (error) throw new Error(`cohort read: ${error.message}`);
      stats.scanned = (rows ?? []).length;
      if (!rows?.length) return stats;

      // message → provider event id (the dedup ledger's link)
      const { data: links, error: linkErr } = await db
        .from("ingested_events")
        .select("provider_event_id, message_id")
        .in("message_id", rows.map((r) => r.id as string));
      if (linkErr) throw new Error(`event link read: ${linkErr.message}`);
      const eventByMessage = new Map((links ?? []).map((l) => [l.message_id as string, l.provider_event_id as string]));

      for (const row of rows) {
        const messageId = row.id as string;
        const eventId = eventByMessage.get(messageId);
        if (!eventId) { stats.no_event_id++; continue; }
        try {
          const res = await fetch(`https://${dsn}/api/v1/emails/${encodeURIComponent(eventId)}`, {
            headers: { "x-api-key": apiKey, accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) { stats.vendor_miss++; stats.errors.push(`${messageId}: vendor ${res.status}`); continue; }
          const item = (await res.json()) as Record<string, unknown>;
          const from = item.from_attendee as Record<string, unknown> | undefined;
          const sender = (from?.identifier as string | undefined) ?? (from?.address as string | undefined) ?? null;
          const threadRef = (item.conversation_id as string | undefined) ?? (item.thread_id as string | undefined) ?? null;
          const folders = item.folders as unknown[] | undefined;
          const folder = Array.isArray(folders) && folders.length ? String(folders[0]) : null;
          if (!sender && !threadRef) { stats.vendor_miss++; stats.errors.push(`${messageId}: API object carries neither sender nor thread`); continue; }
          const patch: Record<string, unknown> = {};
          if (sender) patch.sender = sender;
          if (threadRef) patch.thread_ref = threadRef;
          if (folder) patch.folder = folder;
          const { error: upErr } = await db.from("messages").update(patch).eq("id", messageId).is("sender", null);
          if (upErr) stats.errors.push(`${messageId}: ${upErr.message}`);
          else stats.repaired++;
        } catch (e) {
          stats.errors.push(`${messageId}: ${(e as Error).message.slice(0, 120)}`);
        }
      }
      return stats;
    }, (s) => ({ processed: s.repaired, failed: s.errors.length ? 1 : 0, errors: s.errors.slice(0, 10) }));
    return NextResponse.json({ status: "ok", ...result, note: "mining/graph re-attribute on their next pass — re-invoke until repaired === 0" });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
