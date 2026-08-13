import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveStampDeskId } from "@/lib/desk/attribute";
import { appendAuditLog } from "@/lib/audit";
import { evaluateGuardrails } from "@/lib/outreach/guardrails";
import { groupFamilyOf } from "@/lib/companies/groups";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  tenant_id: z.string().uuid(),
  counterparty_id: z.string().uuid(),
  contact_id: z.string().uuid().optional(),
  imo: z.number().optional(),
  cargo_order_id: z.string().uuid().optional(),
  desk_id: z.string().uuid().optional(), // 0032: tenant-validated before stamping
  draft: z.record(z.string(), z.unknown()).optional(), // the proposed message (subject/body/…)
});

/**
 * POST /api/outreach/propose — evaluate the F5 guardrails and, if they pass,
 * file the proposal as a DRAFT (outreach_log status='proposed'). Nothing
 * leaves the building from this route: draft-first forever, the approval gate
 * is a separate human action (/api/outreach/approve).
 * A blocked proposal is also logged — the ledger must show what we refused
 * and why, not just what we sent.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }
  const { tenant_id, counterparty_id, contact_id, imo, cargo_order_id, draft } = parsed.data;
  const db = supabaseAdmin();

  try {
    const [company, contact, vessel, outreach, negotiations, vesselLink, ownership] = await Promise.all([
      db.from("companies").select("sanctions_status").eq("id", counterparty_id).maybeSingle(),
      contact_id ? db.from("contacts").select("sanctions_status, confirmed_by_user").eq("id", contact_id).maybeSingle() : Promise.resolve({ data: null }),
      imo != null ? db.from("vessels").select("sanctions_status").eq("imo", imo).maybeSingle() : Promise.resolve({ data: null }),
      db.from("outreach_log")
        .select("status, sent_at, imo, cargo_order_id")
        .eq("tenant_id", tenant_id)
        .eq("counterparty_id", counterparty_id)
        .order("sent_at", { ascending: false, nullsFirst: false })
        .limit(50),
      db.from("negotiations")
        .select("id, imo, cargo_order_id, state")
        .eq("tenant_id", tenant_id)
        .limit(200),
      // X39.4: the graph's link for THIS vessel⇄company pair — the FRESHEST
      // claim wins (bounty: sign DESC let any stale positive mask a fresh
      // denial). A denial supersedes every TIER; only a NEWER first-person
      // claim supersedes the denial (X39.9.5's churn rule). Compose reads
      // links, it never derives them.
      imo != null
        ? db.from("vessel_contacts")
            .select("relation, access_kind, source_tier, as_of, sign, disputed")
            .eq("tenant_id", tenant_id)
            .eq("imo", imo)
            .eq("company_id", counterparty_id)
            .order("as_of", { ascending: false, nullsFirst: false })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      // the one live re-check a stale link may lean on (X39.4)
      imo != null
        ? db.from("vessel_ownership").select("fetched_at").eq("imo", imo).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    // X48 — the group the counterparty belongs to (parent_group): the ledger
    // dedups one approach per GROUP per order, so the guardrail needs the
    // OTHER members' outreach on this stem. Solo companies skip the read.
    const family = await groupFamilyOf(db, tenant_id, counterparty_id);
    const sisterIds = family.companyIds.filter((id) => id !== counterparty_id);
    const groupRecentOutreach =
      family.headId != null && sisterIds.length > 0 && cargo_order_id != null
        ? await db.from("outreach_log")
            .select("counterparty_id, status, sent_at, cargo_order_id")
            .eq("tenant_id", tenant_id)
            .in("counterparty_id", sisterIds)
            .eq("cargo_order_id", cargo_order_id)
            .limit(50)
            .then((r) => {
              if (r.error) throw new Error(`group outreach read: ${r.error.message}`);
              return r.data ?? [];
            })
        : [];

    const verdict = evaluateGuardrails(
      { counterparty_id, contact_id, imo, cargo_order_id },
      {
        company: company.data,
        contact: contact.data ?? null,
        vessel: vessel.data ?? null,
        vesselLink: imo != null ? (vesselLink.data ?? null) : undefined,
        registryRecheck: ownership.data ?? null,
        recentOutreach: (outreach.data ?? []).map((o) => ({ ...o, created_at: o.sent_at })),
        group: family.headId != null ? { head_id: family.headId, member_ids: family.memberIds } : null,
        groupRecentOutreach,
        activeNegotiations: negotiations.data ?? [],
      },
    );

    const { data: row, error } = await db
      .from("outreach_log")
      .insert({
        tenant_id,
        desk_id: await resolveStampDeskId(db, tenant_id, parsed.data.desk_id),
        counterparty_id,
        // 0069/X25.3: the addressee is part of the proposal — the send worker
        // used to re-pick "the first contact of the company", which is not
        // necessarily who the draft was written for
        contact_id: contact_id ?? null,
        imo: imo ?? null,
        cargo_order_id: cargo_order_id ?? null,
        status: verdict.verdict === "allow" ? "proposed" : "blocked",
        cooldown_until: verdict.cooldown_until,
        // the draft rides on the row — the send worker sends what was proposed,
        // never a template substitution after the fact
        ...(draft ? { meta: { draft } } : {}),
      })
      .select("id")
      .single();
    if (error) throw new Error(`outreach_log insert: ${error.message}`);

    await appendAuditLog(db, "outreach:propose", {
      tenant_id, counterparty_id, contact_id, imo, cargo_order_id,
      verdict: verdict.verdict, reasons: verdict.reasons, flags: verdict.flags, has_draft: !!draft,
    });

    return NextResponse.json({
      outreach_id: row.id,
      verdict: verdict.verdict,
      reasons: verdict.reasons,
      flags: verdict.flags,
      cooldown_until: verdict.cooldown_until,
      status: verdict.verdict === "allow" ? "proposed" : "blocked",
      note: verdict.verdict === "allow" ? "filed as DRAFT — nothing sends without /api/outreach/approve" : "logged as blocked with reasons",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
