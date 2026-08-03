import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runEnrichmentPipeline, type PipelineCompany, type PipelineStats } from "@/lib/contacts/enrich-pipeline";
import { EnrichmentNotConfigured } from "@/lib/contacts/enrichment-vendor";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid(),
  /** explicit companies; absent → every company holding a verified domain
   *  (X40.12: domain resolution is a hard prerequisite for discovery) */
  company_ids: z.array(z.string().uuid()).max(25).optional(),
  dry_cargo: z.boolean().default(true),
  poll_attempts: z.number().int().min(1).max(20).default(3),
});

/** A run's company ceiling — the pipeline is a batch gate, and a batch the
 *  sentinel cannot meaningfully see at once is two batches. */
const COMPANY_LIMIT = 25;

/**
 * POST /api/workers/enrich-contacts — X40.12's order of operations, end to
 * end: Lead Finder discovery → merge with web-resolved people → role filter
 * → deterministic gates → DeepSeek pre-submission screen (zero-spend holds)
 * → ONE bulk enrichment call → K3 pre-ingestion adjudication → ingest with
 * tier from provenance only. The whole trail lands in the 0078 tables:
 * per-record verdicts, coverage per company, spend per batch, proposed rules.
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
  const { tenant_id, company_ids, dry_cargo, poll_attempts } = parsed.data;
  const db = supabaseAdmin();

  try {
    let result: (PipelineStats & { batch_id: string | null; state: string }) | null = null;
    return await withHeartbeat("enrich-contacts", async () => {
      let q = db
        .from("companies")
        .select("id, name, domain, sanctions_status")
        .eq("tenant_id", tenant_id)
        .order("created_at", { ascending: true })
        .limit(COMPANY_LIMIT);
      if (company_ids?.length) q = q.in("id", company_ids);
      else q = q.not("domain", "is", null); // no domain, no discovery (X40.12.1)
      const { data: rows, error } = await q;
      if (error) throw new Error(`companies read: ${error.message}`);
      const companies: PipelineCompany[] = (rows ?? []).map((c) => ({
        id: c.id as string,
        name: c.name as string,
        domain: (c.domain as string | null) ?? null,
        // a domain written by the operator-resolve lane is evidenced by the
        // company's own site; anything else must say so on the record
        domain_source: "company_site",
        sanctions_status: (c.sanctions_status as string | null) ?? null,
      }));

      const out = await runEnrichmentPipeline(db, tenant_id, {
        companies,
        dryCargo: dry_cargo,
        pollAttempts: poll_attempts,
      });
      result = out;

      await appendAuditLog(db, "worker:enrich-contacts", {
        tenant_id,
        companies: out.companies,
        deterministic: out.deterministic,
        screen: out.screen,
        vendor: { submitted: out.vendor.submitted, state: out.vendor.state, enriched: out.vendor.enriched },
        k3: out.k3,
        ingested: out.ingested,
        rules_proposed: out.rules_proposed,
        state: out.state,
      });

      return NextResponse.json(out);
    }, () => ({ claimed: 1, processed: result?.state === "adjudicated" ? 1 : 0, errors: result?.errors ?? [] }));
  } catch (e) {
    if (e instanceof EnrichmentNotConfigured) {
      return NextResponse.json({ error: e.message, hint: "set BETTERCONTACT_API_KEY — the vendor lane fails closed without it" }, { status: 500 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
