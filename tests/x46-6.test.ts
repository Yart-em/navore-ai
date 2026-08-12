/**
 * X46.6 — the enrich-contacts lane's three live defects (2026-08-11):
 *
 *  (a) the Lead Finder submit/poll handshake. Re-verified against the
 *      vendor's LIVE OpenAPI (doc.bettercontact.rocks/api-reference/openapi.json,
 *      2026-08-12): submit answers 201 {request_id}; the poll answer carries
 *      status "terminated", summary.leads_found and rows in `leads[]` with
 *      `contact_*` person fields. The lane read data/people/contacts +
 *      name/title/linkedin_url — a terminated job parsed as ZERO people —
 *      and a job that outlived the 8 s hardcoded window was an "error" whose
 *      job id was DROPPED (10 submissions billed, 0 consumed). Now: the
 *      spec'd shapes parse, and a slow job is `pending` WITH its id —
 *      persisted on the coverage row, resumed next run, never re-billed.
 *  (b) people-search provenance: a name lifted from the company's OWN site
 *      is company_site-sourced (the R6 anchor); blanket "directory" stamping
 *      quarantined 10/10 finds by construction. True directory coin-flips
 *      still quarantine — the gate was never the defect.
 *  (c) K3 backbone exhaustion persists the found-people batch
 *      (adjudication_batches.people_batch, state k3_pending) and
 *      resume_people_batch_id re-runs ADJUDICATION ONLY — no re-discovery,
 *      no re-spend.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BetterContactClient, type EnrichmentVendor } from "../lib/contacts/enrichment-vendor";
import { runEnrichmentPipeline } from "../lib/contacts/enrich-pipeline";
import type { screenRecord, adjudicateBatch } from "../lib/contacts/adjudicate";

/* ── (a) the vendor client handshake, against the spec'd wire shapes ── */

function fakeFetch(handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = (async (url: unknown, init?: RequestInit) => {
    const u = String(url instanceof Request ? url.url : url);
    calls.push({ url: u, init });
    for (const [k, h] of Object.entries(handlers)) if (u.includes(k)) return h(init);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const TERMINATED_LEADS = {
  id: "req-1",
  credits_left: "987.5",
  credits_consumed: "2",
  status: "terminated",
  summary: { leads_found: 2 },
  leads: [
    {
      contact_id: 32680300,
      contact_full_name: "Sena Tatari",
      contact_job_title: "Regional Development Director",
      contact_linkedin_profile_url: "https://www.linkedin.com/in/sena-tatari",
      contact_email_address: "sena.tatari@capramar.com",
      contact_phone_number: "+90 532 111 22 33",
      company_name: "Capramar",
      company_domain: "capramar.com",
    },
    {
      contact_first_name: "Can",
      contact_last_name: "Saribaş",
      contact_job_title: "C-level",
      contact_linkedin_profile_url: "https://www.linkedin.com/in/can-saribas",
    },
  ],
};

test("(a) the poll handshake parses the spec's terminated-with-leads response (request_id + leads[] + contact_* fields)", async () => {
  const { fn, calls } = fakeFetch({
    "/api/v2/lead_finder/async": (init) => {
      if (init?.method === "POST") {
        // the spec's submit answer: 201 {success, message, request_id}
        return new Response(JSON.stringify({ success: true, message: "Lead finder request accepted.", request_id: "req-1" }), { status: 201 });
      }
      return new Response(JSON.stringify(TERMINATED_LEADS), { status: 200 });
    },
  });
  const c = new BetterContactClient({ apiKey: "k", fetchImpl: fn, });
  const r = await c.leadFinder({ name: "Capramar", domain: "capramar.com" }, { pollDelayMs: 1 });
  assert.equal(r.status, "ok");
  assert.equal(r.jobId, "req-1", "the id rides the spec'd request_id field");
  assert.equal(r.people.length, 2);
  assert.equal(r.people[0].name, "Sena Tatari");
  assert.equal(r.people[0].title, "Regional Development Director");
  assert.equal(r.people[0].linkedin_url, "https://www.linkedin.com/in/sena-tatari", "the R6 anchor the fallback lacks");
  assert.equal(r.people[0].email, "sena.tatari@capramar.com");
  assert.equal(r.people[0].phone, "+90 532 111 22 33");
  assert.equal(r.people[1].name, "Can Saribaş", "first/last contact_* parts compose");
  assert.match(r.note, /leads_found: 2/);
  assert.equal(calls.filter((x) => x.init?.method === "POST").length, 1, "one submission");
});

test("(a) a never-terminating job is PENDING with its id — a named resumable state, never an open poll", async () => {
  const { fn } = fakeFetch({
    "/api/v2/lead_finder/async": (init) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req-slow" }), { status: 201 });
      return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    },
  });
  const c = new BetterContactClient({ apiKey: "k", fetchImpl: fn });
  const r = await c.leadFinder({ name: "Capramar", domain: "capramar.com" }, { pollAttempts: 3, pollDelayMs: 1 });
  assert.equal(r.status, "pending");
  assert.equal(r.jobId, "req-slow", "the resumption token rides back — the lane persists it");
  assert.match(r.note, /NOT a zero result/);
  assert.match(r.note, /next run polls the SAME job/);
});

test("(a) a vendor-failed job names the TERMINAL failure; a lost job names its 404", async () => {
  const { fn } = fakeFetch({
    "/api/v2/lead_finder/async": (init) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req-bad" }), { status: 201 });
      return new Response(JSON.stringify({ status: "failed" }), { status: 200 });
    },
  });
  const c = new BetterContactClient({ apiKey: "k", fetchImpl: fn });
  const r = await c.leadFinder({ name: "Capramar", domain: "capramar.com" }, { pollDelayMs: 1 });
  assert.equal(r.status, "error");
  assert.match(r.note, /vendor-failed \("failed"\)/, "terminal, named — never retried as a zero");

  const gone = new BetterContactClient({
    apiKey: "k",
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req-x" }), { status: 201 });
      return new Response(JSON.stringify({ error: "Unvalid request_id." }), { status: 406 });
    }) as typeof fetch,
  });
  const r2 = await gone.leadFinder({ name: "Capramar", domain: "capramar.com" }, { pollDelayMs: 1 });
  assert.equal(r2.status, "error");
  assert.match(r2.note, /406/);
});

