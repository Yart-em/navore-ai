/**
 * The enrichment vendor client (X40.12a — mechanics measured live 2026-08-04):
 *
 *   Enrichment  POST {base}/api/v2/async with a `data[]` array — 59 contacts
 *               in ONE request; poll GET {base}/api/v2/async/{id}.
 *   Lead Finder one company per call; no public v2 endpoint was found
 *               (`lead-finder`, `leads`, `search`, `people` all 404) — the
 *               path is env-overridable and a 404 is a LOUD "unavailable",
 *               never a silent zero.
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
  private leadFinderPath: string;
  private doFetch: typeof fetch;

  constructor(opts: { apiKey?: string; baseUrl?: string; leadFinderPath?: string; fetchImpl?: typeof fetch } = {}) {
    const key = opts.apiKey ?? process.env.BETTERCONTACT_API_KEY;
    if (!key) throw new EnrichmentNotConfigured();
    this.key = key;
    this.base = (opts.baseUrl ?? process.env.BETTERCONTACT_BASE_URL ?? "https://app.bettercontact.rocks").replace(/\/$/, "");
    this.leadFinderPath = opts.leadFinderPath ?? process.env.BETTERCONTACT_LEAD_FINDER_PATH ?? "/api/v2/lead-finder";
    this.doFetch = opts.fetchImpl ?? fetch;
  }

  private async call(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    const res = await this.doFetch(`${this.base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${this.key}`,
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

  /** One company per call. A 404 is the SOW-measured "no public v2 endpoint"
   *  — LOUD unavailability, never a silent zero. */
  async leadFinder(company: { name: string; domain: string }): Promise<{
    status: "ok" | "unavailable" | "error";
    people: LeadFinderPerson[];
    note: string;
  }> {
    const { status, body } = await this.call(this.leadFinderPath, {
      method: "POST",
      body: JSON.stringify({ domain: company.domain }),
    });
    if (status === 404) {
      return {
        status: "unavailable",
        people: [],
        note: `Lead Finder 404 at ${this.leadFinderPath} — the SOW-measured state (no public v2 endpoint). Loud, never a silent zero; set BETTERCONTACT_LEAD_FINDER_PATH when the vendor names the working path.`,
      };
    }
    if (status === 401 || status === 403) {
      return { status: "error", people: [], note: `Lead Finder auth/Cloudflare ${status} — key or UA rejected` };
    }
    if (status >= 400) {
      return { status: "error", people: [], note: `Lead Finder ${status}: ${JSON.stringify(body).slice(0, 200)}` };
    }
    const b = body as Record<string, unknown>;
    const rows = (Array.isArray(b?.data) ? b.data : Array.isArray(b?.people) ? b.people : Array.isArray(b?.contacts) ? b.contacts : []) as Record<string, unknown>[];
    return {
      status: "ok",
      people: rows.map((r) => ({
        name: str(r.name) ?? str(r.full_name),
        title: str(r.title) ?? str(r.job_title) ?? str(r.position),
        linkedin_url: str(r.linkedin_url) ?? str(r.linkedin) ?? str(r.profile_url),
      })),
      note: `${rows.length} people from Lead Finder for ${company.domain}`,
    };
  }

  /** One bulk call for the survivors (X40.12.4 — per-record submission is a defect). */
  async enrichBulk(records: EnrichRequestRecord[]): Promise<{ batchId: string; note: string }> {
    if (records.length === 0) throw new Error("enrichBulk called with zero records — a bug, not a batch");
    const { status, body } = await this.call("/api/v2/async", {
      method: "POST",
      body: JSON.stringify({ data: records }),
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
    const done = ["done", "complete", "completed", "finished", "success"].includes(stateText) || (rows != null && !["pending", "running", "processing", "queued"].includes(stateText));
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
