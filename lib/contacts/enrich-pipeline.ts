/**
 * X40.12 — the enrichment pipeline, in the order that is not optional:
 *
 *   1. DISCOVER   Lead Finder against every verified company domain (pooled —
 *                 X38), a company with a domain and no attempt is a defect
 *   2. MERGE      union with people already on the graph — corroboration is
 *                 X16.2a two-source-type confirmation earned for free
 *   3. FILTER     role-qualified only, drops logged WITH titles
 *   → X40.11a     the deterministic gates (code owns the learned classes)
 *   → X40.11e     the DeepSeek screen per record (zero-spend holds)
 *   4. ENRICH     ONE bulk call for the survivors — per-record submission is
 *                 a defect; a non-terminated poll is NEVER a zero result;
 *                 results are keyed back to people by their self-describing
 *                 `input`, never by array position
 *   → post-vendor the deterministic gate re-fires on the VENDOR's data (its
 *                 company identity AND its returned channels — a learned
 *                 class cannot re-enter through the vendor's own field)
 *   → X40.11      the K3 sentinel over the whole enriched batch
 *   → ingest      accepted records land as contacts, tier from PROVENANCE
 *                 only (the verdict can demote, never upgrade — X40.11d)
 *
 * Every batch leaves its adjudication trail (0078) — including every failure
 * shape: a vendor exception, a K3 failure, a pending poll all write their
 * row. An exception with no trail is the defect this file exists against.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { pool } from "@/lib/concurrency";
import { deterministicGate, roleFilter, type QualityInput, type QualityVerdict } from "./quality";
import { screenRecord, adjudicateBatch, type AdjudicationRecord, type ScreenVerdict } from "./adjudicate";
import { BetterContactClient, type EnrichmentVendor, type EnrichRequestRecord, type EnrichResultRecord } from "./enrichment-vendor";
import { searchPeople, type PeopleSearchOutcome } from "./people-search";
import { parsePhoneCandidates } from "./phones";
import { canonicalChannelEntry, unionChannelEntries } from "./channels";

export interface PipelineCompany {
  id: string;
  name: string;
  domain?: string | null;
  /** the parse region for phone normalization (X40.12aa) */
  country?: string | null;
  domain_source?: QualityInput["domain_source"];
  sanctions_status?: string | null;
}

export interface PipelineStats {
  tenant_id: string;
  companies: number;
  coverage: { company_id: string; name: string; domain: string | null; lead_finder: string; leads_found: number; people_after_filter: number; note?: string; people_search?: string; people_search_found?: number; pdf_skipped?: number; lead_finder_job_id?: string }[];
  role_drops: { name: string; title: string; reason: string }[];
  deterministic: { pass: number; quarantine: number; reject: number };
  screen: { submit: number; submit_without_domain: number; hold: number; errors: number; skipped_deterministic_reject: number };
  vendor: { submitted: number; batch_id: string | null; state: string; enriched: number; unmatched_results: number; unanswered_people: number; note: string };
  k3: { accept: number; quarantine: number; reject: number; missing_verdicts: number };
  ingested: number;
  held_no_channel: number;
  /** X48.1 — local-form phones dropped for want of any region evidence (null
   *  company country is no longer a US guess) */
  phone_region_unknown: number;
  rules_proposed: number;
  model_calls: number;
  errors: string[];
}

const SCREEN_POOL = 8;    // X38: fan out, never queue up
const DISCOVER_POOL = 8;  // leadFinder per company, pooled — 25 serial 60s timeouts would outlive the route
const DUP_SCAN_LIMIT = 5000; // desk scale; a tenant past it says so in errors, never silent

/** Person-merge keys are PERSON keys — never the company normalizer (its
 *  maritime stopwords strip "Deniz"/"shipping": "Deniz Yilmaz" collapsed to
 *  "yilmaz" and two different people merged (bounty). */
const personKey = (s: string | null | undefined): string =>
  (s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** X46.6(b): the R6 anchor is EARNED per record. A name lifted from the
 *  company's OWN site (the people-search person's source_url host is the
 *  company domain or its subdomain) is `company_site`-sourced and satisfies
 *  R6; a name from anywhere else is `directory` and R6 still refuses it
 *  without a LinkedIn person URL. The 2026-08-11 run quarantined 10/10
 *  people-search finds by construction — every record was stamped
 *  "directory" blanket, including the ones lifted off the company's own
 *  team page. The gate was right; the stamping was the defect. */
