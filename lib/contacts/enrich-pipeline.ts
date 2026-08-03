/**
 * X40.12 — the enrichment pipeline, in the order that is not optional:
 *
 *   1. DISCOVER   Lead Finder against every verified company domain (a company
 *                 with a domain and no Lead Finder attempt is a defect)
 *   2. MERGE      union with people already found by web resolution —
 *                 corroboration is X16.2a two-source-type confirmation earned
 *                 for free; neither source subsumes the other
 *   3. FILTER     role-qualified only, drops logged WITH titles (case 11 must
 *                 be visible when it misfires)
 *   → X40.11a     the deterministic gates (code owns the learned classes)
 *   → X40.11e     the DeepSeek screen per record (zero-spend holds)
 *   4. ENRICH     ONE bulk call for the survivors — per-record submission is
 *                 a defect; a non-terminated poll is NEVER a zero result
 *   → X40.11      the K3 sentinel over the whole enriched batch
 *   → ingest      accepted records land as contacts, tier from PROVENANCE
 *                 only (the verdict can demote, never upgrade — X40.11d)
 *
 * Every batch leaves its adjudication trail (0078): per-record verdicts
 * quotable in /ops, proposed rules in the review queue with seed cases, and
 * the spend report — requests screened out vs submitted.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { pool } from "@/lib/concurrency";
import { deterministicGate, roleFilter, type QualityInput } from "./quality";
import { screenRecord, adjudicateBatch, type AdjudicationRecord } from "./adjudicate";
import { BetterContactClient, type EnrichmentVendor, type EnrichRequestRecord } from "./enrichment-vendor";
import { normalizeCompanyName } from "@/lib/companies/identity";

export interface PipelineCompany {
  id: string;
  name: string;
  domain?: string | null;
  domain_source?: QualityInput["domain_source"];
  sanctions_status?: string | null;
}

export interface PipelineStats {
  tenant_id: string;
  companies: number;
  coverage: { company_id: string; name: string; domain: string | null; lead_finder: string; leads_found: number; people_after_filter: number; note?: string }[];
  role_drops: { name: string; title: string; reason: string }[];
  deterministic: { pass: number; quarantine: number; reject: number };
  screen: { submit: number; submit_without_domain: number; hold: number; skipped_deterministic_reject: number };
  vendor: { submitted: number; batch_id: string | null; state: string; enriched: number; note: string };
  k3: { accept: number; quarantine: number; reject: number; missing_verdicts: number };
  ingested: number;
  rules_proposed: number;
  model_calls: number;
  errors: string[];
}

const SCREEN_POOL = 8; // X38: fan out, never queue up — the screen is per-record, embarrassingly parallel

interface CandidatePerson {
  company: PipelineCompany;
  name: string | null;
  title: string | null;
  linkedin_url: string | null;
  email: string | null;
  name_source: QualityInput["name_source"];
  sources: string[]; // lead_finder | operator_resolve (both = corroborated)
}

/**
 * The orchestrator. `client` and `chat` are injectable — the pipeline's whole
 * decision path is testable without a vendor or a model. `dryCargo` is the
 * desk's context (this desk runs dry cargo; the tanker rules key on it).
 */