test("(a) resume polls the SAME job with NO fresh submission; a forgotten job falls through to ONE named resubmit", async () => {
  const { fn, calls } = fakeFetch({
    "/api/v2/lead_finder/async": (init) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req-new" }), { status: 201 });
      return new Response(JSON.stringify(TERMINATED_LEADS), { status: 200 });
    },
  });
  const c = new BetterContactClient({ apiKey: "k", fetchImpl: fn });
  const r = await c.leadFinder({ name: "Capramar", domain: "capramar.com" }, { resumeJobId: "req-1", pollDelayMs: 1 });
  assert.equal(r.status, "ok");
  assert.equal(r.people.length, 2);
  assert.equal(calls.filter((x) => x.init?.method === "POST").length, 0, "a resume never re-bills a submission");
  assert.match(r.note, /resuming job req-1 \(no new spend\)/);

  // the vendor forgot the resumed job (404) → exactly one fresh submit, named
  let posts = 0;
  const c2 = new BetterContactClient({
    apiKey: "k",
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "POST") { posts++; return new Response(JSON.stringify({ request_id: "req-new" }), { status: 201 }); }
      if (u.includes("req-old")) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      return new Response(JSON.stringify(TERMINATED_LEADS), { status: 200 });
    }) as typeof fetch,
  });
  const r2 = await c2.leadFinder({ name: "Capramar", domain: "capramar.com" }, { resumeJobId: "req-old", pollDelayMs: 1 });
  assert.equal(r2.status, "ok");
  assert.equal(posts, 1, "ONE fresh submit after the vendor lost the resumed job");
  assert.match(r2.note, /resumed job req-old unknown to the vendor \(404\) — submitted fresh/);
});

/* ── the pipeline, against a stateful fake db ── */

type Row = Record<string, unknown>;
type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };

/** Filter-evaluating, stateful fake (inserts land, updates mutate their
 *  pre-mutation matched set — PostgREST RETURNING semantics). */
