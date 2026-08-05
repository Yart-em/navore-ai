import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { openRateRollup, learnDeskIps, type ReceiptForRollup } from "@/lib/outreach/open-rates";

export const runtime = "nodejs";

/**
 * GET /api/outreach/open-rates — X25.8: the open-rate rollup per campaign:
 * sent → delivered → any_open → real_open (two-IP floor AND desk-excluded)
 * → replied, with machine_open and desk_only_opens reported separately. A
 * desk self-open alone never counts as engagement. The desk-IP set is
 * learned from CC-copy opens (POST refreshes it).
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const db = auth.db;
  const campaign = req.nextUrl.searchParams.get("campaign");

  try {
    let sq = db
      .from("outreach_log")
      .select("id, sent_at, meta")
      .eq("tenant_id", auth.tenantId)
      .not("sent_at", "is", null)
      .limit(1000);
    if (campaign) sq = sq.eq("meta->>campaign", campaign);
    const { data: sends, error: sErr } = await sq;
    if (sErr) return NextResponse.json({ error: sErr.message }, { status: 500 });

    const sendRows = (sends ?? []).map((s) => ({
      id: s.id as string,
      campaign: ((s.meta as { campaign?: string } | null)?.campaign ?? "untagged") as string,
      sent_at: s.sent_at as string,
    }));
    const ids = sendRows.map((s) => s.id);
    const { data: receipts, error: rErr } = ids.length
      ? await db.from("message_receipts").select("outreach_id, kind, occurred_at, ip, user_agent").eq("tenant_id", auth.tenantId).in("outreach_id", ids).limit(5000)
      : { data: [], error: null };
    if (rErr) return NextResponse.json({ error: rErr.message }, { status: 500 });

    const { data: deskRows, error: dErr } = await db.from("desk_ips").select("ip").eq("tenant_id", auth.tenantId);
    if (dErr) return NextResponse.json({ error: dErr.message }, { status: 500 });
    const deskIps = new Set((deskRows ?? []).map((d) => d.ip as string));

    // the replied stage: an outreach counts replied when a contact of its
    // counterparty has a business verdict dated after the send (X37's chip
    // evidence carries the deciding message's date)
    const sendById = new Map(sendRows.map((s) => [s.id, s]));
    const counterpartyIds = [...new Set((sends ?? []).map((s) => (s as { counterparty_id?: string }).counterparty_id).filter((x): x is string => !!x))];
    const replies = new Set<string>();
    if (counterpartyIds.length) {
      const { data: replyRows } = await db
        .from("contacts")
        .select("company_id, confirmation_evidence")
        .eq("tenant_id", auth.tenantId)
        .in("company_id", counterpartyIds)
        .not("confirmation_evidence", "is", null)
        .limit(1000);
      const repliedCompanies = new Map<string, number>(); // company → earliest reply ms
      for (const c of replyRows ?? []) {
        const ev = c.confirmation_evidence as { at?: string; verdict?: string } | null;
        if (!ev?.at) continue;
        const t = Date.parse(ev.at);
        if (!Number.isFinite(t)) continue;
        const cur = repliedCompanies.get(c.company_id as string);
        if (cur == null || t < cur) repliedCompanies.set(c.company_id as string, t);
      }
      for (const s of sends ?? []) {
        const coId = (s as { counterparty_id?: string }).counterparty_id;
        const replyAt = coId ? repliedCompanies.get(coId) : undefined;
        if (replyAt != null && replyAt >= Date.parse(s.sent_at as string)) replies.add(s.id as string);
      }
      void sendById;
    }

    return NextResponse.json({
      rollup: openRateRollup(sendRows, (receipts ?? []) as ReceiptForRollup[], deskIps, replies),
      desk_ips: deskIps.size,
      note: "X25.8: any_open is the vanity metric; real_open_two_ip is the conservative floor, real_open_desk_excluded the sharper read; a desk self-open alone never counts as engagement.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** POST refreshes the learned desk-IP set (service-side — the learner reads
 *  the receipt ledger and outreach_log). */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  try {
    const { supabaseAdmin } = await import("@/lib/supabase-admin");
    const out = await learnDeskIps(supabaseAdmin(), auth.tenantId);
    return NextResponse.json(out);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