export async function runEnrichmentPipeline(
  db: SupabaseClient,
  tenantId: string,
  opts: {
    companies: PipelineCompany[];
    client?: EnrichmentVendor;
    /** injected gates for tests — the whole decision path runs without a vendor or a model */
    screenImpl?: typeof screenRecord;
    adjudicateImpl?: typeof adjudicateBatch;
    dryCargo?: boolean;
    /** poll attempts before declaring vendor_pending (never a zero) */
    pollAttempts?: number;
    pollDelayMs?: number;
    batchId?: string | null; // resume an existing batch row
  },
): Promise<PipelineStats & { batch_id: string | null; state: string }> {
  const stats: PipelineStats = {
    tenant_id: tenantId,
    companies: opts.companies.length,
    coverage: [],
    role_drops: [],
    deterministic: { pass: 0, quarantine: 0, reject: 0 },
    screen: { submit: 0, submit_without_domain: 0, hold: 0, skipped_deterministic_reject: 0 },
    vendor: { submitted: 0, batch_id: null, state: "not_started", enriched: 0, note: "" },
    k3: { accept: 0, quarantine: 0, reject: 0, missing_verdicts: 0 },
    ingested: 0,
    rules_proposed: 0,
    model_calls: 0,
    errors: [],
  };
  const screen = opts.screenImpl ?? screenRecord;
  const adjudicate = opts.adjudicateImpl ?? adjudicateBatch;
  const client = opts.client ?? new BetterContactClient();
  const dry = opts.dryCargo ?? true;

  // ── 1+2. DISCOVER + MERGE ──
  const people: CandidatePerson[] = [];
  for (const co of opts.companies) {
    // the Perplexity lane's people already on the graph (source operator_resolve)
    const { data: existing } = await db
      .from("contacts")
      .select("name, title, channel_ids")
      .eq("tenant_id", tenantId)
      .eq("company_id", co.id)
      .limit(50);
    const seen = new Set<string>();
    for (const c of existing ?? []) {
      const key = normalizeCompanyName((c.name as string) ?? "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const ch = (c.channel_ids ?? {}) as { email?: (string | { v: string })[] };
      const email = (ch.email ?? []).map((e) => (typeof e === "string" ? e : e.v))[0] ?? null;
      people.push({
        company: co,
        name: (c.name as string) ?? null,
        title: (c.title as string) ?? null,
        linkedin_url: null,
        email,
        name_source: "company_site", // operator-resolve extracts from the company's own pages
        sources: ["operator_resolve"],
      });
    }
    let lfNote: string | undefined;
    let lfStatus = "skipped_no_domain";
    let leadsFound = 0;
    if (co.domain) {
      const lf = await client.leadFinder({ name: co.name, domain: co.domain });
      lfStatus = lf.status;
      lfNote = lf.note;
      leadsFound = lf.people.length;
      if (lf.status === "error") stats.errors.push(`lead finder ${co.name}: ${lf.note}`);
      for (const p of lf.people) {
        const key = normalizeCompanyName(p.name ?? "");
        if (key && seen.has(key)) {
          // MERGE, never replace: two independent sources named the same
          // person — X16.2a two-source-type corroboration earned for free
          const existingPerson = people.find((x) => x.company.id === co.id && normalizeCompanyName(x.name ?? "") === key);
          if (existingPerson) {
            existingPerson.sources.push("lead_finder");
            existingPerson.linkedin_url = existingPerson.linkedin_url ?? p.linkedin_url;
            continue;
          }
        }
        if (key) seen.add(key);
        people.push({
          company: co,
          name: p.name,
          title: p.title,
          linkedin_url: p.linkedin_url,
          email: null,
          name_source: "linkedin",
          sources: ["lead_finder"],
        });
      }
    }
    // X40.12c.2 — coverage per company: a domain with no attempt is a defect;
    // an unavailable endpoint is loud, never a silent zero
    stats.coverage.push({
      company_id: co.id, name: co.name, domain: co.domain ?? null,
      lead_finder: lfStatus, leads_found: leadsFound,
      people_after_filter: 0, // set after filtering
      ...(lfNote ? { note: lfNote } : {}),
    });
  }

  // ── 3. FILTER on role, before spending — drops logged WITH titles ──
  const roleQualified: CandidatePerson[] = [];
  for (const p of people) {
    const rf = roleFilter(p.title, { dry_cargo: dry });
    if (rf.keep) roleQualified.push(p);
    else stats.role_drops.push({ name: p.name ?? "?", title: p.title ?? "", reason: rf.reason });
  }
  const afterFilterByCompany = new Map<string, number>();
  for (const p of roleQualified) afterFilterByCompany.set(p.company.id, (afterFilterByCompany.get(p.company.id) ?? 0) + 1);
  for (const c of stats.coverage) c.people_after_filter = afterFilterByCompany.get(c.company_id) ?? 0;

  // ── X40.11a — the deterministic gates, FIRST, their verdicts in the input ──
  interface GatedPerson {
    p: CandidatePerson;
    qi: QualityInput;
    det: ReturnType<typeof deterministicGate>;
  }
  const gated: GatedPerson[] = roleQualified.map((p) => {
    const qi: QualityInput = {
      name: p.name,
      email: p.email,
      linkedin_url: p.linkedin_url,
      title: p.title,
      company_name: p.company.name,
      company_domain: p.company.domain ?? null,
      domain_source: p.company.domain_source ?? null,
      name_source: p.name_source,
      requested_operator_name: p.company.name,
      dry_cargo: dry,
      sanctions_status: p.company.sanctions_status ?? null,
    };
    const det = deterministicGate(qi);
    stats.deterministic[det.verdict === "pass" ? "pass" : det.verdict === "reject" ? "reject" : "quarantine"]++;
    return { p, qi, det };
  });

  // ── X40.11e — the DeepSeek screen per surviving record (zero-spend holds) ──
  const toScreen = gated.filter((g) => g.det.verdict !== "reject");
  stats.screen.skipped_deterministic_reject = gated.length - toScreen.length;
  const screened = await pool(toScreen, SCREEN_POOL, async (g) => {
    try {
      const v = await screen({ record: g.qi, deterministic: g.det });
      stats.model_calls++;
      return { g, v, error: null as string | null };
    } catch (e) {
      return { g, v: null, error: (e as Error).message };
    }
  });
  interface ScreenedPerson extends GatedPerson {
    screen: Awaited<ReturnType<typeof screenRecord>> | null;
  }
  const submitted: ScreenedPerson[] = [];
  const adjudicationInput: ScreenedPerson[] = [];
  for (const r of screened.results) {
    if (r.status === "rejected") { stats.errors.push(`screen: ${r.reason}`); continue; }
    const { g, v, error } = r.value;
    if (error) { stats.errors.push(`screen ${g.p.name}: ${error}`); }
    const sp: ScreenedPerson = { ...g, screen: v };
    adjudicationInput.push(sp);
    const verdict = v?.verdict ?? "hold";
    if (v == null) stats.screen.hold++;
    else stats.screen[verdict === "submit" ? "submit" : verdict === "hold" ? "hold" : "submit_without_domain"]++;
    if (verdict === "submit" || verdict === "submit_without_domain") submitted.push(sp);
  }

  // deterministic rejects also reach the sentinel's INPUT (it sees the whole
  // batch, with verdicts attached) — but never the vendor
  for (const g of gated.filter((x) => x.det.verdict === "reject")) {
    adjudicationInput.push({ ...g, screen: null });
  }

  // ── 4. ENRICH in ONE bulk call — a non-terminated poll is never a zero ──
  const vendorByIdx = new Map<number, { enriched: boolean; email?: string | null; phone?: string | null; vendor_company_name?: string | null; vendor_company_industry?: string | null }>();
  if (submitted.length > 0) {
    const requests: EnrichRequestRecord[] = submitted.map((sp) => ({
      name: sp.p.name,
      linkedin_url: sp.det.field_rejects.includes("linkedin_url") ? null : sp.p.linkedin_url,
      company_name: sp.p.company.name,
      company_domain: sp.det.field_rejects.includes("company_domain") || sp.screen?.verdict === "submit_without_domain" ? null : (sp.p.company.domain ?? null),
      title: sp.p.title,
      email: sp.p.email,
    }));
    const { batchId, note } = await client.enrichBulk(requests);
    stats.vendor.submitted = requests.length;
    stats.vendor.batch_id = batchId;
    stats.vendor.note = note;
    let attempts = opts.pollAttempts ?? 2;
    let poll = await client.pollBatch(batchId);
    while (poll.state === "pending" && --attempts > 0) {
      await new Promise((r) => setTimeout(r, opts.pollDelayMs ?? 1000));
      poll = await client.pollBatch(batchId);
    }
    if (poll.state !== "done") {
      // X40.12c.5 — never recorded as a zero result: the batch row carries
      // the pending state with everything known so far (coverage, spend,
      // the vendor batch id to resume on), and nothing is ingested.
      stats.vendor.state = poll.state === "failed" ? "failed" : "vendor_pending";
      stats.vendor.note = poll.note;
      const { data: pendingBatch, error: pErr } = await db.from("adjudication_batches").insert({
        tenant_id: tenantId,
        state: stats.vendor.state,
        coverage: stats.coverage,
        spend: {
          requests_screened_out: stats.screen.hold + stats.screen.skipped_deterministic_reject,
          requests_submitted: stats.vendor.submitted,
          vendor_batch_id: stats.vendor.batch_id,
          note: poll.note,
        },
        stats: { deterministic: stats.deterministic, screen: stats.screen, role_drops: stats.role_drops.length, model_calls: stats.model_calls },
        note: `vendor batch ${stats.vendor.batch_id} ${stats.vendor.state} — resume on the vendor id; NOT a zero result`,
      }).select("id").single();
      if (pErr) stats.errors.push(`batch row (pending): ${pErr.message}`);
      return { ...stats, batch_id: (pendingBatch?.id as string) ?? null, state: stats.vendor.state };
    }
    stats.vendor.state = "done";
    stats.vendor.enriched = poll.results.filter((r) => r.enriched).length;
    submitted.forEach((sp, i) => {
      const r = poll.results[i];
      if (r) vendorByIdx.set(i, r);
    });
  }

  // post-vendor: the deterministic gate re-fires with the vendor's returned
  // company identity (R9 the wrong company, R10 the wrong industry)
  const finalInput: (ScreenedPerson & { vendorIdx: number | null })[] = adjudicationInput.map((sp) => {
    const vi = submitted.indexOf(sp);
    const v = vi >= 0 ? vendorByIdx.get(vi) : null;
    if (v) {
      const det2 = deterministicGate({
        ...sp.qi,
        vendor_company_name: v.vendor_company_name ?? null,
        vendor_company_industry: v.vendor_company_industry ?? null,
      });
      return { ...sp, det: { ...sp.det, verdict: det2.verdict === "reject" ? "reject" : sp.det.verdict, reasons: [...sp.det.reasons, ...det2.reasons.filter((r) => r.startsWith("R9") || r.startsWith("R10"))], demote_domain_unverified: det2.demote_domain_unverified }, vendorIdx: vi };
    }
    return { ...sp, vendorIdx: null };
  });

  // ── X40.11 — the K3 sentinel over the whole batch, once ──
  const k3Records: AdjudicationRecord[] = finalInput.map((sp, i) => ({
    idx: i,
    record: sp.qi,
    provenance: { sources: sp.p.sources, name_source: sp.qi.name_source ?? null, domain_source: sp.qi.domain_source ?? null },
    deterministic: sp.det,
    screen: sp.screen,
  }));
  let k3 = { verdicts: [] as { idx: number; verdict: "accept" | "quarantine" | "reject"; reason: string; proposed_rule: string | null }[], batchNote: null as string | null, modelId: "none" };
  if (k3Records.length > 0) {
    try {
      k3 = await adjudicate(k3Records);
      stats.model_calls++;
    } catch (e) {
      stats.errors.push(`k3 adjudication: ${(e as Error).message} — the batch is NOT ingested unadjudicated (X40.11f.2)`);
      await db.from("adjudication_batches").insert({
        tenant_id: tenantId,
        state: "failed",
        coverage: stats.coverage,
        spend: {
          requests_screened_out: stats.screen.hold + stats.screen.skipped_deterministic_reject,
          requests_submitted: stats.vendor.submitted,
          vendor_batch_id: stats.vendor.batch_id,
          note: stats.vendor.note,
        },
        stats: { deterministic: stats.deterministic, screen: stats.screen, role_drops: stats.role_drops.length, model_calls: stats.model_calls },
        note: `K3 adjudication failed: ${(e as Error).message.slice(0, 300)} — nothing ingested`,
      });
      return { ...stats, batch_id: null, state: "adjudication_failed" };
    }
  }
  const k3ByIdx = new Map(k3.verdicts.map((v) => [v.idx, v]));
  for (const kr of k3Records) {
    const v = k3ByIdx.get(kr.idx);
    if (!v) stats.k3.missing_verdicts++;
    else stats.k3[v.verdict === "accept" ? "accept" : v.verdict === "reject" ? "reject" : "quarantine"]++;
  }

  // ── the ratchet: proposed rules land in the review queue with seed cases ──
  for (const v of k3.verdicts) {
    if (!v.proposed_rule) continue;
    const seed = k3Records.find((r) => r.idx === v.idx);
    const { data: existing } = await db
      .from("rule_review_queue")
      .select("id, proposed_count, status")
      .eq("tenant_id", tenantId)
      .eq("rule_text", v.proposed_rule)
      .maybeSingle();
    if (existing) {
      const count = (existing.proposed_count as number) + 1;
      await db.from("rule_review_queue").update({
        proposed_count: count,
        escalated: count >= 2 && existing.status === "pending", // proposed twice undecided → escalated (X40.11c)
        last_proposed_at: new Date().toISOString(),
      }).eq("id", existing.id);
    } else {
      await db.from("rule_review_queue").insert({
        tenant_id: tenantId,
        rule_text: v.proposed_rule,
        seed_case: { record: seed?.record ?? null, reason: v.reason },
        status: "pending",
        proposed_count: 1, // explicit — the re-proposal path reads it back
      });
    }
    stats.rules_proposed++;
  }

  // ── ingest: accepted records land as contacts, tier from PROVENANCE only ──
  const { data: existingContacts } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", tenantId).limit(1000);
  const existingEmails = new Set<string>();
  const existingPhones = new Set<string>();
  for (const e of existingContacts ?? []) {
    const ch = (e.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
    for (const x of ch.email ?? []) existingEmails.add((typeof x === "string" ? x : x.v).trim().toLowerCase());
    for (const x of ch.wa ?? []) existingPhones.add((typeof x === "string" ? x : x.v).replace(/[^\d+]/g, ""));
  }
  const recordRows: Record<string, unknown>[] = [];
  for (const [i, sp] of finalInput.entries()) {
    const v = k3ByIdx.get(i);
    const vendorRow = sp.vendorIdx != null ? vendorByIdx.get(sp.vendorIdx) : null;
    let final: string;
    let contactId: string | null = null;
    // a deterministic reject is FINAL — the sentinel cannot override code's
    // own classes (X40.11's bound), and a missing verdict is never an accept
    if (sp.det.verdict === "reject") final = "rejected";
    else if (!v) final = "quarantined"; // X40.11f.2: no record ingested without a verdict
    else if (v.verdict === "reject") final = "rejected";
    else if (v.verdict === "quarantine") final = "quarantined";
    else {
      // accept — dedupe by channel, then land. Tier: provenance ONLY (X40.11d).
      const email = vendorRow?.email ?? sp.p.email;
      const phone = vendorRow?.phone ?? null;
      const dup = (email && existingEmails.has(email.trim().toLowerCase())) || (phone && existingPhones.has(phone.replace(/[^\d+]/g, "")));
      if (dup) {
        final = "ingested_duplicate";
      } else {
        const { data: created, error: cErr } = await db.from("contacts").insert({
          tenant_id: tenantId,
          company_id: sp.p.company.id,
          name: sp.p.name,
          title: sp.p.title,
          channel_ids: {
            email: email ? [{ v: email, status: "unknown", source: sp.p.sources.join("+") }] : [],
            wa: phone ? [{ v: phone, status: "unknown", source: sp.p.sources.join("+") }] : [],
            tg: [],
          },
          sanctions_status: "unknown",
          source: "enrichment_lane",
          // X40.11d by construction: NO confirmation tier from a verdict —
          // the record is exactly what its provenance supports, never more
          confirmation_tier: null,
          confirmed_by_user: false,
          ...(sp.det.demote_domain_unverified ? { confirmation_evidence: { domain_unverified: true, reasons: sp.det.reasons } } : {}),
        }).select("id").single();
        if (cErr) {
          stats.errors.push(`contact insert ${sp.p.name}: ${cErr.message}`);
          final = "error";
        } else {
          contactId = created.id as string;
          final = "ingested";
          stats.ingested++;
          if (email) existingEmails.add(email.trim().toLowerCase());
          if (phone) existingPhones.add(phone.replace(/[^\d+]/g, ""));
        }
      }
    }
    recordRows.push({
      tenant_id: tenantId,
      record: sp.qi,
      provenance: { sources: sp.p.sources },
      deterministic: { verdict: sp.det.verdict, reasons: sp.det.reasons },
      screen: sp.screen ? { verdict: sp.screen.verdict, reason: sp.screen.reason, model_id: sp.screen.modelId } : null,
      k3: v ? { verdict: v.verdict, reason: v.reason, proposed_rule: v.proposed_rule, model_id: k3.modelId } : null,
      final,
      contact_id: contactId,
    });
  }

  // ── the batch trail (0078) ──
  const { data: batch, error: bErr } = await db.from("adjudication_batches").insert({
    tenant_id: tenantId,
    state: "adjudicated",
    coverage: stats.coverage,
    spend: {
      requests_screened_out: stats.screen.hold + stats.screen.skipped_deterministic_reject,
      requests_submitted: stats.vendor.submitted,
      vendor_batch_id: stats.vendor.batch_id,
      note: stats.vendor.note,
    },
    stats: {
      deterministic: stats.deterministic,
      screen: stats.screen,
      k3: stats.k3,
      ingested: stats.ingested,
      rules_proposed: stats.rules_proposed,
      role_drops: stats.role_drops.length,
      model_calls: stats.model_calls,
    },
    note: k3.batchNote,
  }).select("id").single();
  if (bErr) {
    stats.errors.push(`batch row: ${bErr.message} — the adjudication trail is NOT optional (X40.11f.2)`);
    return { ...stats, batch_id: null, state: "trail_failed" };
  }
  for (const r of recordRows) {
    const { error: rErr } = await db.from("adjudication_records").insert({ ...r, batch_id: batch.id });
    if (rErr) stats.errors.push(`record row: ${rErr.message}`);
  }

  return { ...stats, batch_id: batch.id as string, state: "adjudicated" };
}