function fakeDb(tables: Record<string, Row[]>) {
  const ops: Op[] = [];
  let generated = 0;
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      let isWrite: "insert" | "update" | null = null;
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "neq") return String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "not") return v === "is" ? r[col] != null : true;
          if (m === "is") return v === null ? r[col] == null : String(r[col]) === String(v);
          return true;
        }));
      // writes execute at the terminal: the matched set is computed BEFORE
      // the mutation lands (a guarded claim's own flip must not unmatch itself)
      const exec = (): Row[] => {
        if (isWrite === "insert") {
          const p = rec.payload as Row;
          if (p.id === undefined) p.id = `${table}_${++generated}`;
          rows.push(p);
          return [p];
        }
        if (isWrite === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Row);
          return matched;
        }
        return filtered();
      };
      const b: Record<string, unknown> = {};
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]);
          return b;
        };
      }
      b.insert = (p: unknown) => { rec.op = "insert"; isWrite = "insert"; rec.payload = p; return b; };
      b.update = (p: unknown) => { rec.op = "update"; isWrite = "update"; rec.payload = p; return b; };
      b.maybeSingle = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: exec(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const COMPANY = { id: "co-1", name: "Capramar", domain: "capramar.com", country: "TR", domain_source: "company_site" as const, sanctions_status: "clear" };

const noPeopleSearch = (async () => ({ status: "no_pages", people: [], note: "", searches: 0, pages_fetched: 0, pdf_skipped: 0, model_calls: 0 })) as never;

const acceptAll = (async (records: { idx: number }[]) => ({
  verdicts: records.map((r) => ({ idx: r.idx, verdict: "accept" as const, reason: "coherent", proposed_rule: null })),
  batchNote: null,
  modelId: "test-k3",
})) as never;

test("(a) a pending Lead Finder job persists its id on the coverage row, and the NEXT run resumes the SAME job — never re-billed", async () => {
  const tables: Record<string, Row[]> = { contacts: [], adjudication_batches: [], outreach_log: [], rule_review_queue: [], adjudication_records: [] };
  const db = fakeDb(tables);
  const lfArgs: { company: unknown; opts?: { resumeJobId?: string | null } }[] = [];
  let run = 0;
  const vendor: EnrichmentVendor = {
    leadFinder: async (co, opts) => {
      run++;
      lfArgs.push({ company: co, opts });
      if (run === 1) return { status: "pending" as const, people: [], note: "Lead Finder job lf-9 did not terminate in the poll window — NOT a zero result", jobId: "lf-9" };
      return {
        status: "ok" as const, jobId: "lf-9",
        people: [{ name: "Sena Tatari", title: "Chartering Manager", linkedin_url: "https://www.linkedin.com/in/sena-tatari", email: "sena.tatari@capramar.com", phone: null }],
        note: "1 people from Lead Finder",
      };
    },
    enrichBulk: async () => ({ batchId: "b-1", note: "1 batch" }),
    pollBatch: async () => ({ state: "done" as const, results: [], note: "done" }),
  };
  const screen = (async () => ({ verdict: "submit" as const, reason: "well-formed", modelId: "test-screen" })) as never;

  const out1 = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [COMPANY], client: vendor, screenImpl: screen, adjudicateImpl: acceptAll,
    peopleSearchImpl: noPeopleSearch, pollAttempts: 1, pollDelayMs: 1,
  });
  assert.equal(lfArgs[0].opts?.resumeJobId ?? null, null, "run 1 submits fresh");
  const cov1 = out1.coverage.find((c) => c.company_id === "co-1")!;
  assert.equal(cov1.lead_finder, "pending", "an open poll is never booked as error or zero");
  assert.equal(cov1.lead_finder_job_id, "lf-9", "the resumption token is persisted on the coverage row");
  const batchRow = tables.adjudication_batches.find((r) => Array.isArray(r.coverage));
  assert.ok(batchRow, "the batch trail carries the coverage (the resume scan reads it)");

  const out2 = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [COMPANY], client: vendor, screenImpl: screen, adjudicateImpl: acceptAll,
    peopleSearchImpl: noPeopleSearch, pollAttempts: 1, pollDelayMs: 1,
  });
  assert.equal(lfArgs[1].opts?.resumeJobId, "lf-9", "run 2 polls the SAME job — no re-billing");
  assert.equal(out2.ingested, 1, "the resumed job's lead lands");
  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Sena Tatari"));
  assert.ok(insert, "the lead ingested as a contact");
  const ch = (insert!.payload as { channel_ids: { email: { v: string }[] } }).channel_ids;
  assert.equal(ch.email[0].v, "sena.tatari@capramar.com", "the vendor's LeadObject channel rides the same gates to ingest");
});

