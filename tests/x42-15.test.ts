/**
 * X42.15 — owner-resolve debug round 2: the 0b-lite class guard, the domain
 * persist to the company row, and book-first reconciliation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveOperatorDomain } from "../lib/discovery/operator-ladder";
import { attachCompany, bookFirstLookup, companyNameMatches } from "../lib/discovery/book-first";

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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike", "contains"]) {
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

const pages = [{ title: "fleet", url: "https://co.example/fleet", snippet: "fleet page", date: null }];

test("X42.15(b): the wrong-class namesake is REJECTED with the reason named — never a guessed domain", async () => {
  const r = await resolveOperatorDomain("Cedar Marine Services SAL", {
    search: () => Promise.resolve(pages),
    chat: ((o: { user: string }) => {
      assert.ok(o.user.includes('"LB"') && o.user.includes("5668"), "the registry context anchors the check");
      return Promise.resolve({ data: { domain: "cedarmarine.co.uk", class_ok: false, class_reason: "a 1-10-employee UK consultancy, not a Lebanese dry-cargo operator" }, modelId: "t", usage: null });
    }) as never,
  }, { country: "LB", dwt: 5668 });
  assert.equal(r.domain, null, "MagicPort's bad merge dies here, not after BetterContact spends");
  assert.ok(r.notes.some((n) => n.includes("REJECTED") && n.includes("wrong-class")), "the reason is named");

  const ok = await resolveOperatorDomain("AJ Maritime", {
    search: () => Promise.resolve(pages),
    chat: (() => Promise.resolve({ data: { domain: "aj-trust.com", class_ok: true, class_reason: "fleet page lists the hull" }, modelId: "t", usage: null })) as never,
  }, { country: "LB", dwt: 14187 });
  assert.equal(ok.domain, "aj-trust.com", "a class-corroborated domain passes");

  const thin = await resolveOperatorDomain("AJ Maritime", {
    search: () => Promise.resolve(pages),
    chat: (() => Promise.resolve({ data: { domain: "aj-trust.com", class_ok: null, class_reason: null }, modelId: "t", usage: null })) as never,
  });
  assert.equal(thin.domain, "aj-trust.com", "thin pages are provisional, not a rejection");
});

test("X42.15(a): attachCompany persists the domain fill-in-only — the gate reads the company row", async () => {
  const db = fakeDb({ companies: [] });
  const first = await attachCompany(db.client as never, "t-1", { name: "AJ Maritime", company_imo: 6262765, domain: "aj-trust.com", domain_source: "ladder_0b_lite" });
  assert.equal(first.created, true);
  const row = db.tables.companies[0];
  assert.equal(row.domain, "aj-trust.com");
  assert.equal(row.company_imo, 6262765);

  const second = await attachCompany(db.client as never, "t-1", { name: "AJ Maritime", company_imo: 6262765, domain: "other.example" });
  assert.equal(second.created, false);
  assert.equal(db.tables.companies.length, 1, "hard identity attaches — never a duplicate entity");
  assert.equal(db.tables.companies[0].domain, "aj-trust.com", "fill-in only: an existing domain is never overwritten");
});

test("X42.15(d): book-first finds the held contact by hard IMO and by the alias mirror — enrichment marked not-needed", async () => {
  const db = fakeDb({
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Cedar Marine", company_imo: 5901913 }],
    company_aliases: [{ tenant_id: "t-1", company_id: "co-2", alias: "rimas shipping ltd" }],
    contacts: [
      { id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [{ v: "+961 81 725 325" }], email: [] } },
      { id: "ct-2", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [], email: [] } },
    ],
  });
  const byImo = await bookFirstLookup(db.client as never, "t-1", { name: "Cedar Marine Services SAL", company_imo: 5901913 });
  assert.equal(byImo?.matchedBy, "company_imo");
  assert.equal(byImo?.channelContacts, 1, "AYSHA M's class: the held Cedar Marine contact is found BEFORE any discovery spend");

  const byAlias = await bookFirstLookup(db.client as never, "t-1", { name: "RIMAS SHIPPING LTD" });
  assert.equal(byAlias?.matchedBy, "alias");
  assert.equal(byAlias?.channelContacts, 0, "a company with no channel contacts still needs enrichment");

  const miss = await bookFirstLookup(db.client as never, "t-1", { name: "Nowhere Shipping" });
  assert.equal(miss, null);
});

test("X42.15(c): the ladder route partitions slots — a web answer never overwrites the registry's commercial_manager", () => {  const src = readFileSync(new URL("../app/api/workers/operator-ladder/route.ts", import.meta.url), "utf8");
  const webBranch = src.slice(src.indexOf("web_listed_operator: o.operator.name"), src.indexOf("web_listed_operator: o.operator.name") + 600);
  assert.doesNotMatch(webBranch, /commercial_manager/, "the web slot carries no registry slot writes (HIGHLAND-A: both parties coexist)");
  assert.match(src, /bookFirstLookup/, "book-first reconciliation rides the write-back");
  assert.match(src, /attachCompany/, "the 0b-lite domain persists to the company row");
  assert.match(src, /enriched_at: new Date\(\)\.toISOString\(\)/, "a book-first hit marks enrichment not-needed");
  assert.match(src, /operator_ladder\.book_first/, "the link is on the audit ledger");
});

test("X42.15(d) name rule: normalized prefix lead — the roster label IS the registry's long name", () => {
  assert.equal(companyNameMatches("Cedar Marine", "Cedar Marine Services SAL"), true, "the roster label leads the registry name");
  assert.equal(companyNameMatches("RIMAS SHIPPING LTD", "rimas shipping ltd"), true);
  assert.equal(companyNameMatches("Sea", "Seas Land Ship Management"), false, "a 3-char lead never matches (substring-guess class)");
  assert.equal(companyNameMatches("AJ Maritime", "Seas Land"), false);
});

test("X42.15(d) channel surface: the campaign_send stub is found by its phone — and reported for the link, never invisible", async () => {
  const db = fakeDb({
    companies: [],
    company_aliases: [],
    contacts: [
      // the stub: phone held, no company, no title — invisible to a domain search, visible to its digits
      { id: "ct-stub", tenant_id: "t-1", company_id: null, channel_ids: { wa: [{ v: "+961 81 725 325" }], email: [] } },
      { id: "ct-linked", tenant_id: "t-1", company_id: "co-9", channel_ids: { email: [{ v: "ops@cedarmarine.lb" }], wa: [] } },
    ],
    outreach_log: [],
  });
  const hit = await bookFirstLookup(db.client as never, "t-1", {
    name: "Cedar Marine Services SAL",
    contacts: { phones: ["+961 81 725 325"] },
  });
  assert.equal(hit?.matchedBy, "channel");
  assert.equal(hit?.companyId, "", "the stub carries no company — the caller attaches one");
  assert.deepEqual(hit?.stubContactIds, ["ct-stub"], "the stub is reported for the link step");

  const linked = await bookFirstLookup(db.client as never, "t-1", {
    name: "Anything",
    contacts: { emails: ["ops@cedarmarine.lb"] },
  });
  assert.equal(linked?.matchedBy, "channel");
  assert.equal(linked?.companyId, "co-9", "a contact that already has its company resolves straight");
});

test("X42.15(d) campaign-recipient surface: the outreach row that carries the channel names the company", async () => {
  const db = fakeDb({
    // a name that does NOT prefix-match, so the name surface honestly misses and the campaign surface is what fires
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Cedar Holdings Group", company_imo: null }],
    company_aliases: [],
    contacts: [], // no contact carries the channel — the campaign row is the only surface with it
    outreach_log: [{ id: "ol-1", tenant_id: "t-1", counterparty_id: "co-1", meta: { to: "+961 81 725 325" } }],
  });
  const hit = await bookFirstLookup(db.client as never, "t-1", {
    name: "Cedar Marine Services SAL",
    contacts: { phones: ["+96181725325"] },
  });
  assert.equal(hit?.matchedBy, "campaign_recipient");
  assert.equal(hit?.companyId, "co-1");
  assert.equal(hit?.channelContacts, 0);
});

test("X42.15(d): the routes wire the full chain — stub link, send-time prevention, the not-needed stamp", () => {
  const ladder = readFileSync(new URL("../app/api/workers/operator-ladder/route.ts", import.meta.url), "utf8");
  assert.match(ladder, /stubContactIds/, "the stub case is handled");
  assert.match(ladder, /\.is\("company_id", null\)/, "the link never overwrites an existing company_id");
  const resolve = readFileSync(new URL("../app/api/workers/operator-resolve/route.ts", import.meta.url), "utf8");
  assert.match(resolve, /contacts: \{\s*emails: outcome\.contacts/, "the resolve outcome's channels ride surface 3");
  assert.match(resolve, /book_first: bookFirst/, "the response carries the reconciliation");
  const send = readFileSync(new URL("../lib/outreach/send.ts", import.meta.url), "utf8");
  assert.match(send, /stubs_linked/, "the send path counts stub links");
  assert.match(send, /\.update\(\{ company_id: row\.counterparty_id \}\)[\s\S]{0,120}\.is\("company_id", null\)/, "a stub gets its company AT SEND TIME — the upstream prevention");
});
