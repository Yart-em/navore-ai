import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runResolutionLoop, PerplexityNotConfigured } from "@/lib/discovery/operator-resolve";
import { normalizeCompanyName } from "@/lib/companies/identity";
import { phoneType } from "@/lib/contacts/channels";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * /api/workers/operator-resolve — X24.3's loop applied to the contact graph.
 * POST {tenant_id, imo?, vessel_name?} with the ingest secret. Perplexity
 * search → DeepSeek verify-first → contacts land as companies/contacts with
 * source 'operator_resolve', UNCONFIRMED and sanctions-UNKNOWN — data, never
 * permission (the F5 gate is unchanged). no_domain_found is a normal
 * outcome (X24.4), returned as such.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: { tenant_id?: unknown; imo?: unknown; vessel_name?: unknown; registry_hint?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON body required: {tenant_id, imo? | vessel_name?}" }, { status: 400 });
  }
  const tenantId = typeof body.tenant_id === "string" ? body.tenant_id : null;
  const imo = Number.isInteger(Number(body.imo)) && Number(body.imo) > 0 ? Number(body.imo) : null;
  const vesselName = typeof body.vessel_name === "string" && body.vessel_name.trim() ? body.vessel_name.trim() : null;
  const hint = typeof body.registry_hint === "string" ? body.registry_hint : null;
  if (!tenantId || (imo == null && !vesselName)) {
    return NextResponse.json({ error: "tenant_id plus imo or vessel_name required" }, { status: 400 });
  }

  try {
    const outcome = await withHeartbeat("operator-resolve", () =>
      runResolutionLoop({ imo, vesselName, registryHint: hint }), (o) => ({ claimed: 1, processed: o.status === "resolved" ? 1 : 0, errors: o.errors }));

    const db = supabaseAdmin();
    let companyId: string | null = null;
    const contactsWritten: string[] = [];
    let dupSkips = 0;
    if (outcome.status === "resolved" && outcome.company) {
      // company get-or-create by name (+ country when the loop found one —
      // X16.2a's lesson: same-name shipping companies are the industry norm)
      const { data: co } = await db.from("companies").select("id, name, company_imo, country").eq("tenant_id", tenantId).limit(500);
      const wanted = outcome.company.name.trim().toLowerCase();
      // X39.1 rung 1 first: a company_imo the verify loop confirmed is HARD
      // evidence — it outranks the name string, and a name that differs under
      // the same company_imo is an ALIAS (Carkiroglu/Cakiroglu), recorded in
      // company_aliases with its source, never a fuzzy join and never a
      // duplicate entity.
      const imoHit = outcome.company.company_imo != null
        ? (co ?? []).find((x) => x.company_imo != null && x.company_imo === outcome.company!.company_imo)
        : undefined;
      const nameHit = (co ?? []).find((x) => (x.name as string).trim().toLowerCase() === wanted);
      const hit = imoHit ?? nameHit;
      if (hit) {
        companyId = hit.id as string;
        // X39.1: stamp the identity fields the resolution loop verified —
        // fill-in only, an existing value is never overwritten by a later run
        const fill: Record<string, unknown> = {};
        if (hit.company_imo == null && outcome.company.company_imo != null) fill.company_imo = outcome.company.company_imo;
        if (hit.country == null && outcome.company.country != null) fill.country = outcome.company.country;
        if (Object.keys(fill).length > 0) {
          await db.from("companies").update(fill).eq("id", companyId);
        }
        // the alias: same hard identity, different spelling — quotable,
        // sourced, and the ONLY way a spelling variant attaches (X39.1: the
        // model adjudicates language among candidates that already share
        // hard evidence, never the reverse)
        if (imoHit && !nameHit) {
          await db.from("company_aliases").insert({
            tenant_id: tenantId,
            company_id: companyId,
            // normalized at write time (X39.6) — the alias is a LOOKUP KEY:
            // the read side normalizes the incoming string the same way, so
            // the join never meets a raw string
            alias: normalizeCompanyName(outcome.company.name),
            confidence: 0.9,
            source: `operator_resolve: same company_imo, different spelling ("${outcome.company.name}")`,
          }).then(({ error: aErr }) => {
            // 23505 = we already hold this exact spelling — the desired state
            if (aErr && aErr.code !== "23505") console.error(`[operator-resolve] alias write failed: ${aErr.message}`);
          });
        }
      } else {
        const { data: created, error: coErr } = await db.from("companies")
          .insert({
            tenant_id: tenantId,
            name: outcome.company.name,
            sanctions_status: "unknown",
            // X39.1: the resolution loop verified these — the company is born
            // with its identity, not backfilled someday
            company_imo: outcome.company.company_imo ?? null,
            country: outcome.company.country ?? null,
          })
          .select("id").single();
        if (coErr) throw new Error(`company insert: ${coErr.message}`);
        companyId = created.id as string;
      }

      // dedupe contacts by channel within the tenant — a re-resolve merges,
      // never duplicates (X16.2a: name similarity is not evidence; channels are)
      const { data: existingContacts } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", tenantId).limit(1000);
      const existingEmails = new Set<string>();
      const existingPhones = new Set<string>();
      for (const e of existingContacts ?? []) {
        const ch = (e.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
        for (const x of ch.email ?? []) existingEmails.add((typeof x === "string" ? x : x.v).trim().toLowerCase());
        for (const x of ch.wa ?? []) existingPhones.add((typeof x === "string" ? x : x.v).replace(/[^\d+]/g, ""));
      }
      for (const c of outcome.contacts.slice(0, 5)) {
        const dup = c.emails.some((v) => existingEmails.has(v.trim().toLowerCase())) || c.phones.some((v) => existingPhones.has(v.replace(/[^\d+]/g, "")));
        if (dup) { dupSkips++; continue; } // already on the graph — merged, not duplicated
        const { error: cErr } = await db.from("contacts").insert({
          tenant_id: tenantId,
          company_id: companyId,
          name: c.name,
          title: c.title, // X24.2 — who is written to first
          channel_ids: {
            email: c.emails.map((v) => ({ v, status: "unknown", source: c.source_url })),
            wa: c.phones.map((v) => ({ v, type: phoneType(v), source: c.source_url })),
            tg: [],
          },
          sanctions_status: "unknown",
          source: "operator_resolve",
          // X29.6: registry/web-resolved tier — the desk's own contacts
          // (user_supplied) outrank and supersede this tier
          confirmation_tier: "registry_confirmed",
          confirmed_by_user: false, // F5: no outreach until a human confirms
        });
        if (cErr) return NextResponse.json({ error: `contact insert: ${cErr.message}` }, { status: 500 });
        contactsWritten.push(c.name ?? c.emails[0] ?? c.phones[0]);
        // the run's own writes join the dedupe sets (N5)
        for (const v of c.emails) existingEmails.add(v.trim().toLowerCase());
        for (const v of c.phones) existingPhones.add(v.replace(/[^\d+]/g, ""));
      }
    }

    return NextResponse.json({
      status: outcome.status,
      company: outcome.company,
      contacts_written: contactsWritten,
      contacts_skipped_duplicates: dupSkips,
      contacts_capped: Math.max(0, outcome.contacts.length - contactsWritten.length - dupSkips),
      rounds: outcome.rounds,
      rejections: outcome.rejections,
      errors: outcome.errors,
      cost_note: outcome.cost_note,
      note: "contacts land UNCONFIRMED and sanctions-UNKNOWN — data, not permission (F5 unchanged). no_domain_found is a normal outcome (X24.4).",
    });
  } catch (e) {
    if (e instanceof PerplexityNotConfigured) {
      return NextResponse.json({ error: (e as Error).message, hint: "set PERPLEXITY_API_KEY — $5/1,000 search requests, no token charge" }, { status: 500 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
