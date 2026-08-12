/**
 * The enrichment vendor client (X40.12a — mechanics measured live 2026-08-04):
 *
 *   Enrichment  POST {base}/api/v2/async with a `data[]` array (≤100/request);
 *               poll GET {base}/api/v2/async/{id} until terminated. The
 *               enrichment flags are REQUIRED TOP-LEVEL booleans
 *               (enrich_email_address / enrich_phone_number are siblings of
 *               data, NOT per-contact fields — nested they are silently
 *               ignored: the job runs, bills, and returns zero phones with no
 *               error). data[] accepts ONLY first_name, last_name, company /
 *               company_domain, linkedin_url, custom_fields — anything else is
 *               silently dropped. Results return in submission order.
 *   Lead Finder async too: POST {base}/api/v2/lead_finder/async with filters
 *               nested include/exclude INSIDE each field
 *               ({"filters":{"company":{"include":[domain]},"lead_job_title":
 *               {"include":["chartering"]}}); poll .../lead_finder/async/{id}.
 *               (The 2026-08-03 "no public endpoint" finding was wrong paths.)
 *               X46.6(a): the poll answer's rows are `leads[]` with
 *               `contact_*` fields and the id rides `request_id` — verified
 *               against the live OpenAPI 2026-08-12 after 10/10 jobs "never
 *               terminated" while a direct call returned terminated + leads.
 *
 * The two traps are implemented, not documented:
 *  - the API sits behind Cloudflare and rejects a bare client with
 *    403 error 1010 — a browser User-Agent rides every call;
 *  - enrichment is ASYNCHRONOUS and can run well over an hour for a 59-row
 *    batch — a poll that has not terminated is NEVER a zero result
 *    (X40.12c.5).
 */

export interface EnrichRequestRecord {
  name?: string | null;
  linkedin_url?: string | null;
  company_name?: string | null;
  company_domain?: string | null;
  title?: string | null;
  email?: string | null;
}

/** The wire shape: ONLY these fields reach data[] (X40.12a — anything else is
 *  silently dropped). The name splits; the title rides custom_fields. */