test("(b) company-site provenance satisfies R6; directory + no LinkedIn still quarantines (the gate is NOT loosened)", async () => {
  const tables: Record<string, Row[]> = { contacts: [], adjudication_batches: [], outreach_log: [], rule_review_queue: [], adjudication_records: [] };
  const db = fakeDb(tables);
  const peopleSearch = (async () => ({
    status: "ok", searches: 1, pages_fetched: 1, pdf_skipped: 0, model_calls: 1,
    note: "ok",
    people: [
      // lifted from the company's OWN team page — the R6 anchor, earned
      { name: "Nikos Kapetanios", title: "Operations Manager", email: null, phone: "+30 694 123 4567", linkedin_url: null, source_url: "https://www.capramar.com/team" },
      // a directory coin-flip — R6 must still refuse it
      { name: "Dirk Directory", title: "Operations Manager", email: null, phone: null, linkedin_url: null, source_url: "https://some-directory.example/listing/9" },
    ],
  })) as never;
  const k3Input: { idx: number; record: { name?: string | null }; provenance: { name_source?: string | null }; deterministic: { verdict: string; reasons: string[] } }[] = [];
  const adjudicate = (async (records: never[]) => {
    k3Input.push(...(records as typeof k3Input));
    return {
      verdicts: (records as { idx: number }[]).map((r) => ({ idx: r.idx, verdict: "accept" as const, reason: "ok", proposed_rule: null })),
      batchNote: null, modelId: "test-k3",
    };
  }) as never;
  const vendor: EnrichmentVendor = {
    leadFinder: async () => ({ status: "error" as const, people: [], note: "off for this pin" }),
    enrichBulk: async () => ({ batchId: "b-1", note: "1 batch" }),
    pollBatch: async () => ({ state: "done" as const, results: [], note: "done" }),
  };
  const out = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [COMPANY], client: vendor,
    screenImpl: (async () => ({ verdict: "submit" as const, reason: "ok", modelId: "s" })) as never,
    adjudicateImpl: adjudicate,
    peopleSearchImpl: peopleSearch,
    pollAttempts: 1, pollDelayMs: 1,
  });
  const nikos = k3Input.find((r) => r.record.name === "Nikos Kapetanios")!;
  const dirk = k3Input.find((r) => r.record.name === "Dirk Directory")!;
  assert.equal(nikos.provenance.name_source, "company_site", "lifted from the company's own site — the anchor rides");
  assert.equal(nikos.deterministic.verdict, "pass", "company_site satisfies R6");
  assert.equal(dirk.provenance.name_source, "directory");
  assert.equal(dirk.deterministic.verdict, "quarantine", "a directory coin-flip with no LinkedIn still quarantines");
  assert.ok(dirk.deterministic.reasons.some((r) => r.startsWith("R6")), "the R6 reason is named");
  // the anchored, channel-carrying person ingests. Dirk survives to K3 (the
  // screen submitted him; the test K3 accepts everything) but carries NO
  // channel — held, never written (bounty #8 stands): the R6 quarantine is
  // pinned on his DETERMINISTIC verdict above.
  const nikosInsert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Nikos Kapetanios"));
  assert.ok(nikosInsert, "the company-site person with a channel lands");
  const dirkInsert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Dirk Directory"));
  assert.equal(dirkInsert, undefined, "a channel-less record is never written");
  assert.ok(out.ingested >= 1);
});

