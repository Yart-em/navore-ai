import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import {
  ASK_THRESHOLD_MSGS, decideLink, indexByDomain, type BacklogRow, type LinkVerdict,
} from "@/lib/discovery/company-link-backfill";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid(),
  /** how many unlinked contacts this pass considers, highest-traffic first */
  limit: z.number().int().min(1).max(2000).default(200),
  /** above this message volume an UNLINKABLE stub becomes a desk question */
  ask_threshold: z.number().int().min(1).max(100_000).default(ASK_THRESHOLD_MSGS),
  /** decide and report, write nothing — the one-shot's dress rehearsal */
  dry_run: z.boolean().default(false),
});

interface Outcome {
  linked: number;
  created: number;
  asked: number;
  skipped: number;
  failed: number;
  considered: number;
  /** the head of the queue with what happened to it — the desk audits the pass */
  detail: { contact: string | null; msgs: number; action: string; reason: string }[];
  notes: string[];
}

/**
 * POST /api/workers/company-link-backfill — X42.33(s).
 *
 * X42.15(d) stopped NEW company stubs; nothing repaired the STOCK. The
 * desk's biggest lane (interbulkshipping.in, 2,294 messages) is a contact
 * with company_id null. This pass walks unlinked contacts ORDERED BY MESSAGE
 * VOLUME, derives the company from the mail domain — an identity, never a
 * name resemblance (X29.5) — links or creates, and raises a DESK QUESTION
 * for high-traffic stubs that cannot link, because silence is exactly what
 * left the biggest lane in the book unlinked.
 *
 * GET is the weekly cron entry (CRON_SECRET); POST is the one-shot.
 */
