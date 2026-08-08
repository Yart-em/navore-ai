/**
 * X42.33(s) — the company-link backfill for the EXISTING book. X42.15(d)
 * stopped new stubs; this repairs the stock, biggest lane first, and asks
 * the desk about what it cannot link rather than staying silent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASK_THRESHOLD_MSGS, companyBearingDomain, decideLink, indexByDomain, nameFromDomain,
  type BacklogRow,
} from "../lib/discovery/company-link-backfill";

const routeSrc = readFileSync(new URL("../app/api/workers/company-link-backfill/route.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/0096_company_link_backfill.sql", import.meta.url), "utf8");

const row = (o: Partial<BacklogRow> & { msgs: number }): BacklogRow => ({
  contact_id: o.contact_id ?? "c-1",
  contact_name: o.contact_name ?? "A Broker",
  domains: o.domains ?? [],
  msgs: o.msgs,
  own_msgs: o.own_msgs,
});

test("X42.33(s): @lid is NOT a domain — the corpus's largest 'sender domain' never makes a company", () => {
  // 7,389 messages in the book carry an @lid sender: the WhatsApp LID
  // suffix. A naive split-on-@ would have created a company called "Lid".
  const v = companyBearingDomain("lid");
  assert.equal(v.ok, false);
  assert.match(v.reason, /not a domain/);
});

test("X42.33(s): generic webmail and satellite relays derive no company", () => {
  assert.equal(companyBearingDomain("gmail.com").ok, false, "a gmail address is a PERSON");
  assert.equal(companyBearingDomain("yahoo.gr").ok, false);
  assert.equal(companyBearingDomain("mailasail.com").ok, false, "the ship's satellite provider, never the owner");
  assert.equal(companyBearingDomain("interbulkshipping.in").ok, true, "a real company domain passes");
  assert.equal(companyBearingDomain("").ok, false);
  assert.equal(companyBearingDomain(null).ok, false);
});

test("X42.33(s): a known domain LINKS — an identity, never a name resemblance (X29.5)", () => {
  const idx = indexByDomain([{ id: "co-1", name: "Interbulk Shipping", domain: "interbulkshipping.in" }]);
  const v = decideLink(row({ msgs: 2294, domains: ["interbulkshipping.in"] }), idx);
  assert.equal(v.action, "link");
  assert.equal(v.action === "link" && v.company_id, "co-1");
  assert.match(v.reason, /never a name resemblance/);
});

test("X42.33(s): an unknown domain CREATES the company, keyed by the domain", () => {
  const v = decideLink(row({ msgs: 2294, domains: ["interbulkshipping.in"] }), indexByDomain([]));
  assert.equal(v.action, "create");
  assert.equal(v.action === "create" && v.domain, "interbulkshipping.in");
  assert.equal(v.action === "create" && v.name, "Interbulkshipping");
});

test("X42.33(s): an AMBIGUOUS domain refuses and asks — two rows are never guessed between", () => {
  const idx = indexByDomain([
    { id: "co-1", name: "Zygos MCS", domain: "zygosmcs.com" },
    { id: "co-2", name: "Zygos Maritime", domain: "zygosmcs.com" },
  ]);
  const v = decideLink(row({ msgs: 1291, domains: ["zygosmcs.com"] }), idx);
  assert.equal(v.action, "ask", "a duplicate-domain pair is a human's call, not a coin flip");
  assert.match(v.action === "ask" ? v.question : "", /merged/, "the ask offers the real remedy");
});

test("X42.33(s): a HIGH-TRAFFIC unlinkable stub raises a desk question — the silence the SOW names", () => {
  const v = decideLink(row({ msgs: 900, contact_name: "Big Sender", domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(v.action, "ask");
  assert.match(v.action === "ask" ? v.question : "", /900/, "the traffic is quoted, so the desk can rank the ask");
  assert.match(v.action === "ask" ? v.question : "", /Which company is this/);
});

test("X42.33(s): a LOW-traffic unlinkable stub is skipped, never guessed and never noise", () => {
  const v = decideLink(row({ msgs: 3, domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(v.action, "skip");
  assert.match(v.reason, /below the .* ask threshold/);
});

test("X42.33(s): a freemail contact is judged on HER OWN traffic, not the domain's aggregate", () => {
  // gmail.com carries 93 messages across many people in the live book. If
  // the domain total drove the threshold, every gmail contact who ever sent
  // one message would become a desk question and bury the ask surface.
  const oneMessage = decideLink(row({ msgs: 93, own_msgs: 1, domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(oneMessage.action, "skip", "the domain's aggregate is not this person's volume");
  assert.match(oneMessage.reason, /^.*1 messages? from this address/, "and the reason quotes the honest number");

  const realLane = decideLink(row({ msgs: 93, own_msgs: 400, domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(realLane.action, "ask", "a genuinely high-volume freemail counterparty still reaches the desk");
  assert.match(realLane.action === "ask" ? realLane.question : "", /400/);
});

test("X42.33(s): the threshold is the boundary, and it is tunable per call", () => {
  const at = decideLink(row({ msgs: ASK_THRESHOLD_MSGS, domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(at.action, "ask", "at the threshold it asks");
  const below = decideLink(row({ msgs: ASK_THRESHOLD_MSGS - 1, domains: ["gmail.com"] }), indexByDomain([]));
  assert.equal(below.action, "skip");
  const tuned = decideLink(row({ msgs: 10, domains: ["gmail.com"] }), indexByDomain([]), { askThreshold: 5 });
  assert.equal(tuned.action, "ask", "the caller can lower it");
});

test("X42.33(s): a company-bearing domain WINS over the person's freemail on the same contact", () => {
  const idx = indexByDomain([{ id: "co-9", name: "TNS Shipping", domain: "tns-shipping.com" }]);
  const v = decideLink(row({ msgs: 854, domains: ["gmail.com", "tns-shipping.com"] }), idx);
  assert.equal(v.action, "link", "the freemail address never blocks the real one");
  assert.equal(v.action === "link" && v.company_id, "co-9");
});

test("X42.33(s): a contact with no email at all is not an error", () => {
  const v = decideLink(row({ msgs: 5, domains: [] }), indexByDomain([]));
  assert.equal(v.action, "skip");
  const loud = decideLink(row({ msgs: 5000, domains: [] }), indexByDomain([]));
  assert.equal(loud.action, "ask", "but a 5,000-message one still reaches a human");
});

test("X42.33(s): domain indexing is case- and space-insensitive", () => {
  const idx = indexByDomain([{ id: "co-1", name: "X", domain: "  InterBulkShipping.IN " }]);
  assert.equal(decideLink(row({ msgs: 100, domains: ["interbulkshipping.in"] }), idx).action, "link");
});

test("X42.33(s): nameFromDomain produces a visibly derived placeholder", () => {
  assert.equal(nameFromDomain("ocean-robin.cn"), "Ocean Robin");
  assert.equal(nameFromDomain("tns-shipping.com"), "Tns Shipping");
});

test("X42.33(s): the worker links ONLY while still unlinked — never overwrites a human's edit", () => {
  assert.ok(routeSrc.includes('.is("company_id", null)'), "the update is conditional on the row still being a stub");
  assert.ok(routeSrc.includes("never overwritten"), "and says so when it loses the race");
});

test("X42.33(s): a created company joins the index so the next contact links, not re-creates", () => {
  assert.ok(/byDomain\.set\(verdict\.domain/.test(routeSrc),
    "two contacts on one new domain must not make two companies");
});

test("X42.33(s): one-shot AND weekly, and the pass never silently truncates", () => {
  assert.ok(routeSrc.includes("export async function POST"), "the one-shot");
  assert.ok(routeSrc.includes("export async function GET"), "the weekly cron entry");
  assert.ok(routeSrc.includes("CRON_SECRET"), "the cron path is authed on its own secret");
  assert.ok(routeSrc.includes("never a silent cap"), "a full window says the tail exists");
  const vercel = readFileSync(new URL("../vercel.json", import.meta.url), "utf8");
  assert.ok(vercel.includes("/api/workers/company-link-backfill"), "the weekly pass is actually scheduled — a feature with no trigger is not shipped");
});

test("X42.33(s): the migration carries the ask surface and the volume ordering", () => {
  assert.ok(migration.includes("create table if not exists desk_questions"), "the ask has somewhere to land");
  assert.ok(migration.includes("unique (tenant_id, kind, subject)"), "a repeat raise bumps, never duplicates");
  assert.ok(migration.includes("create or replace function company_link_backlog"), "the ordering is one round trip");
  assert.ok(migration.includes("order by msgs desc"), "biggest lane first");
  assert.ok(migration.includes("own_msgs bigint"), "the per-address volume comes back too — a shared domain's aggregate is not one person's");
  assert.ok(migration.includes("c.company_id is null"), "only the stock that needs repair");
  assert.ok(/revoke insert, update, delete on desk_questions from anon, authenticated/.test(migration),
    "the ask table is service-role write only");
});

test("X42.33(s): the domain index is PAGED — a single-request row cap silently mints duplicates", () => {
  // Live proof (2026-08-08): 2,412 companies carry a domain, PostgREST caps a
  // response at 1,000, and the dry run reported "create" for 5 top domains of
  // which 4 were already on file. A real run would have minted duplicates —
  // and decideLink refuses to link through a duplicated domain, so the pass
  // would have manufactured the deadlock the desk question exists to resolve.
  // match a CALL, not the comment that explains the removal
  assert.ok(!/\n\s*\.limit\(20_000\)/.test(routeSrc), "the unpaged 20k read is gone");
  assert.ok(/\.range\(from, from \+ COMPANY_PAGE - 1\)/.test(routeSrc), "the companies read pages");
  assert.ok(routeSrc.includes("did not terminate"), "…with a runaway guard that refuses a PARTIAL index rather than minting duplicates");
  assert.ok(routeSrc.includes("domain index built from"), "the pass reports how much of the book the index actually covers");
});