test("(c) K3 exhaustion persists the found people; resume re-adjudicates the SAME set with zero re-discovery and zero re-spend", async () => {
  const tables: Record<string, Row[]> = { contacts: [], adjudication_batches: [], outreach_log: [], rule_review_queue: [], adjudication_records: [] };
  const db = fakeDb(tables);
  const vendorCalls: string[] = [];
  const vendor: EnrichmentVendor = {
    leadFinder: async () => {
      vendorCalls.push("leadFinder");
      return {
        status: "ok" as const, jobId: "lf-1",
        people: [{ name: "Sena Tatari", title: "Chartering Manager", linkedin_url: "https://www.linkedin.com/in/sena-tatari", email: "sena.tatari@capramar.com", phone: null }],
        note: "1",
      };
    },
    enrichBulk: async (records) => {
      vendorCalls.push("enrichBulk");
      return { batchId: "b-1", note: `${records.length} records` };
    },
    pollBatch: async () => {
      vendorCalls.push("pollBatch");
      return {
        state: "done" as const,
        results: [{ input: { name: "Sena Tatari", company_name: "Capramar" }, enriched: true, email: "sena.tatari@capramar.com", phone: null, vendor_company_name: "Capramar", vendor_company_industry: "Maritime" }],
        note: "done",
      };
    },
  };
  let k3Calls = 0;
  const k3Seen: { idx: number; record: { name?: string | null } }[][] = [];
  const flakyK3 = (async (records: { idx: number }[]) => {
    k3Calls++;
    k3Seen.push(records as { idx: number; record: { name?: string | null } }[]);
    if (k3Calls === 1) throw new Error("backbone ladder exhausted — attempt 1 (kimi-k3): timeout | attempt 2 (kimi-k3): timeout | attempt 3 (qwen/qwen3.8-max): timeout");
    return { verdicts: records.map((r) => ({ idx: r.idx, verdict: "accept" as const, reason: "coherent", proposed_rule: null })), batchNote: null, modelId: "test-k3" };
  }) as never;
  const screen = (async () => ({ verdict: "submit" as const, reason: "ok", modelId: "s" })) as never;

  // RUN 1: the ladder exhausts — the found person must NOT be dropped
  const out1 = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [COMPANY], client: vendor, screenImpl: screen, adjudicateImpl: flakyK3,
    peopleSearchImpl: noPeopleSearch, pollAttempts: 1, pollDelayMs: 1,
  });
  assert.equal(out1.state, "k3_pending", "a named resumable state, not a bare failure");
  assert.equal(out1.ingested, 0, "nothing ingested unadjudicated (X40.11f.2 stands)");
  const pendingRow = tables.adjudication_batches.find((r) => r.state === "k3_pending")!;
  assert.ok(pendingRow, "the k3_pending row exists");
  const payload = pendingRow.people_batch as { version: number; records: { person: { name: string | null }; screen: unknown; vendor: unknown }[] };
  assert.equal(payload.records.length, 1, "the found person is PERSISTED, not discarded");
  assert.equal(payload.records[0].person.name, "Sena Tatari");
  assert.ok(payload.records[0].screen, "the screen verdict rides the payload");
  assert.ok(payload.records[0].vendor, "the vendor answer rides the payload — it is not re-bought");
  assert.equal(db.ops.filter((o) => o.table === "contacts" && o.op === "insert").length, 0);

  // RUN 2: resume — adjudication ONLY. No lead finder, no people search, no vendor.
  const vendorCallsBefore = vendorCalls.length;
  const out2 = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [], client: vendor, screenImpl: screen, adjudicateImpl: flakyK3,
    peopleSearchImpl: noPeopleSearch, pollAttempts: 1, pollDelayMs: 1,
    resumePeopleBatchId: pendingRow.id as string,
  });
  assert.equal(out2.state, "adjudicated");
  assert.equal(vendorCalls.length, vendorCallsBefore, "no re-discovery, no re-spend — the vendor is never called");
  assert.equal(k3Seen.length, 2, "K3 ran exactly once more");
  assert.equal(k3Seen[1][0].record.name, "Sena Tatari", "adjudication re-runs over the SAME found person");
  assert.equal(out2.ingested, 1);
  assert.equal(pendingRow.state, "resume_claimed", "the guarded flip — a second resume refuses");
  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Sena Tatari"));
  assert.ok(insert, "the persisted person ingests on the resumed adjudication");

  // RUN 3: the same id refuses — the batch is settled
  const out3 = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [], client: vendor, screenImpl: screen, adjudicateImpl: flakyK3,
    peopleSearchImpl: noPeopleSearch, pollAttempts: 1, pollDelayMs: 1,
    resumePeopleBatchId: pendingRow.id as string,
  });
  assert.equal(out3.state, "people_batch_not_pending", "a settled batch is never re-adjudicated");
  assert.equal(k3Seen.length, 2, "K3 did not run again");
});
