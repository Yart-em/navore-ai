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
}

/** The pipeline's vendor surface — structural, so tests inject a fake
 *  without fighting the class's private members. */
export interface EnrichmentVendor {
  leadFinder(company: { name: string; domain: string }): Promise<{
    status: "ok" | "unavailable" | "error";
    people: LeadFinderPerson[];
    note: string;
  }>;
  enrichBulk(records: EnrichRequestRecord[]): Promise<{ batchId: string; note: string }>;
  pollBatch(batchId: string): Promise<{
    state: "pending" | "done" | "failed";
    results: EnrichResultRecord[];
    note: string;
  }>;
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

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

  /** Lead Finder is ASYNC too (X40.12a, measured 2026-08-04): POST
   *  /api/v2/lead_finder/async with filters nested include/exclude INSIDE
   *  each field; poll the id. A 404 is still a loud unavailable, never a
   *  silent zero. */
  async leadFinder(company: { name: string; domain: string }): Promise<{
    status: "ok" | "unavailable" | "error";
    people: LeadFinderPerson[];
    note: string;
  }> {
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
        status: "unavailable",
        people: [],
        note: `Lead Finder 404 at /api/v2/lead_finder/async — the measured path rejected it; check the vendor's OpenAPI spec (doc.bettercontact.rocks/api-reference/openapi.json). Loud, never a silent zero`,
      };
    }
    if (submit.status === 401 || submit.status === 403) {
      return { status: "error", people: [], note: `Lead Finder auth/Cloudflare ${submit.status} — key or UA rejected` };
    }
    if (submit.status >= 400) {
      return { status: "error", people: [], note: `Lead Finder ${submit.status}: ${JSON.stringify(submit.body).slice(0, 200)}` };
    }
    const sb = submit.body as Record<string, unknown>;
    const jobId = str(sb?.id) ?? str(sb?.job_id) ?? str(sb?.request_id);
    if (!jobId) {
      return { status: "error", people: [], note: `Lead Finder: no job id in response (${JSON.stringify(submit.body).slice(0, 150)})` };
    }
    // poll the async job — same never-a-zero rule as enrichment
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      const { status, body } = await this.call(`/api/v2/lead_finder/async/${encodeURIComponent(jobId)}`, { method: "GET" });
      if (status === 404) return { status: "error", people: [], note: `Lead Finder job ${jobId} 404` };
      if (status >= 400) return { status: "error", people: [], note: `Lead Finder poll ${status}` };
      const b = body as Record<string, unknown>;
      const stateText = `${str(b?.status) ?? str(b?.state) ?? ""}`.toLowerCase();
      if (["failed", "error", "cancelled", "canceled"].includes(stateText)) {
        return { status: "error", people: [], note: `Lead Finder job ${jobId} vendor-failed ("${stateText}")` };
      }
      const rows = (Array.isArray(b?.data) ? b.data : Array.isArray(b?.people) ? b.people : Array.isArray(b?.contacts) ? b.contacts : null) as Record<string, unknown>[] | null;
      const done = ["done", "complete", "completed", "finished", "success", "terminated"].includes(stateText) || (rows != null && !["pending", "running", "processing", "queued", "in_progress", "started", "initiated"].includes(stateText));
      if (!done) continue;
      return {
        status: "ok",
        people: (rows ?? []).map((r) => ({
          name: str(r.name) ?? str(r.full_name) ?? [str(r.first_name), str(r.last_name)].filter(Boolean).join(" ") ?? null,
          title: str(r.title) ?? str(r.job_title) ?? str(r.lead_job_title) ?? str(r.position),
          linkedin_url: str(r.linkedin_url) ?? str(r.linkedin) ?? str(r.profile_url),
        })).filter((p) => p.name),
        note: `${(rows ?? []).length} people from Lead Finder for ${company.domain}`,
      };
    }
    return { status: "error", people: [], note: `Lead Finder job ${jobId} did not terminate in the poll window — NOT a zero result; retry next run` };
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
