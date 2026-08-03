import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { dedupeContact, parseCsv, rowsToContacts } from "@/lib/contacts/import";
import { normalizeChannelIds, passesImportGate, phoneType } from "@/lib/contacts/channels";
import { normalizeCompanyName } from "@/lib/companies/identity";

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

    const { data: existingRows } = await db.from("contacts").select("id, name, channel_ids").eq("tenant_id", tenant_id);
    // intra-CSV dedupe: rows inserted DURING this run join the existing set,
    // or two identical CSV rows both insert (round-1 MEDIUM)
    const existing = (existingRows ?? []).map((r) => ({ ...r })) as { id: string; name: string | null; channel_ids: never }[];
    const stats = { rows: contacts.length, inserted: 0, merged: 0, skipped: 0, errors: [] as string[] };
    const decisions: { action: string; name: string; reason: string }[] = [];

    for (const c of contacts) {
      try {
        // X24.6 — the import quality gate (as applied live: 27 kept of 203).
        // A row imports only when it is outreach-relevant AND carries a mobile
        // OR an email that is not marked undeliverable; crew, contact-less and
        // dead-email-with-landline rows drop with the reason named.
        const gate = passesImportGate(c);
        if (!gate.keep) {
          stats.skipped++;
          decisions.push({ action: "skip", name: c.name, reason: gate.reason! });
          continue;
        }

        const d = dedupeContact(c, existing as never);
        // company get-or-create by THE one normalizer (X39.6: joins never
        // meet a raw string — the local normName mangled Turkish diacritics,
        // "Çarkiroğlu" → "arkiro lu", and died with X39)
        let companyId: string | null = null;
        // bounty: an all-legal-form cell ("Shipping Co Ltd", "GmbH") normalizes
        // to "" — and "" === "" would merge every junk company string into the
        // first one ever imported. An empty key is NO company, reason named.
        if (c.company && normalizeCompanyName(c.company) !== "") {
          const { data: co } = await db.from("companies").select("id, name").eq("tenant_id", tenant_id);
          const hit = (co ?? []).find((x) => normalizeCompanyName(x.name as string) !== "" && normalizeCompanyName(x.name as string) === normalizeCompanyName(c.company));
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
          const { data: cur } = await db.from("contacts").select("channel_ids, title").eq("id", d.existing_id).single();
          const ch = normalizeChannelIds(cur?.channel_ids as never);
          // X24.1: PROVENANCE SURVIVES MERGE — existing entries keep their
          // status/verified_at/source; only genuinely new channels join as
          // fresh typed entries. A dead address must never resurrect to
          // "unknown" because a CSV arrived (round-1 HIGH).
          const mergeEntries = (kind: "email" | "wa", incoming: string[], mk: (v: string) => { v: string; [k: string]: unknown }) => {
            const existing = ch[kind] ?? [];
            // normalize both sides of the comparison — a legacy stored entry
            // ("Orhan@Deval.com") must match its normalized incoming or the
            // same channel appends twice (N7)
            const norm = kind === "email" ? (v: string) => v.trim().toLowerCase() : (v: string) => v.replace(/[^\d+]/g, "");
            const have = new Set(existing.map((e) => norm(e.v)));
            return [...existing, ...incoming.filter((v) => v && !have.has(norm(v))).map(mk)];
          };
          const { error: upErr } = await db
            .from("contacts")
            .update({
              channel_ids: {
                ...ch,
                email: mergeEntries("email", [c.email], (v) => ({ v, status: c.email_status ?? "unknown", source: "crm_import" })),
                wa: mergeEntries("wa", [c.phone], (v) => ({ v, type: phoneType(v), source: "crm_import" })),
              },
              company_id: companyId ?? undefined,
              name: c.name || undefined,
              // X24.2: title fills only when ABSENT — an ops-curated title is
              // never overwritten by a CSV row
              ...(c.role && !cur?.title ? { title: c.role } : {}),
            })
            .eq("id", d.existing_id);
          if (upErr) throw new Error(upErr.message);
          stats.merged++;
          decisions.push({ action: "merge", name: c.name, reason: d.reason });
        } else {
          const { data: inserted, error: inErr } = await db.from("contacts").insert({
            tenant_id,
            company_id: companyId,
            name: c.name || null,
            // X24.1/X24.2: typed channel shape + the person's title (0067)
            title: c.role || null,
            channel_ids: {
              email: c.email ? [{ v: c.email, status: c.email_status ?? "unknown", source: "crm_import" }] : [],
              wa: c.phone ? [{ v: c.phone, type: phoneType(c.phone), source: "crm_import" }] : [],
              tg: [],
            },
            sanctions_status: "unknown",
            source: "crm_import",
            // X29.6: the desk's own contacts outrank the registry — written
            // with the tier that supersedes registry-derived operators
            confirmation_tier: "user_supplied",
            confirmed_by_user: false, // F5: no outreach until a human confirms
          }).select("id, channel_ids").single();
          if (inErr) throw new Error(inErr.message);
          stats.inserted++;
          decisions.push({ action: "insert", name: c.name, reason: "new contact" });
          // intra-CSV dedupe: this row joins the set for the rows that follow
          // — with its REAL id, so a later identical row merges into it
          // properly instead of 400-ing against a placeholder (N2)
          existing.push({
            id: inserted.id as string, name: c.name || null,
            channel_ids: inserted.channel_ids as never,
          });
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
