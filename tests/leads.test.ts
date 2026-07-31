import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isFreemail, LeadBody, FREEMAIL_DOMAINS } from "../lib/leads-validation";

/**
 * The pricing popup's contract: every field a call-back needs, no freemail
 * ever stored, and a honeypot that costs bots a submission and users nothing.
 * These pin the validation the /api/leads route enforces — a silent schema
 * drift here would either strand real leads (400s nobody reports) or fill the
 * table with gmail signups nobody can call.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const VALID = {
  plan: "yearly" as const,
  name: "Oleksandr Borysenko",
  company: "Ukrrichflot",
  phone: "+380503869900",
  email: "o.borysenko@urf.ua",
};

test("a complete, well-formed lead passes", () => {
  const r = LeadBody.safeParse(VALID);
  assert.ok(r.success, JSON.stringify(r.success ? {} : r.error.issues));
});

test("plan is constrained to the two real plans — a pricing click carries intent", () => {
  assert.equal(LeadBody.safeParse({ ...VALID, plan: "monthly" }).success, true);
  assert.equal(LeadBody.safeParse({ ...VALID, plan: "enterprise" }).success, false);
  assert.equal(LeadBody.safeParse({ ...VALID, plan: "" }).success, false);
});

test("phone must carry a country code — the callback is the product", () => {
  assert.equal(LeadBody.safeParse({ ...VALID, phone: "503869900" }).success, false);
  assert.equal(LeadBody.safeParse({ ...VALID, phone: "+380" }).success, false);
  assert.equal(LeadBody.safeParse({ ...VALID, phone: "call me" }).success, false);
});

test("freemail is caught, exactly and as a subdomain", () => {
  assert.equal(isFreemail("trader@gmail.com"), true);
  assert.equal(isFreemail("TRADER@Gmail.com"), true);
  assert.equal(isFreemail("broker@foo.mail.ru"), true);
  assert.equal(isFreemail("desk@company.urf.ua"), false);
  assert.equal(isFreemail("chartering@devbulk.com"), false);
  assert.equal(isFreemail("not-an-email"), false);
  // the blocklist must not accidentally swallow real TLDs
  for (const d of FREEMAIL_DOMAINS) assert.match(d, /\./, `${d} is not a domain`);
});

test("honeypot schema stays permissive — the route pretends success so bots learn nothing", () => {
  assert.equal(LeadBody.safeParse({ ...VALID, website: "" }).success, true);
  assert.equal(LeadBody.safeParse({ ...VALID, website: "http://spam.example" }).success, true);
  const route = read("app/api/leads/route.ts");
  const honeypotBranch = route.slice(route.indexOf("parsed.data.website"), route.indexOf("isFreemail(parsed.data.email)"));
  assert.match(honeypotBranch, /status: "ok"/, "a filled honeypot must fake success, not 400 the bot");
});

test("the route actually enforces the freemail rule and writes only to leads", () => {
  const route = read("app/api/leads/route.ts");
  assert.match(route, /isFreemail\(parsed\.data\.email\)/, "route must gate on isFreemail");
  assert.match(route, /\.from\("leads"\)\.insert/, "route must insert into leads");
  assert.match(route, /parsed\.data\.website/, "route must honor the honeypot");
});

test("the migration locks the table: RLS on, no grants to app roles", () => {
  const sql = read("supabase/migrations/0073_leads.sql");
  assert.match(sql, /create table if not exists leads/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on leads from anon, authenticated/);
  assert.doesNotMatch(sql, /create policy/, "no read policies — dashboard-only until a CRM lane exists");
});
