/**
 * X42.10 second head — company materialization for mined senders (the
 * resolve starvation post-mortem: 811 email contacts companyless, resolve
 * walking companies that have no mailbox history), plus the extract gate's
 * truncation honesty and the arrival-order intake pins.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { domainRoot, linkCompanylessContacts, type CompanyLinkStats } from "../lib/mining/company-link";
import { loadSenderGate } from "../lib/pipeline/extract-admission";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: { id: string }[] };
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
      let rangeFrom: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = (a: number) => { rangeFrom = a; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "ilike") return String(r[col] ?? "").toLowerCase() === String(v).toLowerCase(); // exact, no wildcards (NEW-7)
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        const ranged = rangeFrom != null ? out.slice(rangeFrom) : out;
        return limitN != null ? ranged.slice(0, limitN) : ranged;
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
          rec.matched = matched.map((r) => ({ ...r })) as { id: string }[];
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: rec.matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

test("domainRoot: the provisional company key, with freemail and wildcard guards", () => {
  assert.equal(domainRoot("broker@grain.co"), "grain.co");
  assert.equal(domainRoot("OPS@CHARTERING.NAVA.COM.UA"), "chartering.nava.com.ua", "subdomains ride — provisional, deduped by exact name");
  assert.equal(domainRoot("postmaster@mail.grain.co"), "grain.co", "mail-ish first labels are infrastructure");
  assert.equal(domainRoot("captain@hotmail.com"), null, "a freemail sender is a person, not a company (X28.1 keeps the SENDER)");
  assert.equal(domainRoot("chief@gmail.com"), null);
  assert.equal(domainRoot("broker@gr_in.co"), null, "ilike wildcards never become a company key (NEW-7)");
  assert.equal(domainRoot("broker@localhost"), null, "no TLD — not a routable org domain");
  assert.equal(domainRoot("not-an-email"), null);
});

test("X42.10b: a companyless email contact gets a derived company — find-or-create, is-null guarded, idempotent", async () => {
  const db = fakeDb({
    contacts: [
      { id: "ct-1", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } },
      { id: "ct-2", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "ops@grain.co" }], wa: [] } },
      { id: "ct-3", tenant_id: "t-1", company_id: "co-human", channel_ids: { email: [{ v: "chief@grain.co" }], wa: [] } },
      { id: "ct-4", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "captain@hotmail.com" }], wa: [] } },
      { id: "ct-5", tenant_id: "t-1", company_id: null, channel_ids: { email: [], wa: [{ v: "+905326165563" }] } },
    ],
    companies: [],
  });
  const stats: CompanyLinkStats = { scanned: 0, linked: 0, companies_created: 0, freemail_skipped: 0, errors: [] };
  await linkCompanylessContacts(db.client as never, "t-1", stats);
  assert.equal(stats.linked, 2, "the two grain.co contacts link");
  assert.equal(stats.companies_created, 1, "one company per domain within the run — not one per contact");
  assert.equal(stats.freemail_skipped, 1, "the hotmail sender yields no phantom company");
  assert.equal(db.tables.companies.length, 1);
  assert.equal((db.tables.companies[0] as { name: string }).name, "grain.co");
  const byId = Object.fromEntries(db.tables.contacts.map((c) => [c.id, c.company_id]));
  assert.equal(byId["ct-3"], "co-human", "a human's link is never overwritten");

  // the second run is a no-op — already-linked contacts leave the scan (is-null filter)
  const stats2: CompanyLinkStats = { scanned: 0, linked: 0, companies_created: 0, freemail_skipped: 0, errors: [] };
  await linkCompanylessContacts(db.client as never, "t-1", stats2);
  assert.equal(stats2.linked, 0);
  assert.equal(stats2.companies_created, 0);

  // and a pre-existing company is REUSED (the find path), never duplicated
  const db2 = fakeDb({
    contacts: [{ id: "ct-9", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "broker@GRAIN.co" }], wa: [] } }],
    companies: [{ id: "co-1", tenant_id: "t-1", name: "grain.co" }],
  });
  const stats3: CompanyLinkStats = { scanned: 0, linked: 0, companies_created: 0, freemail_skipped: 0, errors: [] };
  await linkCompanylessContacts(db2.client as never, "t-1", stats3);
  assert.equal(stats3.companies_created, 0, "case-insensitive find — no twin");
  assert.equal(stats3.linked, 1);
  assert.equal(db2.tables.contacts[0].company_id, "co-1");
});

test("X42.26: the ignore list is paginated in FULL — truncation measured against count(*), never a hardcoded cap", async () => {
  // 2,500 suppression rows — over the 1,000-row PostgREST page. The OLD gate
  // read contacts with a single .limit(10000) and silently blessed only the
  // first 1,000 of 5,053; the inverted gate paginates the (small) ignore list.
  const suppRows = Array.from({ length: 2500 }, (_, i) => ({
    id: i + 1, tenant_id: "t-1", channel_id: `s${i}@x.co`, reason: "bulk", cleared_at: null,
  }));
  const db = fakeDb({ contact_suppression: suppRows, contacts: [] });
  const gate = await loadSenderGate(db.client as never, "t-1");
  assert.ok(gate.suppressed.has("s2499@x.co"), "the LAST page's rows are in the gate");
  assert.ok(gate.suppressed.has("s0@x.co"), "and the first");
  assert.equal(gate.truncated.length, 0, "count(*) agrees — no truncation flag");
  assert.ok(!db.ops.some((o) => o.table === "contacts"), "contacts are not an admission input at all");
  const src = readFileSync(new URL("../lib/pipeline/extract-admission.ts", import.meta.url), "utf8");
  assert.match(src, /\.range\(/, "paginated reads, not a single .limit()");
  assert.match(src, /count: "exact"/, "truncation measured against count(*)");
});

test("X42.10b: the extract intake rides arrival (created_at); the fact date stays received_at", () => {
  const src = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
  assert.match(src, /\.order\("created_at", \{ ascending: true \}\)/, "arrival order for intake (X42.10)");
  assert.match(src, /created_at\.gt\.\$\{cursor\.created_at\}/, "the keyset pages on arrival");
  assert.match(src, /observed_at: message\.received_at/, "FACT dating stays on the message date (X42.1)");
  assert.doesNotMatch(src, /order\("received_at", \{ ascending: true \}\)\n\s*\.order\("id"/, "the date-keyed scan order is gone");
});
