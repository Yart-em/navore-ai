import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { setGroup, mergeEntities, reAttribute, fixDomainRoots } from "@/lib/companies/groups";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/group-admin — X48's GROUP half: the explicit, dry-run-first
 * ops instrument for the counterparty group plane. One-off, secret-gated, NO
 * cron (the email-repair / contact-dedup precedent: fired by ops, never
 * scheduled — so it is in NEITHER vercel.json NOR the anomalies WORKERS
 * registry, which ops-incidents.test.ts binds to the cron list exactly).
 *
 * Body: { action, tenant_id, dry_run? (DEFAULT TRUE — an apply is an explicit
 * dry_run:false), … } with action one of:
 *   - set_group { head_company_id, member_company_ids[] } — designate the
 *     group head, point members' parent_group at it (no nested groups;
 *     idempotent);
 *   - merge_entities { survivor_company_id, loser_company_ids[], dead_domains? }
 *     — the X46.5 instrument driven entity-grade: survivor owns the LIVE mail
 *     domain, web/legacy domains fold to company_aliases, dead-domain emails
 *     get the status:"legacy" marker;
 *   - re_attribute { company_id, name, evidence } — rename from
 *     signature/registry evidence, old name folds to aliases with provenance;
 *   - fix_domain_roots { } — sweep URL-shaped domain_root values, recompute
 *     the registrable root; a named no-op when the (uncommitted 0079) column
 *     is absent.
 *
 * Every applied action writes its audit trail (company_merges via the merge
 * instrument; audit_log for the rest). A REFUSED action names the rule it
 * broke and writes nothing.
 */

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set_group"),
    tenant_id: z.string().uuid(),
    head_company_id: z.string().uuid(),
    member_company_ids: z.array(z.string().uuid()).min(1),
    dry_run: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("merge_entities"),
    tenant_id: z.string().uuid(),
    survivor_company_id: z.string().uuid(),
    loser_company_ids: z.array(z.string().uuid()).min(1),
    dead_domains: z.array(z.string()).optional(),
    dry_run: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("re_attribute"),
    tenant_id: z.string().uuid(),
    company_id: z.string().uuid(),
    name: z.string().min(1),
    evidence: z.string().min(1),
    dry_run: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("fix_domain_roots"),
    tenant_id: z.string().uuid(),
    dry_run: z.boolean().optional(),
  }),
]);

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });

  const body = parsed.data;
  try {
    const result = await withHeartbeat("group-admin", async () => {
      const db = supabaseAdmin();
      const dryRun = body.dry_run ?? true; // DRY RUN BY DEFAULT — an apply is an explicit choice
      switch (body.action) {
        case "set_group":
          return setGroup(db, body.tenant_id, { headCompanyId: body.head_company_id, memberCompanyIds: body.member_company_ids }, { dryRun });
        case "merge_entities":
          return mergeEntities(db, body.tenant_id, { survivorCompanyId: body.survivor_company_id, loserCompanyIds: body.loser_company_ids, deadDomains: body.dead_domains }, { dryRun });
        case "re_attribute":
          return reAttribute(db, body.tenant_id, { companyId: body.company_id, name: body.name, evidence: body.evidence }, { dryRun });
        case "fix_domain_roots":
          return fixDomainRoots(db, body.tenant_id, { dryRun });
      }
    }, (r) => ({
      processed:
        "set" in r ? r.set
          : "applied" in r ? (r.applied ? 1 : 0)
            : "fixed" in r ? r.fixed
              : r.merge != null ? r.merge.loserIds.length : 0,
      failed: r.errors.length ? 1 : 0,
      errors: r.errors.slice(0, 10),
    }));
    return NextResponse.json({
      status: result.refused ? "refused" : "ok",
      ...result,
      note: result.dry_run
        ? "DRY RUN — nothing written. Re-fire with dry_run:false to apply."
        : result.refused ?? "applied — the audit trail carries the decision",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