export function toVendorRecord(r: EnrichRequestRecord): Record<string, unknown> {
  const nameParts = (r.name ?? "").trim().split(/\s+/).filter(Boolean);
  const out: Record<string, unknown> = {
    ...(nameParts.length ? { first_name: nameParts[0], last_name: nameParts.slice(1).join(" ") || undefined } : {}),
    ...(r.linkedin_url ? { linkedin_url: r.linkedin_url } : {}),
    ...(r.company_domain ? { company_domain: r.company_domain } : r.company_name ? { company: r.company_name } : {}),
    ...(r.title ? { custom_fields: { title: r.title } } : {}),
  };
  // strip undefined values (the vendor's parser is brittle about them)
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export interface EnrichResultRecord {
  input: EnrichRequestRecord;
  enriched: boolean;
  email?: string | null;
  phone?: string | null;
  /** the vendor's returned company identity (the case-9/10 gates read it) */
  vendor_company_name?: string | null;
  vendor_company_industry?: string | null;
  raw?: unknown;
}

export interface LeadFinderPerson {
  name: string | null;
  title: string | null;
  linkedin_url: string | null;
  /** X46.6(a): the vendor's LeadObject carries channels directly
   *  (contact_email_address / contact_phone_number) — they flow through the
   *  same gates as a people_search channel, never around them. */
  email?: string | null;
  phone?: string | null;
}

export interface LeadFinderOutcome {
  status: "ok" | "pending" | "unavailable" | "error";
  people: LeadFinderPerson[];
  note: string;
  /** X46.6(a): the vendor's request id. On a `pending` outcome this IS the
   *  resumption token — the next run polls the SAME job, it never re-submits
   *  (a lost id re-bills the discovery every run: the 2026-08-11 leak, 10
   *  submissions billed, zero consumed). */
  jobId?: string | null;
}

export interface LeadFinderOpts {
  /** poll an EXISTING job instead of submitting a new one (X46.6(a) resume —
   *  no new spend). A 404/406 on the resumed id falls through to a fresh
   *  submit, named in the note: the vendor forgot the job, the lane recovers. */
  resumeJobId?: string | null;
  /** in-run poll window. Defaults below; tests inject tiny delays. */
  pollAttempts?: number;
  pollDelayMs?: number;
}

/** The pipeline's vendor surface — structural, so tests inject a fake
 *  without fighting the class's private members. */
export interface EnrichmentVendor {
  leadFinder(company: { name: string; domain: string }, opts?: LeadFinderOpts): Promise<LeadFinderOutcome>;
  enrichBulk(records: EnrichRequestRecord[]): Promise<{ batchId: string; note: string }>;
  pollBatch(batchId: string): Promise<{
    state: "pending" | "done" | "failed";
    results: EnrichResultRecord[];
    note: string;
  }>;
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** X46.6(a): the Lead Finder in-run poll window — its OWN constants. The old
 *  4 × 800 ms·attempt ≈ 8 s window never saw a job terminate (the route's
 *  poll_attempts never reached this method, which is why raising it 6 → 20
 *  changed nothing live). 6 polls at a capped 1.5 s·attempt backoff ≈ 22 s;
 *  a job that outlives the window returns `pending` with its id — persisted
 *  and resumed, never re-billed. */
const LF_POLL_ATTEMPTS = 6;
const LF_POLL_DELAY_MS = 1500;
const LF_POLL_DELAY_CAP_MS = 8000;

export class EnrichmentNotConfigured extends Error {
  constructor() {
    super("BETTERCONTACT_API_KEY not configured — the enrichment vendor lane is off (documented, not hidden)");
    this.name = "EnrichmentNotConfigured";
  }
}

const str = (x: unknown): string | null => (typeof x === "string" && x.trim() !== "" ? x.trim() : null);

export class BetterContactClient implements EnrichmentVendor {
  private key: string;
  private base: string;
  private doFetch: typeof fetch;

  constructor(opts: { apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    const key = opts.apiKey ?? process.env.BETTERCONTACT_API_KEY;
    if (!key) throw new EnrichmentNotConfigured();
    this.key = key;
    this.base = (opts.baseUrl ?? process.env.BETTERCONTACT_BASE_URL ?? "https://app.bettercontact.rocks").replace(/\/$/, "");
    this.doFetch = opts.fetchImpl ?? fetch;
  }

  private async call(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    const res = await this.doFetch(`${this.base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // The vendor's OpenAPI declares exactly one scheme (verified against
        // doc.bettercontact.rocks/api-reference/openapi.json, 2026-08-06):
        //   securitySchemes.apiKey = {type: apiKey, in: header, name: X-API-Key}
        // A `Bearer` header is NOT that scheme — it was sent for months and
        // every call arrived unauthenticated, surfacing as a Lead Finder 401
        // that read like a dead key while the account was healthy (987 credits
        // at the time of diagnosis). The account was never the problem.
        "x-api-key": this.key,
        // the Cloudflare 1010 trap: a bare client is rejected — browser UA always
        "user-agent": BROWSER_UA,
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = { _raw: text.slice(0, 500) }; }
    return { status: res.status, body };
  }

  /**
   * Lead Finder is ASYNC too (X40.12a, measured 2026-08-04): POST
   * /api/v2/lead_finder/async with filters nested include/exclude INSIDE
   * each field; poll the id. A 404 is still a loud unavailable, never a
   * silent zero.
   *
   * X46.6(a) — the submit/poll handshake, re-verified against the vendor's
   * live OpenAPI (doc.bettercontact.rocks/api-reference/openapi.json,
   * 2026-08-12) after 10/10 jobs "never terminated" live while the same
   * domain called directly returned terminated + 10 leads in one call:
   *
   *  - the submit answers 201 with the id in `request_id` (the legacy
   *    id/job_id aliases stay — a re-ordered spec never re-breaks the lane);
   *  - the poll's result rows live in `leads[]` (LeadFinderResult), with
   *    person fields `contact_full_name` / `contact_job_title` /
   *    `contact_linkedin_profile_url` / `contact_email_address` /
   *    `contact_phone_number`. The lane read data/people/contacts and
   *    name/title/linkedin_url — a terminated job parsed as ZERO people
   *    (the silent-zero class X40.12c.5 exists against);
   *  - the in-run window was 4 polls ≈ 8 s, and the route's poll_attempts
   *    never reached this method — raising it 6 → 20 changed nothing for
   *    exactly that reason. The window is now its own named constant, and a
   *    job that outlives it is PENDING with its request id persisted —
   *    resumed next run, never re-billed (the open-poll leak).
   */
  async leadFinder(company: { name: string; domain: string }, opts: LeadFinderOpts = {}): Promise<LeadFinderOutcome> {
    let notePrefix = "";
    const submitFresh = async (): Promise<{ jobId: string } | { outcome: LeadFinderOutcome }> => {
      const submit = await this.call("/api/v2/lead_finder/async", {
        method: "POST",
        body: JSON.stringify({
          filters: {
            company: { include: [company.domain] },
            lead_job_title: { include: ["chartering", "operations", "commercial", "freight", "post fixture"] },
          },
          limit: 30,
        }),
      });
      if (submit.status === 404) {
        return {
          outcome: {
            status: "unavailable",
            people: [],
            note: `Lead Finder 404 at /api/v2/lead_finder/async — the measured path rejected it; check the vendor's OpenAPI spec (doc.bettercontact.rocks/api-reference/openapi.json). Loud, never a silent zero`,
          },
        };
      }
      if (submit.status === 401 || submit.status === 403) {
        return { outcome: { status: "error", people: [], note: `Lead Finder auth/Cloudflare ${submit.status} — key or UA rejected` } };
      }
      if (submit.status >= 400) {
        return { outcome: { status: "error", people: [], note: `Lead Finder ${submit.status}: ${JSON.stringify(submit.body).slice(0, 200)}` } };
      }
      const sb = submit.body as Record<string, unknown>;
      // X46.6(a): `request_id` is the spec'd field (201 {success, message,
      // request_id}); the aliases stay as drift armor.
      const id = str(sb?.request_id) ?? str(sb?.id) ?? str(sb?.job_id);
      if (!id) {
        return { outcome: { status: "error", people: [], note: `Lead Finder: no job id in response (${JSON.stringify(submit.body).slice(0, 150)})` } };
      }
      return { jobId: id };
    };

    let jobId: string;
    if (opts.resumeJobId) {
      jobId = opts.resumeJobId;
      notePrefix = `resuming job ${jobId} (no new spend)`;
    } else {
      const s = await submitFresh();
      if ("outcome" in s) return s.outcome;
      jobId = s.jobId;
    }
    // poll the async job — same never-a-zero rule as enrichment
    const attempts = Math.max(1, opts.pollAttempts ?? LF_POLL_ATTEMPTS);
    const base = opts.pollDelayMs ?? LF_POLL_DELAY_MS;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await new Promise((r) => setTimeout(r, Math.min(base * (attempt + 1), LF_POLL_DELAY_CAP_MS)));
      const { status, body } = await this.call(`/api/v2/lead_finder/async/${encodeURIComponent(jobId)}`, { method: "GET" });
      // a resumed job the vendor forgot (404/406) falls through to ONE fresh
      // submit — the spend was already lost at the vendor; the recovery is named
      if ((status === 404 || status === 406) && opts.resumeJobId && attempt === 0) {
        notePrefix = `resumed job ${jobId} unknown to the vendor (${status}) — submitted fresh`;
        const s = await submitFresh();
        if ("outcome" in s) return { ...s.outcome, note: `${notePrefix} · ${s.outcome.note}` };
        jobId = s.jobId;
        continue;
      }
      if (status === 404 || status === 406) return { status: "error", people: [], jobId, note: `${notePrefix ? `${notePrefix} · ` : ""}Lead Finder job ${jobId} ${status} — the vendor lost the job; NOT a zero result` };
      if (status >= 400) return { status: "error", people: [], jobId, note: `Lead Finder poll ${status}` };
      const b = body as Record<string, unknown>;
      const stateText = `${str(b?.status) ?? str(b?.state) ?? ""}`.toLowerCase();
      if (["failed", "error", "cancelled", "canceled"].includes(stateText)) {
        return { status: "error", people: [], jobId, note: `Lead Finder job ${jobId} vendor-failed ("${stateText}")` };
      }
      // X46.6(a): `leads` is the spec'd rows field (LeadFinderResult); the
      // data/people/contacts aliases stay as drift armor.
      const rows = (Array.isArray(b?.leads) ? b.leads : Array.isArray(b?.data) ? b.data : Array.isArray(b?.people) ? b.people : Array.isArray(b?.contacts) ? b.contacts : null) as Record<string, unknown>[] | null;
      const done = ["done", "complete", "completed", "finished", "success", "terminated"].includes(stateText) || (rows != null && !["pending", "running", "processing", "queued", "in_progress", "started", "initiated"].includes(stateText));
      if (!done) continue;
      const leadsFound = (b?.summary as Record<string, unknown> | undefined)?.leads_found;
      return {
        status: "ok",
        jobId,
        people: (rows ?? []).map((r) => ({
          name: str(r.contact_full_name) ?? str(r.name) ?? str(r.full_name) ?? ([str(r.contact_first_name) ?? str(r.first_name), str(r.contact_last_name) ?? str(r.last_name)].filter(Boolean).join(" ") || null),
          title: str(r.contact_job_title) ?? str(r.title) ?? str(r.job_title) ?? str(r.lead_job_title) ?? str(r.position),
          linkedin_url: str(r.contact_linkedin_profile_url) ?? str(r.linkedin_url) ?? str(r.linkedin) ?? str(r.profile_url),
          email: str(r.contact_email_address) ?? str(r.email),
          phone: str(r.contact_phone_number) ?? str(r.phone) ?? str(r.phone_number) ?? str(r.mobile),
        })).filter((p) => p.name),
        note: `${notePrefix ? `${notePrefix} · ` : ""}${(rows ?? []).length} people from Lead Finder for ${company.domain}${typeof leadsFound === "number" ? ` (vendor summary.leads_found: ${leadsFound})` : ""}`,
      };
    }
    // X46.6(a): NEVER an open poll — the job id rides back so the lane
    // persists it and the next run resumes the SAME job instead of re-billing.
    return {
      status: "pending",
      people: [],
      jobId,
      note: `${notePrefix ? `${notePrefix} · ` : ""}Lead Finder job ${jobId} did not terminate in the poll window — NOT a zero result; the id is persisted and the next run polls the SAME job (never re-billed)`,
    };
  }

  /** One bulk call for the survivors (X40.12.4 — per-record submission is a
   *  defect). The enrichment flags are REQUIRED TOP-LEVEL booleans — nested
   *  per-contact they are silently ignored and the job bills zero phones
   *  with no error (measured 2026-08-04). */
  async enrichBulk(records: EnrichRequestRecord[]): Promise<{ batchId: string; note: string }> {
    if (records.length === 0) throw new Error("enrichBulk called with zero records — a bug, not a batch");
    if (records.length > 100) throw new Error("enrichBulk over 100 records — the vendor's per-request cap; chunk upstream");
    const { status, body } = await this.call("/api/v2/async", {
      method: "POST",
      body: JSON.stringify({
        data: records.map(toVendorRecord),
        enrich_email_address: true,
        enrich_phone_number: true,
      }),
    });
    if (status >= 400) throw new Error(`enrichBulk ${status}: ${JSON.stringify(body).slice(0, 200)}`);
    const b = body as Record<string, unknown>;
    const id = str(b?.id) ?? str(b?.job_id) ?? str(b?.request_id) ?? str(b?.batch_id);
    if (!id) throw new Error(`enrichBulk: no batch id in response (${JSON.stringify(body).slice(0, 200)})`);
    return { batchId: id, note: `${records.length} records in ONE async batch (${id})` };
  }

  /**
   * Poll a batch. A non-terminated response is state "pending" with the note
   * — the lane records it as vendor_pending and tries again later; it is
   * NEVER recorded as a zero result (X40.12a: the batch can run over an hour).
   */
  async pollBatch(batchId: string): Promise<{
    state: "pending" | "done" | "failed";
    results: EnrichResultRecord[];
    note: string;
  }> {
    const { status, body } = await this.call(`/api/v2/async/${encodeURIComponent(batchId)}`, { method: "GET" });
    if (status === 404) return { state: "failed", results: [], note: `batch ${batchId} 404 — unknown to the vendor` };
    if (status >= 400) return { state: "failed", results: [], note: `poll ${batchId} ${status}: ${JSON.stringify(body).slice(0, 200)}` };
    const b = body as Record<string, unknown>;
    const stateText = `${str(b?.status) ?? str(b?.state) ?? ""}`.toLowerCase();
    // a vendor-side FAILURE is its own state, never a done (bounty: "failed"
    // with a data array read as a complete batch — the silent-zero sibling
    // of the class X40.12c.5 exists to kill)
    if (["failed", "error", "cancelled", "canceled", "expired"].includes(stateText)) {
      return { state: "failed", results: [], note: `batch ${batchId} vendor-failed ("${stateText}") — not a result set` };
    }
    const rows = (Array.isArray(b?.data) ? b.data : Array.isArray(b?.results) ? b.results : null) as Record<string, unknown>[] | null;
    const done = ["done", "complete", "completed", "finished", "success", "terminated"].includes(stateText) || (rows != null && !["pending", "running", "processing", "queued", "in_progress", "started", "initiated"].includes(stateText));
    if (!done) {
      return {
        state: "pending",
        results: [],
        note: `batch ${batchId} not terminated (vendor status "${stateText || "unknown"}") — a slow poll is NOT an empty result (X40.12c.5); the lane retries, it never records a zero`,
      };
    }
    const results = (rows ?? []).map((r) => ({
      input: (r.input ?? r.request ?? {}) as EnrichRequestRecord,
      enriched: r.enriched === true || r.status === "enriched" || str(r.email) != null,
      email: str(r.email),
      phone: str(r.phone) ?? str(r.phone_number) ?? str(r.mobile),
      vendor_company_name: str(r.company_name) ?? str((r.company as Record<string, unknown> | undefined)?.name),
      vendor_company_industry: str(r.company_industry) ?? str((r.company as Record<string, unknown> | undefined)?.industry),
      raw: r,
    }));
    return { state: "done", results, note: `batch ${batchId} done: ${results.length} result row(s), ${results.filter((x) => x.enriched).length} enriched` };
  }
}
