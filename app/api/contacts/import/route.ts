import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { dedupeContact, normName, parseCsv, rowsToContacts } from "@/lib/contacts/import";

export const runtime = "nodejs";
export const maxDuration = 60;

const Body = z.object({
  tenant_id: z.string().uuid(),
  csv: z.string().min(10),
});

/**
 * POST /api/contacts/import — CRM CSV import (SOW F13). Dedupes into the
 * contact graph (merge on normalized email/phone, companies get-or-created by
 * normalized name). Imported contacts land UNCONFIRMED and sanctions-UNKNOWN:
 * the F5 guardrails block outreach until a human confirms and screening
 * clears. An import is data, not permission.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "tenant_id + csv required" }, { status: 400 });
  const { tenant_id, csv } = parsed.data;
  const db = supabaseAdmin();

  try {
    const rows = parseCsv(csv);
    const contacts = rowsToContacts(rows);
    if (!contacts.length) {
      return NextResponse.json({ error: "no contact rows found (expect name,company,email,phone,role header)" }, { status: 400 });
    }

    const { data: existing } = await db.from("contacts").select("id, name, channel_ids").eq("tenant_id", tenant_id);
    const stats = { rows: contacts.length, inserted: 0, merged: 0, skipped: 0, errors: [] as string[] };
    const decisions: { action: string; name: string; reason: string }[] = [];

    for (const c of contacts) {
      try {
        const d = dedupeContact(c, (existing ?? []) as never);
        // company get-or-create by normalized name
        let companyId: string | null = null;
        if (c.company) {
          const { data: co } = await db.from("companies").select("id, name").eq("tenant_id", tenant_id);
          const hit = (co ?? []).find((x) => normName(x.name as string) === normName(c.company));
          if (hit) {
            companyId = hit.id as string;
          } else {
            const { data: created, error: coErr } = await db
              .from("companies")
              .insert({ tenant_id, name: c.company, sanctions_status: "unknown" })
              .select("id")
              .single();
            if (coErr) throw new Error(coErr.message);
            companyId = created.id as string;
          }
        }

        if (d.action === "merge" && d.existing_id) {
          const { data: cur } = await db.from("contacts").select("channel_ids").eq("id", d.existing_id).single();
          const ch = (cur?.channel_ids ?? {}) as { email?: string[]; wa?: string[]; tg?: string[] };
          const emails = new Set(ch.email ?? []);
          const was = new Set(ch.wa ?? []);
          if (c.email) emails.add(c.email);
          if (c.phone) was.add(c.phone);
          const { error: upErr } = await db
            .from("contacts")
            .update({ channel_ids: { ...ch, email: [...emails], wa: [...was] }, company_id: companyId ?? undefined, name: c.name || undefined })
            .eq("id", d.existing_id);
          if (upErr) throw new Error(upErr.message);
          stats.merged++;
          decisions.push({ action: "merge", name: c.name, reason: d.reason });
        } else {
          const { error: inErr } = await db.from("contacts").insert({
            tenant_id,
            company_id: companyId,
            name: c.name || null,
            channel_ids: { email: c.email ? [c.email] : [], wa: c.phone ? [c.phone] : [], tg: [] },
            sanctions_status: "unknown",
            source: "crm_import",
            confirmed_by_user: false, // F5: no outreach until a human confirms
          });
          if (inErr) throw new Error(inErr.message);
          stats.inserted++;
          decisions.push({ action: "insert", name: c.name, reason: "new contact" });
        }
      } catch (e) {
        stats.errors.push(`${c.name || c.email}: ${(e as Error).message}`);
      }
    }

    await appendAuditLog(db, "contacts:import", { tenant_id, ...stats });
    return NextResponse.json({ status: "ok", ...stats, decisions: decisions.slice(0, 50) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