function ownSiteHost(domain: string | null | undefined, url: string | null | undefined): boolean {
  if (!domain || !url) return false;
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch { return false; }
  const d = domain.replace(/^www\./, "").toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

interface CandidatePerson {
  company: PipelineCompany;
  name: string | null;
  title: string | null;
  linkedin_url: string | null;
  email: string | null;
  /** X42.16: a people_search record can carry the phone directly (verbatim
   *  from the page) — it flows to ingest like a vendor phone does. */
  phone?: string | null;
  name_source: QualityInput["name_source"];
  sources: string[]; // operator_resolve | crm_import | lead_finder | people_search (two+ = corroborated)
}

/**
 * X46.6(c) — the persisted people batch. When the K3 backbone ladder
 * exhausts, the found people used to be DISCARDED with the failure note
 * ("backbone ladder exhausted … nothing ingested" — 10 already-found people
 * dropped on 2026-08-11; the identical input adjudicated fine 2 minutes
 * later). The vendor-pending resume (resume_batch_id) cannot help:
 * vendor_batch_id is null when nothing was submitted. So the whole found
 * set — person, gate verdicts, screen, vendor result — persists on the
 * batch row (adjudication_batches.people_batch), and a resume re-runs
 * ADJUDICATION ONLY over the same set: no re-discovery, no re-spend.
 */
export interface PersistedPeopleRecord {
  person: {
    company: PipelineCompany;
    name: string | null;
    title: string | null;
    linkedin_url: string | null;
    email: string | null;
    phone: string | null;
    name_source: QualityInput["name_source"];
    sources: string[];
  };
  qi: QualityInput;
  det: QualityVerdict;
  det2: QualityVerdict | null;
  screen: (ScreenVerdict & { modelId: string }) | null;
  screen_error: string | null;
  /** the vendor's answer, minus the bulky raw echo */
  vendor: Omit<EnrichResultRecord, "raw"> | null;
}

/** The vendor-result key: self-describing rows are matched on linkedin_url
 *  when present, else normalized person+company — NEVER on array position
 *  (a reordered or partial batch miskeys channels onto people, invisibly).
 *  Both keys are indexed when both exist — the vendor may echo either. */
function resultKeys(r: { name?: string | null; linkedin_url?: string | null; company_name?: string | null; company_domain?: string | null }): string[] {
  const keys: string[] = [];
  if (r.linkedin_url) keys.push(`li:${r.linkedin_url.trim().toLowerCase().replace(/\/+$/, "")}`);
  const name = personKey(r.name);
  const co = personKey(r.company_name ?? r.company_domain ?? "");
  if (name && co) keys.push(`nc:${name}|${co}`);
  return keys;
}

export async function runEnrichmentPipeline(
  db: SupabaseClient,
  tenantId: string,
  opts: {
    companies: PipelineCompany[];
    client?: EnrichmentVendor;
    /** injected gates for tests — the whole decision path runs without a vendor or a model */
    screenImpl?: typeof screenRecord;
    adjudicateImpl?: typeof adjudicateBatch;
    /** X42.16: the people-search producer (test seam — production default
     *  is the live Perplexity+fetch+model pipeline). */
    peopleSearchImpl?: typeof searchPeople;
    dryCargo?: boolean;
    /** poll attempts before declaring vendor_pending (never a zero) */
    pollAttempts?: number;
    pollDelayMs?: number;
    /** resume: poll a previously submitted vendor batch instead of submitting
     *  anew (the pending row's spend.vendor_batch_id) */
    resumeVendorBatchId?: string;
    /** X46.6(c): resume a people batch whose K3 adjudication exhausted the
     *  backbone ladder (the k3_pending row's id) — adjudication re-runs over
     *  the SAME persisted people; no re-discovery, no vendor re-spend. */
    resumePeopleBatchId?: string;
  },
): Promise<PipelineStats & { batch_id: string | null; state: string }> {
  const stats: PipelineStats = {
    tenant_id: tenantId,
    companies: opts.companies.length,
    coverage: [],
    role_drops: [],
    deterministic: { pass: 0, quarantine: 0, reject: 0 },
    screen: { submit: 0, submit_without_domain: 0, hold: 0, errors: 0, skipped_deterministic_reject: 0 },
    vendor: { submitted: 0, batch_id: null, state: "not_started", enriched: 0, unmatched_results: 0, unanswered_people: 0, note: "" },
    k3: { accept: 0, quarantine: 0, reject: 0, missing_verdicts: 0 },
    ingested: 0,
    held_no_channel: 0,
    phone_region_unknown: 0,
    rules_proposed: 0,
    model_calls: 0,
    errors: [],
  };
  const screen = opts.screenImpl ?? screenRecord;
  const adjudicate = opts.adjudicateImpl ?? adjudicateBatch;
  const client = opts.client ?? new BetterContactClient();
  const dry = opts.dryCargo ?? true;

  /** every failure shape writes its row — an exception with no trail is the defect */
  const failBatch = async (state: string, note: string) => {
    const { error: fErr } = await db.from("adjudication_batches").insert({
      tenant_id: tenantId,
      state,
      coverage: stats.coverage,
      spend: {
        requests_screened_out: stats.screen.hold + stats.screen.skipped_deterministic_reject,
        requests_submitted: stats.vendor.submitted,
        vendor_batch_id: stats.vendor.batch_id,
        note: stats.vendor.note,
      },
      stats: { deterministic: stats.deterministic, screen: stats.screen, role_drops: stats.role_drops.length, model_calls: stats.model_calls },
      note,
    });
    // the failure path's own trail is checked too — "failed WITH a row" must
    // never be claimed when the row does not exist (verify NEW-1)
    if (fErr) {
      stats.errors.push(`failure trail: ${fErr.message} — the batch failed AND its row did not land`);
      return { ...stats, batch_id: null, state: "trail_failed" };
    }
    return { ...stats, batch_id: null, state };
  };

  // the channel dedupe sets move BEFORE any spend (bounty: re-runs re-bought
  // credits for people already on the graph)
  const { data: existingContacts, error: ecErr } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", tenantId).limit(DUP_SCAN_LIMIT);
  if (ecErr) stats.errors.push(`contacts dedupe read: ${ecErr.message}`);
  const existingEmails = new Set<string>();
  const existingPhones = new Set<string>();
  for (const e of existingContacts ?? []) {
    const ch = (e.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
    for (const x of ch.email ?? []) existingEmails.add((typeof x === "string" ? x : x.v).trim().toLowerCase());
    for (const x of ch.wa ?? []) existingPhones.add((typeof x === "string" ? x : x.v).replace(/[^\d+]/g, ""));
  }
  if ((existingContacts ?? []).length >= DUP_SCAN_LIMIT) {
    stats.errors.push(`contacts table past the ${DUP_SCAN_LIMIT}-row dedupe scan — dedupe is partial beyond it, stated not silent`);
  }

  // ── X46.6(c): RESUME a persisted people batch. The K3 ladder exhausted on
  //  a previous run; the found people were persisted WITH their verdicts.
  //  This run re-adjudicates the SAME set — discovery, screens and vendor
  //  spend are all skipped below (laneCompanies empties; finalInput comes
  //  from the payload, not from a fresh find).
  let resumed: { id: string; records: PersistedPeopleRecord[] } | null = null;
  if (opts.resumePeopleBatchId) {
    const { data: prow, error: pErr } = await db
      .from("adjudication_batches")
      .select("id, state, people_batch")
      .eq("id", opts.resumePeopleBatchId)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (pErr) return failBatch("failed", `people-batch read: ${pErr.message}`);
    if (!prow) return failBatch("failed", `people batch ${opts.resumePeopleBatchId} not found for this tenant — nothing resumed, nothing invented`);
    const notPending = (state: unknown) => ({
      ...stats,
      batch_id: null,
      state: "people_batch_not_pending",
      errors: [...stats.errors, `people batch ${opts.resumePeopleBatchId} is state "${String(state)}", not k3_pending — already resumed or never pending; refusing to re-adjudicate a settled batch`],
    });
    if (prow.state !== "k3_pending") return notPending(prow.state);
    const payload = prow.people_batch as { version?: number; records?: PersistedPeopleRecord[] } | null;
    if (!payload || !Array.isArray(payload.records)) {
      return failBatch("failed", `people batch ${opts.resumePeopleBatchId} carries no people_batch payload — the row stays k3_pending; a human looks, the lane never guesses`);
    }
    // the claim: a guarded flip — a concurrent resumer loses the race and
    // exactly one run adjudicates the batch
    const { data: claimed, error: clErr } = await db
      .from("adjudication_batches")
      .update({ state: "resume_claimed" })
      .eq("id", opts.resumePeopleBatchId)
      .eq("state", "k3_pending")
      .select("id");
    if (clErr) return failBatch("failed", `people-batch claim: ${clErr.message}`);
    if (!(claimed ?? []).length) return notPending("k3_pending (claim lost the race)");
    resumed = { id: prow.id as string, records: payload.records };
    stats.vendor.state = "people_batch_resume";
    stats.vendor.note = `resuming people batch ${prow.id} — ${payload.records.length} found people re-adjudicated WITHOUT re-discovery or re-spend (X46.6c); the original spend is on that row`;
  }
  const resumedCompanies: PipelineCompany[] = [];
  if (resumed) {
    const seen = new Set<string>();
    for (const r of resumed.records) {
      if (seen.has(r.person.company.id)) continue;
      seen.add(r.person.company.id);
      resumedCompanies.push(r.person.company);
    }
    stats.companies = resumedCompanies.length;
  }

  // ── -1. BOOK — what the desk ALREADY holds, before any vendor is called
  //    (X40.12): a company we can already reach EXITS the lane here — a
  //    contact with a channel, or a prior send. Re-enriching a firm we
  //    messaged last week is pure waste, and a cold approach to a warm
  //    counterparty reads as a desk that does not know its own book.
  // person identity on the graph — for channel merges at ingest (the X24.1
  // doctrine: a new channel on an existing person MERGES into their row,
  // it never writes a second row)
  const graphByIdentity = new Map<string, { id: string; channel_ids: Record<string, unknown> }>();
  const byCompany = await Promise.all(
    (resumed ? resumedCompanies : opts.companies).map(async (co) => {
      const { data: existing } = await db
        .from("contacts")
        .select("id, name, title, channel_ids, source")
        .eq("tenant_id", tenantId)
        .eq("company_id", co.id)
        .limit(50);
      return { co, existing: existing ?? [] };
    }),
  );
  const bookExits: { company_id: string; name: string; route: string }[] = [];
  if (!resumed) {
    const { data: priorSends } = await db
      .from("outreach_log")
      .select("counterparty_id")
      .eq("tenant_id", tenantId)
      .in("counterparty_id", opts.companies.map((c) => c.id))
      .not("sent_at", "is", null) // a proposed/rejected/expired draft is NOT a route (bounty: unsent drafts exited companies)
      .limit(500);
    const sentTo = new Set((priorSends ?? []).map((s) => s.counterparty_id as string));
    for (const { co, existing } of byCompany) {
      const hasChannel = existing.some((c) => {
        const ch = (c.channel_ids ?? {}) as { email?: (string | { v: string; status?: string })[]; wa?: (string | { v: string; status?: string })[]; tg?: unknown[] };
        const live = (list: (string | { v: string; status?: string })[] | undefined) =>
          (list ?? []).filter((e) => (typeof e === "string" ? "unknown" : (e.status ?? "unknown")) !== "undeliverable");
        // a DEAD channel is not a route — only live ones exit the company
        return live(ch.email).length + live(ch.wa).length + (ch.tg?.length ?? 0) > 0;
      });
      if (hasChannel || sentTo.has(co.id)) {
        bookExits.push({
          company_id: co.id,
          name: co.name,
          route: hasChannel ? "contact_on_book" : "prior_send",
        });
      }
    }
  }
  const bookExitIds = new Set(bookExits.map((b) => b.company_id));
  // X46.6(c): a resumed people batch IS the lane — discovery re-runs nothing
  const laneCompanies = resumed ? [] : opts.companies.filter((c) => !bookExitIds.has(c.id));
  for (const b of bookExits) {
    stats.coverage.push({
      company_id: b.company_id, name: b.name, domain: null,
      lead_finder: "book_exit", leads_found: 0, people_after_filter: 0,
      note: `already reachable (${b.route}) — exits the lane with its existing route; the book's address outranks the vendor's`,
    });
  }
  (stats as unknown as { book_exits: unknown[] }).book_exits = bookExits;

  // ── 1+2. DISCOVER + MERGE ──
  const people: CandidatePerson[] = [];
  for (const { co, existing } of byCompany) {
    for (const c of existing) {
      const key = `${co.id}|${personKey(c.name as string)}`;
      if (!graphByIdentity.has(key) || !graphByIdentity.get(key)!.id) {
        graphByIdentity.set(key, { id: c.id as string, channel_ids: (c.channel_ids ?? {}) as Record<string, unknown> });
      }
    }
  }
  // X46.6(c): on a people-batch resume the graph feeds graphByIdentity ONLY
  // (channel merges at ingest) — its rows never re-enter the candidate pool
  for (const { co, existing } of resumed ? [] : byCompany) {
    // a book-exit company burns nothing downstream either (bounty #11): its
    // people never enter the candidate pool at all
    if (bookExitIds.has(co.id)) continue;
    const seen = new Map<string, CandidatePerson>(); // per-company (two companies may each have their John Smith)
    for (const c of existing) {
      const key = personKey(c.name as string);
      if (!key) continue;
      const ch = (c.channel_ids ?? {}) as { email?: (string | { v: string; source?: string })[]; wa?: (string | { v: string })[] };
      const firstEntry = (ch.email ?? [])[0];
      const email = firstEntry ? (typeof firstEntry === "string" ? firstEntry : firstEntry.v) : null;
      // the anchor must be EARNED (bounty #3): a channel on the graph is one;
      // a channel entry's source URL on the company's OWN domain is one;
      // anything else is directory-grade — the unconditional "company_site"
      // that used to ride here disabled R6 for the lane's main source
      const entrySource = firstEntry && typeof firstEntry !== "string" ? (firstEntry.source ?? "") : "";
      let entryHost = "";
      try { entryHost = entrySource ? new URL(entrySource).hostname.replace(/^www\./, "") : ""; } catch { entryHost = ""; }
      const nameSource: QualityInput["name_source"] = email
        ? "registry" // a channel on the graph IS an anchor
        : co.domain && entryHost && (entryHost === co.domain || entryHost.endsWith(`.${co.domain}`))
          ? "company_site"
          : "directory";
      const kept = seen.get(key);
      if (kept) {
        // duplicate graph rows for one person: merge, never shadow — the
        // channel a DUPLICATE holds is the same person's anchor and the same
        // person's pre-spend dedupe evidence (bounty #7 residual: a
        // channel-less first row shadowed the email-bearing one, and the
        // lane re-bought the credit)
        if (!kept.email && email) {
          kept.email = email;
          kept.name_source = nameSource; // the email-bearing row's anchor
        }
        if (!kept.title && (c.title as string | null)) kept.title = c.title as string;
        const src = (c.source as string) ?? "operator_resolve";
        if (!kept.sources.includes(src)) kept.sources.push(src);
        continue;
      }
      const person: CandidatePerson = {
        company: co,
        name: (c.name as string) ?? null,
        title: (c.title as string) ?? null,
        linkedin_url: null,
        email,
        name_source: nameSource,
        sources: [(c.source as string) ?? "operator_resolve"],
      };
      seen.set(key, person);
      people.push(person);
    }
  }
  // Lead Finder, POOLED across domain companies (X38) — each call is a slow
  // vendor round-trip; serially they outlive the route.
  // X46.6(a): a job that outlived its poll window last run is PENDING with
  // its request id persisted on the coverage row — resume the SAME job here
  // instead of re-billing a fresh submission (the 2026-08-11 leak: 10
  // submissions billed, 0 consumed). The NEWEST coverage row per company
  // decides — a later "ok"/"error" supersedes an older pending.
  const domainCompanies = laneCompanies.filter((c) => c.domain);
  const pendingLfJobs = new Map<string, string>();
  if (!opts.resumeVendorBatchId && !opts.resumePeopleBatchId) {
    const { data: lfBatches, error: lfScanErr } = await db
      .from("adjudication_batches")
      .select("coverage")
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: false })
      .limit(10);
    if (lfScanErr) stats.errors.push(`lead-finder resume scan: ${lfScanErr.message} — pending jobs NOT resumed this run (stated, never silent)`);
    const seenCo = new Set<string>();
    for (const b of lfBatches ?? []) {
      for (const c of (b.coverage as { company_id?: string; lead_finder?: string; lead_finder_job_id?: string }[] | null) ?? []) {
        if (!c.company_id || seenCo.has(c.company_id)) continue;
        seenCo.add(c.company_id);
        if (c.lead_finder === "pending" && c.lead_finder_job_id) pendingLfJobs.set(c.company_id, c.lead_finder_job_id);
      }
    }
  }
  const lfByCompany = new Map<string, Awaited<ReturnType<EnrichmentVendor["leadFinder"]>>>();
  const lfOutcome = await pool(domainCompanies, DISCOVER_POOL, async (co) => {
    try {
      return await client.leadFinder({ name: co.name, domain: co.domain! }, { resumeJobId: pendingLfJobs.get(co.id) ?? null });
    } catch (e) {
      // a network/timeout failure is per-company, never a run killer (bounty #4)
      return { status: "error" as const, people: [], note: `lead finder threw: ${(e as Error).message.slice(0, 200)}` };
    }
  });
  lfOutcome.results.forEach((r, i) => {
    if (r.status === "fulfilled") lfByCompany.set(domainCompanies[i].id, r.value);
    else lfByCompany.set(domainCompanies[i].id, { status: "error", people: [], note: `lead finder rejected: ${String(r.reason).slice(0, 200)}` });
  });

  // X42.16(a): the people-search producer, IN PARALLEL with Lead Finder per
  // company (X38 fan-out) — for EVERY lane company, not just domain-holders:
  // Lead Finder indexes LinkedIn-shaped B2B and returns nothing for small
  // Med/Levant family firms — exactly the desk's counterparties; the web
  // half is what finds them. Merge corroborates across sources for free.
  const psByCompany = new Map<string, PeopleSearchOutcome>();
  {
    const psOutcome = await pool(laneCompanies, DISCOVER_POOL, async (co) => {
      try {
        return await (opts.peopleSearchImpl ?? searchPeople)({ name: co.name, domain: co.domain ?? null, country: co.country ?? null });
      } catch (e) {
        return { status: "error", people: [], note: `people search threw: ${(e as Error).message.slice(0, 200)}`, searches: 0, pages_fetched: 0, pdf_skipped: 0, model_calls: 0 } as PeopleSearchOutcome;
      }
    });
    psOutcome.results.forEach((r, i) => {
      if (r.status === "fulfilled") psByCompany.set(laneCompanies[i].id, r.value);
      else psByCompany.set(laneCompanies[i].id, { status: "error", people: [], note: `people search rejected: ${String(r.reason).slice(0, 200)}`, searches: 0, pages_fetched: 0, pdf_skipped: 0, model_calls: 0 });
    });
  }
  // book-first (X42.16c/X42.15d): a found person whose phone/email is
  // already a desk channel LINKS — never re-buys, never re-enters.
  // Channel-keyed lookups, shared by the lane map and the tenant scan.
  const channelMatch = (channelIds: unknown, email: string | null, phoneDigits: string | null): boolean => {
    const ch = (channelIds ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
    return Boolean(
      (email && (ch.email ?? []).some((x) => (typeof x === "string" ? x : x.v).trim().toLowerCase() === email)) ||
      (phoneDigits && (ch.wa ?? []).some((x) => (typeof x === "string" ? x : x.v).replace(/[^\d+]/g, "") === phoneDigits)),
    );
  };
  const graphRowFor = (email: string | null, phoneDigits: string | null) =>
    [...graphByIdentity.values()].find((v) => channelMatch(v.channel_ids, email, phoneDigits)) ?? null;
  let peopleSearchLinked = 0;
  for (const co of laneCompanies) {
    const ps = psByCompany.get(co.id);
    if (!ps) continue;
    if (ps.status === "error") stats.errors.push(`people search ${co.name}: ${ps.note}`);
    stats.model_calls += ps.model_calls;
    // X52.9.5 (X47.C.23): the producer's raw output lands in its OWN staging
    // table with per-person provenance — never parked in/around `leads` (the
    // SaaS-signups table, 0073). This is STAGING, not the book: the
    // confirmation gates below remain the only way into contacts. A staging
    // failure is NAMED in stats.errors, never thrown into the lane.
    if (ps.people.length > 0) {
      const { error: stageErr } = await db.from("people_search_results").insert(
        ps.people.map((p) => ({
          tenant_id: tenantId,
          company_id: co.id,
          company_name: co.name,
          domain: co.domain ?? null,
          person: p,
          provenance: {
            producer: "people_search",
            via: "enrich-pipeline (X42.16)",
            source_url: p.source_url,
            search_note: ps.note,
          },
        })),
      );
      if (stageErr) stats.errors.push(`people_search_results staging ${co.name}: ${stageErr.message}`);
    }
    const kept: typeof ps.people = [];
    for (const p of ps.people) {
      const email = p.email?.trim().toLowerCase() ?? null;
      const phoneDigits = p.phone ? p.phone.replace(/[^\d+]/g, "") : null;
      const held = (email && existingEmails.has(email)) || (phoneDigits && existingPhones.has(phoneDigits));
      if (held) {
        // LINK the found details onto the existing contact (title/name fill),
        // exclude from candidates — the book already holds this person.
        // The held check is TENANT-wide (the dedupe sets), so the link target
        // lookup is too: the stub may sit under another company or none
        // (the campaign_send case), never only in this run's lane companies.
        let targetId: string | null = graphRowFor(email, phoneDigits)?.id ?? null;
        if (!targetId) {
          const { data: candidates } = await db
            .from("contacts")
            .select("id, name, title, channel_ids")
            .eq("tenant_id", tenantId)
            .limit(3000);
          const found = (candidates ?? []).find((c) => channelMatch(c.channel_ids, email, phoneDigits));
          targetId = (found?.id as string) ?? null;
        }
        if (targetId) {
          const { data: cur } = await db.from("contacts").select("name, title").eq("id", targetId).maybeSingle();
          const fill: Record<string, unknown> = {};
          if (cur && !cur.name && p.name) fill.name = p.name;
          if (cur && !cur.title && p.title) fill.title = p.title;
          if (Object.keys(fill).length > 0) {
            await db.from("contacts").update(fill).eq("id", targetId);
          }
        }
        peopleSearchLinked++;
        continue;
      }
      kept.push(p);
    }
    for (const p of kept) {
      const key = personKey(p.name);
      if (!key) continue;
      const existingPerson = people.find((x) => x.company.id === co.id && personKey(x.name) === key);
      if (existingPerson) {
        // X16.2a: two independent sources named the same person — corroborated, free
        if (!existingPerson.sources.includes("people_search")) existingPerson.sources.push("people_search");
        existingPerson.linkedin_url = existingPerson.linkedin_url ?? p.linkedin_url;
        existingPerson.email = existingPerson.email ?? p.email;
        existingPerson.phone = existingPerson.phone ?? p.phone;
        // X46.6(b): the people-search evidence can EARN the anchor the graph
        // row lacked — a name now seen on the company's own site upgrades
        // directory → company_site (never the reverse)
        if (existingPerson.name_source === "directory" && ownSiteHost(co.domain, p.source_url)) {
          existingPerson.name_source = "company_site";
        }
        continue;
      }
      people.push({
        company: co,
        name: p.name,
        title: p.title,
        linkedin_url: p.linkedin_url,
        email: p.email,
        phone: p.phone,
        // X46.6(b): provenance per record — company-site-lifted names carry
        // the R6 anchor; true directory coin-flips still quarantine
        name_source: ownSiteHost(co.domain, p.source_url) ? "company_site" : "directory",
        sources: ["people_search"],
      });
    }
  }
  (stats as unknown as { people_search_linked: number }).people_search_linked = peopleSearchLinked;
  for (const co of laneCompanies) {
    const seen = new Set(people.filter((p) => p.company.id === co.id).map((p) => personKey(p.name)));
    const lf = co.domain
      ? lfByCompany.get(co.id) ?? { status: "error" as const, people: [], note: "no result (pool wiring)" }
      : { status: "skipped_no_domain" as const, people: [], note: "" };
    if (lf.status === "error") stats.errors.push(`lead finder ${co.name}: ${lf.note}`);
    for (const p of lf.people) {
      const key = personKey(p.name);
      if (!key) continue;
      if (seen.has(key)) {
        // MERGE, never replace: two independent sources named the same
        // person — X16.2a two-source-type corroboration earned for free
        const existingPerson = people.find((x) => x.company.id === co.id && personKey(x.name) === key);
        if (existingPerson) {
          if (!existingPerson.sources.includes("lead_finder")) existingPerson.sources.push("lead_finder");
          existingPerson.linkedin_url = existingPerson.linkedin_url ?? p.linkedin_url;
          existingPerson.email = existingPerson.email ?? p.email ?? null;
          existingPerson.phone = existingPerson.phone ?? p.phone ?? null;
          continue;
        }
      }
      seen.add(key);
      people.push({
        company: co,
        name: p.name,
        title: p.title,
        linkedin_url: p.linkedin_url,
        // X46.6(a): the vendor's LeadObject channels ride the same gates as
        // every other source — never around them
        email: p.email ?? null,
        phone: p.phone ?? null,
        name_source: "linkedin",
        sources: ["lead_finder"],
      });
    }
    // X40.12c.2 — coverage per company: a domain with no attempt is a defect;
    // an unavailable endpoint is loud, never a silent zero. X42.16: the
    // people-search lane's result rides the same row (both halves visible).
    const ps = psByCompany.get(co.id);
    stats.coverage.push({
      company_id: co.id, name: co.name, domain: co.domain ?? null,
      lead_finder: lf.status, leads_found: lf.people.length,
      people_after_filter: 0, // set after filtering
      // X46.6(a): a pending job's id IS the resumption token — persisted here
      // so the next run polls the SAME job instead of re-billing a submission
      ...(lf.status === "pending" && lf.jobId ? { lead_finder_job_id: lf.jobId } : {}),
      ...(lf.note ? { note: lf.note } : {}),
      ...(ps ? { people_search: ps.status, people_search_found: ps.people.length, ...(ps.pdf_skipped ? { pdf_skipped: ps.pdf_skipped } : {}) } : {}),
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
    screenError: string | null;
  }
  const submitted: ScreenedPerson[] = [];
  const adjudicationInput: ScreenedPerson[] = [];
  for (const r of screened.results) {
    if (r.status === "rejected") { stats.errors.push(`screen: ${r.reason}`); stats.screen.errors++; continue; }
    const { g, v, error } = r.value;
    if (error) { stats.errors.push(`screen ${g.p.name}: ${error}`); stats.screen.errors++; }
    const sp: ScreenedPerson = { ...g, screen: v, screenError: error };
    adjudicationInput.push(sp);
    // a screen ERROR is NOT a hold — it is not a saving, and the sentinel
    // sees it named as an error, never as a deliberate verdict (bounty #9)
    if (v == null) { /* counted in errors above */ }
    else if (v.verdict === "submit") stats.screen.submit++;
    else if (v.verdict === "hold") stats.screen.hold++;
    else stats.screen.submit_without_domain++;
    if (v && (v.verdict === "submit" || v.verdict === "submit_without_domain")) submitted.push(sp);
  }
  // an errored screen spends NOTHING and is not submitted (fail closed)

  // deterministic rejects also reach the sentinel's INPUT (it sees the whole
  // batch, with verdicts attached) — but never the vendor
  for (const g of gated.filter((x) => x.det.verdict === "reject")) {
    adjudicationInput.push({ ...g, screen: null, screenError: null });
  }

  // ── 4. ENRICH in ONE bulk call — keyed results, never positional ──
  const vendorByPerson = new Map<ScreenedPerson, EnrichResultRecord>();
  try {
    if (opts.resumeVendorBatchId) {
      stats.vendor.batch_id = opts.resumeVendorBatchId;
      stats.vendor.state = "resuming";
      stats.vendor.note = `resuming vendor batch ${opts.resumeVendorBatchId} (no new spend)`;
    } else if (submitted.length > 0) {
      const requests: EnrichRequestRecord[] = submitted.map((sp) => ({
        name: sp.p.name,
        linkedin_url: sp.det.field_rejects.includes("linkedin_url") ? null : sp.p.linkedin_url,
        company_name: sp.p.company.name,
        company_domain: sp.det.field_rejects.includes("company_domain") || sp.screen?.verdict === "submit_without_domain" ? null : (sp.p.company.domain ?? null),
        title: sp.p.title,
        email: sp.p.email,
      }));
      // pre-spend dedupe: a person whose channel is already on the graph is
      // not re-bought (bounty #7 — idempotency is a pre-spend property)
      const fresh = requests.filter((r) => {
        const email = r.email?.trim().toLowerCase();
        return !(email && existingEmails.has(email));
      });
      stats.vendor.submitted = fresh.length;
      if (fresh.length > 0) {
        // X40.12a: the vendor's per-request cap is 100 — chunk beyond it,
        // never silently drop the tail
        const chunk = fresh.slice(0, 100);
        if (fresh.length > 100) {
          stats.errors.push(`${fresh.length} survivors exceed the vendor's 100/request cap — the first 100 go this run, the tail next run`);
        }
        const { batchId, note } = await client.enrichBulk(chunk);
        stats.vendor.batch_id = batchId;
        stats.vendor.note = note + (fresh.length > 100 ? ` (chunked: ${chunk.length}/${fresh.length})` : "");
      } else {
        stats.vendor.note = "every survivor already has a channel on the graph — zero new spend (idempotent)";
      }
    }
    if (stats.vendor.batch_id) {
      let poll = await client.pollBatch(stats.vendor.batch_id);
      let attempts = opts.pollAttempts ?? 2;
      while (poll.state === "pending" && --attempts > 0) {
        await new Promise((r) => setTimeout(r, opts.pollDelayMs ?? 1000));
        poll = await client.pollBatch(stats.vendor.batch_id!);
      }      if (poll.state !== "done") {
        // X40.12c.5 — never recorded as a zero result: the row carries the
        // state and the resume id, and nothing is ingested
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
          note: `vendor batch ${stats.vendor.batch_id} ${stats.vendor.state} — resume with resume_batch_id; NOT a zero result`,
        }).select("id").single();
        if (pErr) stats.errors.push(`batch row (pending): ${pErr.message}`);
        return { ...stats, batch_id: (pendingBatch?.id as string) ?? null, state: stats.vendor.state };
      }
      stats.vendor.state = "done";
      stats.vendor.enriched = poll.results.filter((r) => r.enriched).length;
      // key results to people by their self-describing input — NEVER by array
      // position (bounty #1: a reordered or partial batch miskeys channels)
      const byKey = new Map<string, EnrichResultRecord>();
      for (const r of poll.results) {
        const ks = resultKeys(r.input ?? {});
        if (ks.length === 0) stats.vendor.unmatched_results++;
        for (const k of ks) byKey.set(k, r);
      }
      let matched = 0;
      for (const sp of submitted) {
        const ks = resultKeys({ name: sp.p.name, linkedin_url: sp.det.field_rejects.includes("linkedin_url") ? null : sp.p.linkedin_url, company_name: sp.p.company.name, company_domain: sp.p.company.domain });
        const r = ks.map((k) => byKey.get(k)).find((x) => x != null);
        if (r) { vendorByPerson.set(sp, r); matched++; }
      }
      // loud accounting in BOTH directions: vendor rows nobody claimed AND
      // submitted people the vendor never answered (a partial batch drops a
      // person — that is data-quality signal, never silent)
      stats.vendor.unmatched_results += Math.max(0, poll.results.length - matched);
      stats.vendor.unanswered_people = submitted.length - matched;
      if (opts.resumeVendorBatchId) {
        // the resumed batch ingested N results — the row must report what it
        // consumed, not "0 submitted" (verify NEW-3; the spend happened in
        // the ORIGINAL run, the note says so)
        stats.vendor.submitted = matched;
        stats.vendor.note += ` · ${matched} result(s) consumed from the resumed batch — the spend is on the original run's row`;
      }
    }
  } catch (e) {
    // bounty #4: a vendor exception is a batch outcome with a row — never a
    // bare 500 with the spend unrecorded and the batch id orphaned
    return failBatch("failed", `vendor exception: ${(e as Error).message.slice(0, 300)} (batch id: ${stats.vendor.batch_id ?? "none"})`);
  }

  // post-vendor: the deterministic gate re-fires on the VENDOR's data — its
  // company identity (R9/R10) AND its returned channels (bounty #2: a learned
  // class cannot re-enter through the vendor's own email)
  const finalInput: (ScreenedPerson & { vendor: EnrichResultRecord | null; det2: ReturnType<typeof deterministicGate> | null })[] = resumed
    ? resumed.records.map((r) => ({
        p: {
          company: r.person.company,
          name: r.person.name,
          title: r.person.title,
          linkedin_url: r.person.linkedin_url,
          email: r.person.email,
          phone: r.person.phone,
          name_source: r.person.name_source,
          sources: r.person.sources,
        },
        qi: r.qi,
        det: r.det,
        screen: r.screen,
        screenError: r.screen_error,
        vendor: r.vendor as EnrichResultRecord | null,
        det2: r.det2,
      }))
    : adjudicationInput.map((sp) => {
        const v = vendorByPerson.get(sp) ?? null;
        if (!v) return { ...sp, vendor: null, det2: null };
        const det2 = deterministicGate({
          ...sp.qi,
          email: v.email ?? sp.qi.email,
          vendor_company_name: v.vendor_company_name ?? null,
          vendor_company_industry: v.vendor_company_industry ?? null,
        });
        return { ...sp, vendor: v, det2 };
      });
  if (resumed) {
    // the resumed batch's stats re-derive from the persisted verdicts — this
    // run's row reports what IT adjudicated, the spend stays on the original
    for (const sp of finalInput) {
      stats.deterministic[sp.det.verdict === "pass" ? "pass" : sp.det.verdict === "reject" ? "reject" : "quarantine"]++;
      if (sp.det.verdict === "reject") stats.screen.skipped_deterministic_reject++;
      else if (sp.screenError) stats.screen.errors++;
      else if (sp.screen?.verdict === "submit") stats.screen.submit++;
      else if (sp.screen?.verdict === "hold") stats.screen.hold++;
      else if (sp.screen?.verdict === "submit_without_domain") stats.screen.submit_without_domain++;
      if (sp.vendor?.enriched) stats.vendor.enriched++;
    }
  }

  // ── X40.11 — the K3 sentinel over the whole batch, once — and it SEES the
  // vendor's channels (bounty #2: the sentinel was structurally blind to them)
  const k3Records: AdjudicationRecord[] = finalInput.map((sp, i) => ({
    idx: i,
    record: {
      ...sp.qi,
      email: sp.vendor?.email ?? sp.qi.email,
      vendor_company_name: sp.vendor?.vendor_company_name ?? null,
      vendor_company_industry: sp.vendor?.vendor_company_industry ?? null,
    },
    provenance: { sources: sp.p.sources, name_source: sp.qi.name_source ?? null, domain_source: sp.qi.domain_source ?? null },
    deterministic: sp.det2
      ? {
          ...sp.det2,
          verdict: sp.det2.verdict === "reject" ? "reject" : sp.det.verdict,
          reasons: [...sp.det.reasons, ...sp.det2.reasons.filter((r) => /^(R0|R1|R3|R4|R9|R10)/.test(r) && !sp.det.reasons.includes(r))],
        }
      : sp.det,
    screen: sp.screenError
      ? { verdict: "hold", reason: `screen ERROR (the gate never ran): ${sp.screenError.slice(0, 150)}`, modelId: "error" }
      : sp.screen,
  }));
  // X46.6(c): a K3 failure used to DROP the found people ("nothing ingested"
  // and the next run re-discovered them from scratch). Now the whole found
  // set — person, gate verdicts, screen, vendor answer — persists on a
  // k3_pending batch row, and resume_people_batch_id re-runs ADJUDICATION
  // ONLY. The vendor_batch_id resume cannot cover this: it is null when
  // nothing was ever submitted.
  const persistPeopleBatch = async (note: string) => {
    const payload = {
      version: 1,
      saved_at: new Date().toISOString(),
      reason: note,
      records: finalInput.map((sp): PersistedPeopleRecord => ({
        person: {
          company: sp.p.company,
          name: sp.p.name,
          title: sp.p.title,
          linkedin_url: sp.p.linkedin_url,
          email: sp.p.email,
          phone: sp.p.phone ?? null,
          name_source: sp.p.name_source,
          sources: sp.p.sources,
        },
        qi: sp.qi,
        det: sp.det,
        det2: sp.det2,
        screen: sp.screen,
        screen_error: sp.screenError,
        vendor: sp.vendor
          ? {
              input: sp.vendor.input,
              enriched: sp.vendor.enriched,
              email: sp.vendor.email ?? null,
              phone: sp.vendor.phone ?? null,
              vendor_company_name: sp.vendor.vendor_company_name ?? null,
              vendor_company_industry: sp.vendor.vendor_company_industry ?? null,
            }
          : null,
      })),
    };
    const { data: pb, error: pbErr } = await db.from("adjudication_batches").insert({
      tenant_id: tenantId,
      state: "k3_pending",
      coverage: stats.coverage,
      spend: {
        requests_screened_out: stats.screen.hold + stats.screen.skipped_deterministic_reject,
        requests_submitted: stats.vendor.submitted,
        vendor_batch_id: stats.vendor.batch_id,
        note: stats.vendor.note,
      },
      stats: { deterministic: stats.deterministic, screen: stats.screen, role_drops: stats.role_drops.length, model_calls: stats.model_calls },
      people_batch: payload,
      note: `${note} — the found people are PERSISTED on this row (people_batch); resume with resume_people_batch_id = this row's id: adjudication re-runs over the SAME set, no re-discovery, no re-spend (X46.6c)`,
    }).select("id").single();
    if (pbErr) {
      stats.errors.push(`people-batch persist: ${pbErr.message} — K3 failed AND the resumption row did not land; the work IS dropped, stated loudly`);
      return { ...stats, batch_id: null, state: "trail_failed" };
    }
    return { ...stats, batch_id: pb.id as string, state: "k3_pending" };
  };
  let k3 = { verdicts: [] as { idx: number; verdict: "accept" | "quarantine" | "reject"; reason: string; proposed_rule: string | null }[], batchNote: null as string | null, modelId: "none" };
  if (k3Records.length > 0) {
    try {
      k3 = await adjudicate(k3Records);
      stats.model_calls++;
    } catch (e) {
      stats.errors.push(`k3 adjudication: ${(e as Error).message} — the batch is NOT ingested unadjudicated (X40.11f.2); the found people persist and adjudication resumes next run (X46.6c)`);
      return persistPeopleBatch(`K3 adjudication failed: ${(e as Error).message.slice(0, 300)} — nothing ingested`);
    }
  }
  const k3ByIdx = new Map(k3.verdicts.map((v) => [v.idx, v]));
  finalInput.forEach((sp, i) => {
    const v = k3ByIdx.get(i);
    if (!v) { stats.k3.missing_verdicts++; return; }
    // verdicts on deterministic rejects are advisory-only (code owns those
    // classes) — counting them as accepts would overstate the panel (bounty #10)
    if (sp.det.verdict === "reject" || sp.det2?.verdict === "reject") return;
    stats.k3[v.verdict === "accept" ? "accept" : v.verdict === "reject" ? "reject" : "quarantine"]++;
  });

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
      const { error: uErr } = await db.from("rule_review_queue").update({
        proposed_count: count,
        escalated: count >= 2 && existing.status === "pending", // proposed twice undecided → escalated (X40.11c)
        last_proposed_at: new Date().toISOString(),
      }).eq("id", existing.id);
      if (uErr) stats.errors.push(`ratchet update: ${uErr.message}`);
    } else {
      const { error: iErr } = await db.from("rule_review_queue").insert({
        tenant_id: tenantId,
        rule_text: v.proposed_rule,
        seed_case: { record: seed?.record ?? null, reason: v.reason },
        status: "pending",
        proposed_count: 1, // explicit — the re-proposal path reads it back
      });
      if (iErr) stats.errors.push(`ratchet insert: ${iErr.message}`);
    }
    stats.rules_proposed++;
  }

  // ── ingest: accepted records land as contacts, tier from PROVENANCE only ──
  const recordRows: Record<string, unknown>[] = [];
  for (const [i, sp] of finalInput.entries()) {
    const v = k3ByIdx.get(i);
    const vendorRow = sp.vendor;
    let final: string;
    let contactId: string | null = null;
    // a deterministic reject is FINAL (pre- or post-vendor) — the sentinel
    // cannot override code's own classes, and a missing verdict is never an accept
    if (sp.det.verdict === "reject" || sp.det2?.verdict === "reject") final = "rejected";
    else if (!v) final = "quarantined"; // X40.11f.2: no record ingested without a verdict
    else if (v.verdict === "reject") final = "rejected";
    else if (v.verdict === "quarantine") final = "quarantined";
    else {
      const email = vendorRow?.email ?? sp.p.email;
      // X40.12aa — phones land E.164-normalized with their classification, or
      // not at all; a fixed line is a switchboard, never a WhatsApp route.
      // X42.16: a people_search record's own phone flows the same path.
      const phoneSource = vendorRow?.phone ?? sp.p.phone ?? null;
      // X48.1: the loose-parse front end — split multi-number strings, strip
      // edge junk, inherit a sibling's region. The FIRST valid candidate wins
      // (this lane stores a single value); the strict core's wall stands —
      // the unparseable is never stored as-found, and null country is no
      // longer a US guess.
      const phoneCand = phoneSource ? parsePhoneCandidates(phoneSource, sp.p.company.country ?? null) : null;
      if (phoneCand) stats.phone_region_unknown += phoneCand.region_unknown;
      const parsedPhone = phoneCand?.candidates[0] ?? null;
      const phone = parsedPhone?.e164 ?? null;
      if (phoneSource && !parsedPhone) {
        stats.errors.push(`unparseable phone for ${sp.p.name}: "${phoneSource}" — not stored (X40.12aa)`);
      }
      const identity = `${sp.p.company.id}|${personKey(sp.p.name)}`;
      const graphRow = graphByIdentity.get(identity);
      if (graphRow) {
        // the person is already on the graph — a NEW channel MERGES into
        // their row (X24.1: provenance survives merge; never a second row
        // for the same person, verify NEW-2); nothing new → duplicate
        const ch = (graphRow.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
        const haveEmails = new Set((ch.email ?? []).map((x) => (typeof x === "string" ? x : x.v).trim().toLowerCase()));
        const havePhones = new Set((ch.wa ?? []).map((x) => (typeof x === "string" ? x : x.v).replace(/[^\d+]/g, "")));
        const newEmail = email && !haveEmails.has(email.trim().toLowerCase()) ? email : null;
        const newPhone = phone && !havePhones.has(phone.replace(/[^\d+]/g, "")) ? phone : null;
        const linkedinNote = sp.p.linkedin_url && !(ch as { li?: unknown[] }).li?.length ? sp.p.linkedin_url : null;
        if (!newEmail && !newPhone && !linkedinNote) {
          final = "ingested_duplicate";
          contactId = graphRow.id;
        } else {
          // X48 species 4: the channel append rides the ONE union writer —
          // canonical entries, deduped on the E.164/lowercase key
          const channelSource = sp.p.sources.join("+");
          const u = unionChannelEntries(graphRow.channel_ids as never, {
            email: newEmail ? [canonicalChannelEntry(newEmail, channelSource, { status: "unknown" })] : [],
            wa: newPhone ? [canonicalChannelEntry(newPhone, channelSource, { status: "unknown", ...(parsedPhone ? { type: parsedPhone.type, whatsapp_capable: parsedPhone.whatsapp_capable } : {}) })] : [],
          });
          const { error: mErr } = await db.from("contacts").update({
            ...(u.added > 0 ? { channel_ids: u.ids } : {}),
            // the anchor rides evidence — appended, never overwriting what the row knows
            ...(linkedinNote ? { confirmation_evidence: { linkedin_url: linkedinNote, merged_by: "enrichment_lane" } } : {}),
          }).eq("id", graphRow.id);
          if (mErr) {
            stats.errors.push(`channel merge ${sp.p.name}: ${mErr.message}`);
            final = "error";
          } else {
            final = "merged_channel";
            contactId = graphRow.id;
            stats.ingested++;
            if (newEmail) existingEmails.add(newEmail.trim().toLowerCase());
            if (newPhone) existingPhones.add(newPhone.replace(/[^\d+]/g, ""));
          }
        }
      } else if (!email && !phone && !sp.p.linkedin_url) {
        // bounty #8: a channel-less contact is never written — held, named
        final = "held_no_channel";
        stats.held_no_channel++;
      } else {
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
              email: email ? [canonicalChannelEntry(email, sp.p.sources.join("+"), { status: "unknown" })] : [],
              wa: phone ? [canonicalChannelEntry(phone, sp.p.sources.join("+"), { status: "unknown", ...(parsedPhone ? { type: parsedPhone.type, whatsapp_capable: parsedPhone.whatsapp_capable } : {}) })] : [],
              tg: [],
            },
            sanctions_status: "unknown",
            source: "enrichment_lane",
            // X40.11d by construction: NO confirmation tier from a verdict —
            // the record is exactly what its provenance supports, never more
            confirmation_tier: null,
            confirmed_by_user: false,
            confirmation_evidence: {
              linkedin_url: sp.p.linkedin_url,
              sources: sp.p.sources,
              ...(sp.det2?.demote_domain_unverified ? { domain_unverified: true } : {}),
              reasons: sp.det.reasons,
            },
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
    }
    recordRows.push({
      tenant_id: tenantId,
      record: k3Records[i].record,
      provenance: { sources: sp.p.sources },
      deterministic: k3Records[i].deterministic,
      screen: sp.screen ? { verdict: sp.screen.verdict, reason: sp.screen.reason, model_id: sp.screen.modelId } : (sp.screenError ? { verdict: "error", reason: sp.screenError.slice(0, 200) } : null),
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
      held_no_channel: stats.held_no_channel,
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
