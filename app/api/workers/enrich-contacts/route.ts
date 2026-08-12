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
  /** explicit companies; absent → domain-holding companies, least-recently
   *  enriched FIRST (bounty #7: created_at-oldest re-bought the same 25
   *  forever and starved the tail — and `created_at` never existed on
   *  companies, which killed EVERY call at the query (copilot, 2026-08-06:
   *  the lane was dead since landing). The column is enriched_at, stamped
   *  on coverage below) */
  company_ids: z.array(z.string().uuid()).max(25).optional(),
  dry_cargo: z.boolean().default(true),
  poll_attempts: z.number().int().min(1).max(20).default(3),
  /** resume a vendor-pending batch by its vendor id (the pending row's
   *  spend.vendor_batch_id) — no new spend */
  resume_batch_id: z.string().min(1).optional(),
  /** X46.6(c): resume a k3_pending people batch by its adjudication_batches
   *  row id — adjudication re-runs over the persisted people; no
   *  re-discovery, no vendor re-spend */
  resume_people_batch_id: z.string().uuid().optional(),
});

/** A run's company ceiling — the pipeline is a batch gate, and a batch the
 *  sentinel cannot meaningfully see at once is two batches. */
const COMPANY_LIMIT = 25;
/** The rotation's read universe. A tenant past it rotates within the oldest
 *  2000 — the route says so, it never silently narrows the pool (verify NEW-4). */
const COMPANY_UNIVERSE = 2000;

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
  const { tenant_id, company_ids, dry_cargo, poll_attempts, resume_batch_id, resume_people_batch_id } = parsed.data;
  const db = supabaseAdmin();

  try {
    let result: (PipelineStats & { batch_id: string | null; state: string }) | null = null;
    return await withHeartbeat("enrich-contacts", async () => {
      // the rotation: companies a recent batch already covered wait their
      // turn — the tail is reached, and re-runs don't re-buy the oldest 25.
      // A people-batch resume carries its own companies (the persisted
      // payload) — the rotation and the company read are skipped entirely.
      const coveredRecently = new Set<string>();
      if (!company_ids?.length && !resume_batch_id && !resume_people_batch_id) {
        const { data: recentBatches } = await db
          .from("adjudication_batches")
          .select("coverage")
          .eq("tenant_id", tenant_id)
          .order("created_at", { ascending: false })
          .limit(20);
        for (const b of recentBatches ?? []) {
          for (const c of (b.coverage as { company_id?: string }[] | null) ?? []) {
            if (c.company_id) coveredRecently.add(c.company_id);
          }
        }
      }
      let q = db
        .from("companies")
        // bounty #7's phantom column killed EVERY call since landing (copilot,
        // 2026-08-06): companies has no created_at — the rotation rides
        // enriched_at (never-enriched first), stamped on coverage below.
        .select("id, name, domain, country, sanctions_status, enriched_at")
        .eq("tenant_id", tenant_id)
        .order("enriched_at", { ascending: true, nullsFirst: true })
        .order("id", { ascending: true })
        .limit(COMPANY_UNIVERSE);
      if (company_ids?.length) q = q.in("id", company_ids);
      else q = q.not("domain", "is", null); // no domain, no discovery (X40.12.1)
      const { data: rows, error } = resume_people_batch_id ? { data: [] as never[], error: null } : await q;
      if (error) throw new Error(`companies read: ${error.message}`);
      const universeNote = (rows ?? []).length >= COMPANY_UNIVERSE
        ? `company universe past ${COMPANY_UNIVERSE} — the rotation sees the oldest slice, stated not silent`
        : null;
      const ordered = (rows ?? []).sort((a, b) => {
        const ac = coveredRecently.has(a.id as string) ? 1 : 0;
        const bc = coveredRecently.has(b.id as string) ? 1 : 0;
        return ac - bc || String(a.enriched_at ?? "").localeCompare(String(b.enriched_at ?? "")) || String(a.id).localeCompare(String(b.id));
      });
      const skippedCovered = ordered.filter((r) => coveredRecently.has(r.id as string)).length;
      const companies: PipelineCompany[] = ordered.slice(0, COMPANY_LIMIT).map((c) => ({
        id: c.id as string,
        name: c.name as string,
        domain: (c.domain as string | null) ?? null,
        country: (c.country as string | null) ?? null, // the phone parse region (X40.12aa)
        // a domain written by the operator-resolve lane is evidenced by the
        // company's own site; anything else must say so on the record
        domain_source: "company_site",
        sanctions_status: (c.sanctions_status as string | null) ?? null,
      }));

      const out = await runEnrichmentPipeline(db, tenant_id, {
        companies,
        dryCargo: dry_cargo,
        pollAttempts: poll_attempts,
        resumeVendorBatchId: resume_batch_id,
        resumePeopleBatchId: resume_people_batch_id,
      });
      result = out;
      if (universeNote) out.errors.push(universeNote);
      if (skippedCovered > 0) out.errors.push(`rotation: ${skippedCovered} recently-covered compan(ies) deferred to the tail`);

      // stamp the coverage the rotation reads: covered companies move to the
      // back of the next run's queue (a batch that died before covering
      // stamps nothing and the same companies are retried first — the tail
      // is still reached)
      if (companies.length > 0 && (out.state === "adjudicated" || out.vendor.submitted > 0)) {
        const { error: stampErr } = await db
          .from("companies")
          .update({ enriched_at: new Date().toISOString() })
          .in("id", companies.map((c) => c.id));
        if (stampErr) out.errors.push(`enriched_at stamp: ${stampErr.message} — the next run re-reads the same head`);
      }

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
