/**
 * X42.16 — the people-search producer: web-half contact discovery, guards,
 * and the pipeline wiring (parallel fan-out, corroboration, book-first link).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { peopleQueries, searchPeople } from "../lib/contacts/people-search";
import { runEnrichmentPipeline } from "../lib/contacts/enrich-pipeline";
import type { PeopleSearchOutcome } from "../lib/contacts/people-search";

const page = { title: "t", url: "https://cedarmarine.lb/team", snippet: "snip", date: null };

test("X42.16(a): people-shaped queries, company-anchored, domain-scoped when known", () => {
  const q = peopleQueries({ name: "Cedar Marine Services SAL", domain: "cedarmarine.lb" });
  assert.ok(q[0].includes('"Cedar Marine Services SAL"'));
  assert.ok(q[0].includes("chartering OR operations OR manager"));
  assert.ok(q.some((x) => x.includes("site:cedarmarine.lb")), "the domain adds a site-scoped query");
  assert.equal(peopleQueries({ name: "Nodomain Shipping" }).length, 3, "no domain → the three base queries");
});

test("X42.16(a): the producer fetches pages (snippet cap beaten), rejects wrong-class, keeps freemail people", async () => {
  const fetched: string[] = [];
  const out = await searchPeople(
    { name: "Cedar Marine Services SAL", domain: null, country: "LB" },
    {
      search: () => Promise.resolve([page, { ...page, url: "https://cedar-certificate.pdf" }]),
      fetchPage: ((url: string) => {
        fetched.push(url);
        if (url.endsWith(".pdf")) return Promise.resolve({ text: null, pdf: true });
        return Promise.resolve({ text: "CSO Firas Douwaji mobile +961 81 725 325 — firas.douwaji@gmail.com", pdf: false });
      }) as never,
      chat: ((o: { user: string; system: string }) => {
        assert.ok(o.user.includes("CSO Firas Douwaji"), "the FETCHED page text rides the model, not the snippet");
        assert.ok(o.system.includes("Freemail addresses (gmail etc.) are VALID"));
        return Promise.resolve({ data: { people: [
          { name: "Firas Douwaji", title: "CSO", email: "firas.douwaji@gmail.com", phone: "+961 81 725 325", linkedin_url: null, source_url: "https://cedarmarine.lb/team", class_ok: true, class_reason: "fleet page corroborates" },
          { name: "Wrong Class", title: "Consultant", email: "x@cedarmarine.co.uk", phone: null, linkedin_url: null, source_url: "https://cedarmarine.co.uk", class_ok: false, class_reason: "UK 10-person consultancy namesake" },
          { name: null, title: null, email: null, phone: null, linkedin_url: null, source_url: null, class_ok: null, class_reason: null },
        ] }, modelId: "t", usage: null });
      }) as never,
    },
  );
  assert.equal(out.status, "ok");
  assert.equal(out.pdf_skipped, 1, "the PDF is counted, never silently empty (no parser in the repo — flagged)");
  assert.equal(out.people.length, 1, "the wrong-class namesake and the empty record both die");
  const p = out.people[0];
  assert.equal(p.name, "Firas Douwaji");
  assert.equal(p.email, "firas.douwaji@gmail.com", "freemail people are VALID for this market");
  assert.equal(p.source_url, "https://cedarmarine.lb/team", "provenance per person");
  assert.ok(fetched.includes("https://cedarmarine.lb/team"), "pages are fetched, not just read as snippets");
});

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = () => chain(); // pagination is a no-op in the fake — the fake serves the whole table
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          (rec as Op & { matched?: unknown[] }).matched = matched.map((r) => ({ ...r }));
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: (rec as Op & { matched?: unknown[] }).matched ?? [], error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

test("X42.16(b/c): the pipeline fans the producer out per company, corroborates the merge, LINKS a held person, never re-buys", async () => {
  let lastRequests: unknown[] = [];
  const db = fakeDb({
    contacts: [
      // the stub sits under ANOTHER company — the desk channel is held, just
      // not under the lane's company (the campaign_send case)
      { id: "ct-stub", tenant_id: "t-1", company_id: "co-9", name: null, title: null, channel_ids: { wa: [{ v: "+961 81 725 325" }], email: [] } },
    ],
    adjudication_batches: [],
    rule_review_queue: [],
    outreach_log: [],
  });
  const peopleSearchImpl = (async (co: { name: string }) => {
    if (co.name === "Cedar Marine") {
      return {
        status: "ok", searches: 1, pages_fetched: 2, pdf_skipped: 0, model_calls: 1,
        note: "", people: [
          // the held person (phone already a desk channel) — must LINK, never re-enter
          { name: "Firas Douwaji", title: "CSO", email: null, phone: "+961 81 725 325", linkedin_url: null, source_url: "https://cedarmarine.lb/team" },
          // the NEW person — flows through
          { name: "Mohamed Elzamek", title: "Operator", email: "m.elzamek@gmail.com", phone: "+20 100 555 6677", linkedin_url: null, source_url: "https://cedar-certificate.pdf" },
        ],
      } satisfies PeopleSearchOutcome;
    }
    return { status: "no_pages", people: [], note: "", searches: 0, pages_fetched: 0, pdf_skipped: 0, model_calls: 0 } satisfies PeopleSearchOutcome;
  }) as never;
  const out = await runEnrichmentPipeline(db.client as never, "t-1", {
    companies: [
      { id: "co-2", name: "Cedar Marine", domain: null, country: "LB", domain_source: null, sanctions_status: null },
    ],
    peopleSearchImpl,
    client: {
      leadFinder: async () => ({ status: "ok" as const, people: [], note: "none" }),
      enrichBulk: async (records: { name?: string }[]) => { lastRequests = records as never[]; return { batchId: "b-1", note: "1 batch" }; },
      pollBatch: async () => ({
        state: "done" as const,
        results: (lastRequests as { name?: string }[]).map((input) => ({
          input, enriched: false, email: null, phone: null,
          vendor_company_name: null, vendor_company_industry: null,
        })),
        note: "done",
      }),
    } as never,
    screenImpl: (async () => ({ verdict: "submit", reason: "well-formed", modelId: "test" })) as never,
    adjudicateImpl: (async (records: { idx: number }[]) => ({
      verdicts: records.map((r) => ({ idx: r.idx, verdict: "accept" as const, reason: "coherent", proposed_rule: null })),
      batchNote: null, modelId: "test",
    })) as never,
    pollAttempts: 1,
  });
  // the held person LINKED: title/name filled on the stub, never a candidate
  const stubFill = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as { title?: string }).title === "CSO");
  assert.ok(stubFill, "the found details merge onto the held contact");
  assert.equal((out as unknown as { people_search_linked: number }).people_search_linked, 1);
  // the NEW person reached ingest with the vendor/own channel set
  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Elzamek"));
  assert.ok(insert, "the web-found operator lands on the book");
  const ch = (insert!.payload as { channel_ids: { wa: { v: string; source?: string }[]; email: { v: string; source?: string }[] } }).channel_ids;
  assert.equal(ch.wa[0].source, "people_search");
  assert.equal(ch.email[0].v, "m.elzamek@gmail.com");
  // coverage carries both halves
  const cov = out.coverage.find((c) => c.name === "Cedar Marine")!;
  assert.equal(cov.people_search, "ok");
  assert.equal(cov.people_search_found, 2);
  assert.equal(out.state, "adjudicated");
});