async function runBackfill(
  db: ReturnType<typeof supabaseAdmin>,
  args: { tenant_id: string; limit: number; ask_threshold: number; dry_run: boolean },
): Promise<Outcome> {
  const out: Outcome = { linked: 0, created: 0, asked: 0, skipped: 0, failed: 0, considered: 0, detail: [], notes: [] };

  const { data: backlog, error: blErr } = await db.rpc("company_link_backlog", {
    p_tenant: args.tenant_id,
    p_limit: args.limit,
  });
  if (blErr) throw new Error(`company_link_backlog: ${blErr.message}`);
  const rows = ((backlog ?? []) as unknown[]).map((r) => {
    const x = r as Record<string, unknown>;
    return {
      contact_id: String(x.contact_id),
      contact_name: (x.contact_name as string | null) ?? null,
      domains: Array.isArray(x.domains) ? (x.domains as string[]).filter(Boolean) : [],
      msgs: Number(x.msgs ?? 0),
      own_msgs: Number(x.own_msgs ?? 0),
    } satisfies BacklogRow;
  });
  out.considered = rows.length;
  if (rows.length === args.limit) {
    // never a silent cap — the desk is told the tail exists (X42.34's rule)
    out.notes.push(`the pass filled its ${args.limit}-contact window; more unlinked contacts remain below this traffic level — re-run or raise the limit`);
  }
  if (!rows.length) {
    out.notes.push("no unlinked contacts with an email address — the book's company links are complete for this tenant");
    return out;
  }

  // PAGED, not one big unpaged read. PostgREST caps a single response at its own
  // ceiling (1,000 rows here) no matter what limit is asked for, so the index
  // was built from 1,000 of the 2,412 domain-carrying companies and every
  // company in the missing 1,412 looked NEW. A live dry run proved it: 4 of
  // the top 5 domains were already on file and all 5 were reported "create".
  // Running that for real would have minted duplicate companies — which
  // decideLink then refuses to link through, manufacturing the very deadlock
  // the desk question exists to resolve. Same defect class as the 2,000-row
  // country map (X43 bounty 4).
  const COMPANY_PAGE = 1000;
  const companies: { id: string; name: string; domain: string | null }[] = [];
  for (let from = 0; ; from += COMPANY_PAGE) {
    const { data, error: cErr } = await db
      .from("companies")
      .select("id, name, domain")
      .eq("tenant_id", args.tenant_id)
      .not("domain", "is", null)
      .order("id", { ascending: true })
      .range(from, from + COMPANY_PAGE - 1);
    if (cErr) throw new Error(`companies read: ${cErr.message}`);
    const page = (data ?? []) as { id: string; name: string; domain: string | null }[];
    companies.push(...page);
    if (page.length < COMPANY_PAGE) break;
    if (from > 200_000) throw new Error("companies read did not terminate — refusing a partial domain index rather than minting duplicates");
  }
  out.notes.push(`domain index built from ${companies.length} company row(s) — paged, so the index is the whole book`);
  const byDomain = indexByDomain(companies);

  for (const row of rows) {
    let verdict: LinkVerdict;
    try {
      verdict = decideLink(row, byDomain, { askThreshold: args.ask_threshold });
    } catch (e) {
      out.failed++;
      out.detail.push({ contact: row.contact_name, msgs: row.msgs, action: "failed", reason: (e as Error).message.slice(0, 200) });
      continue;
    }

    if (args.dry_run) {
      out[verdict.action === "link" ? "linked" : verdict.action === "create" ? "created" : verdict.action === "ask" ? "asked" : "skipped"]++;
      if (out.detail.length < 40) out.detail.push({ contact: row.contact_name, msgs: row.msgs, action: `${verdict.action} (dry)`, reason: verdict.reason });
      continue;
    }

    try {
      if (verdict.action === "skip") {
        out.skipped++;
      } else if (verdict.action === "ask") {
        // An existing question BUMPS rather than duplicating — and the bump
        // has to be a real increment. An upsert cannot read the current
        // raised_count, so it would silently pin every question at 1 and the
        // "asked N weeks running" signal (the thing that tells a desk this
        // one is not going away) would never appear.
        const { error } = await db.rpc("raise_desk_question", {
          p_tenant: args.tenant_id,
          p_kind: "company_link",
          p_subject: verdict.domain ?? `contact:${row.contact_id}`,
          p_question: verdict.question,
          p_evidence: { contact_id: row.contact_id, contact_name: row.contact_name, msgs: row.msgs, own_msgs: row.own_msgs ?? null, domains: row.domains, reason: verdict.reason },
        });
        if (error) throw new Error(error.message);
        out.asked++;
      } else {
        let companyId: string;
        // ONE outcome per contact. The counters are what a desk reads to
        // decide whether the pass worked, so a row that both "linked" and
        // "skipped" is a lie about the size of the repair.
        let outcome: "linked" | "created" = verdict.action === "link" ? "linked" : "created";
        if (verdict.action === "link") {
          companyId = verdict.company_id;
        } else {
          // RE-CHECK at the door. companies has no unique constraint on
          // domain — 16 domains in the live book already hold two rows each,
          // and this pass must not add a 17th. A duplicate it creates is one
          // it will later refuse to link through (decideLink asks on an
          // ambiguous domain), so a create race would manufacture exactly the
          // deadlock the ask exists to resolve. The index built at the start
          // of the pass can be minutes stale; this read cannot be.
          const { data: fresh, error: fErr } = await db
            .from("companies").select("id, name")
            .eq("tenant_id", args.tenant_id).ilike("domain", verdict.domain).limit(2);
          if (fErr) throw new Error(`company re-check: ${fErr.message}`);
          const existing = (fresh ?? []) as { id: string; name: string }[];
          if (existing.length === 1) {
            companyId = existing[0].id;
            byDomain.set(verdict.domain, [{ id: companyId, name: existing[0].name }]);
            outcome = "linked"; // it existed after all — a link, not a create
          } else if (existing.length > 1) {
            // it became ambiguous while we worked — ask, never pick
            byDomain.set(verdict.domain, existing.map((e) => ({ id: e.id, name: e.name })));
            out.skipped++;
            if (out.detail.length < 40) {
              out.detail.push({
                contact: row.contact_name, msgs: row.msgs, action: "skip",
                reason: `${verdict.domain} gained a second company row during this pass — left for the next run to raise as a desk question, never picked between`,
              });
            }
            continue;
          } else {
            const { data: made, error } = await db
              .from("companies")
              .insert({
                tenant_id: args.tenant_id,
                name: verdict.name,
                domain: verdict.domain,
                sanctions_status: "unknown",
                classification: { domain_source: "x42_33s_backfill" },
              })
              .select("id")
              .single();
            if (error) throw new Error(`company insert: ${error.message}`);
            companyId = made.id as string;
            // the new row joins the index so the NEXT contact on the same
            // domain links to it instead of creating a second one
            byDomain.set(verdict.domain, [{ id: companyId, name: verdict.name }]);
          }
        }
        // link ONLY while still unlinked — a concurrent pass or a human edit
        // wins, and this pass never overwrites an existing link
        const { data: linked, error: lErr } = await db
          .from("contacts")
          .update({ company_id: companyId })
          .eq("id", row.contact_id)
          .eq("tenant_id", args.tenant_id)
          .is("company_id", null)
          .select("id");
        if (lErr) throw new Error(`contact link: ${lErr.message}`);
        if ((linked ?? []).length === 0) {
          out.skipped++;
          if (out.detail.length < 40) out.detail.push({ contact: row.contact_name, msgs: row.msgs, action: "skip", reason: "already linked by another pass or a human — never overwritten" });
          continue;
        }
        out[outcome]++;
      }
      if (out.detail.length < 40) out.detail.push({ contact: row.contact_name, msgs: row.msgs, action: verdict.action, reason: verdict.reason });
    } catch (e) {
      out.failed++;
      out.detail.push({ contact: row.contact_name, msgs: row.msgs, action: "failed", reason: (e as Error).message.slice(0, 200) });
    }
  }
  return out;
}

async function handle(db: ReturnType<typeof supabaseAdmin>, args: { tenant_id: string; limit: number; ask_threshold: number; dry_run: boolean }) {
  const stats = await withHeartbeat("company-link-backfill", () => runBackfill(db, args), (s) => ({
    claimed: s.considered,
    processed: s.linked + s.created + s.asked + s.skipped,
    failed: s.failed,
    errors: s.detail.filter((d) => d.action === "failed").map((d) => d.reason).slice(0, 5),
  }));
  await appendAuditLog(db, "worker:company-link-backfill", {
    tenant_id: args.tenant_id,
    dry_run: args.dry_run,
    considered: stats.considered, linked: stats.linked, created: stats.created,
    asked: stats.asked, skipped: stats.skipped, failed: stats.failed,
  });
  return stats;
}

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
  try {
    return NextResponse.json({ status: "ok", ...(await handle(supabaseAdmin(), parsed.data)) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** The WEEKLY pass (X42.33s: one-shot + weekly). Every tenant, bounded. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const db = supabaseAdmin();
    const { data: tenants, error } = await db.from("tenants").select("id").limit(100);
    if (error) throw new Error(`tenants read: ${error.message}`);
    const per: Record<string, unknown> = {};
    for (const t of tenants ?? []) {
      per[t.id as string] = await handle(db, { tenant_id: t.id as string, limit: 200, ask_threshold: ASK_THRESHOLD_MSGS, dry_run: false });
    }
    return NextResponse.json({ status: "ok", tenants: Object.keys(per).length, per_tenant: per });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
