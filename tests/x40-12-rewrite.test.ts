/**
 * X40.12's rewrite — the corrected vendor mechanics, the phone doctrine, the
 * book check, and the operator ladder. Executed with fakes throughout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BetterContactClient, toVendorRecord } from "../lib/contacts/enrichment-vendor";
import { parsePhone, dedupePhones } from "../lib/contacts/phones";
import { isAggregatorDomain, isSpvShape, resolveOperatorLadder } from "../lib/discovery/operator-ladder";

/* ── X40.12a: the corrected wire shape ── */

test("the enrichment flags are TOP-LEVEL booleans and data[] carries only the whitelisted fields", async () => {
  let seenBody: Record<string, unknown> | null = null;
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") seenBody = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ id: "b-1" }), { status: 200 });
  }) as typeof fetch;
  const c = new BetterContactClient({ apiKey: "k", fetchImpl });
  await c.enrichBulk([{ name: "Kostas Andrikopoulos", linkedin_url: "https://www.linkedin.com/in/k-a", company_domain: "equinox-maritime.com", title: "Head - dry bulk commercial operations", email: "should-not-pass@x.com" }]);
  assert.equal(seenBody!.enrich_email_address, true, "siblings of data, never per-contact (the zero-phones trap)");
  assert.equal(seenBody!.enrich_phone_number, true);
  const row = (seenBody!.data as Record<string, unknown>[])[0];
  assert.equal(row.first_name, "Kostas");
  assert.equal(row.last_name, "Andrikopoulos");
  assert.equal(row.company_domain, "equinox-maritime.com");
  assert.equal((row.custom_fields as { title: string }).title, "Head - dry bulk commercial operations");
  assert.equal(row.email, undefined, "email is not a whitelisted field — dropped, never sent");
  assert.equal(row.title, undefined, "title rides custom_fields only");
});

test("toVendorRecord: company_name falls back when no domain; undefined never ships", () => {
  const r = toVendorRecord({ name: "A B", company_name: "Acme Shipping" });
  assert.equal(r.company, "Acme Shipping");
  assert.equal(r.company_domain, undefined);
  const bare = toVendorRecord({});
  assert.deepEqual(bare, {});
});

test("Lead Finder is async with nested filters, and a non-terminating job is never a zero result", async () => {
  const calls: { url: string; body?: unknown }[] = [];
  let polls = 0;
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "POST") {
      assert.ok(u.includes("/api/v2/lead_finder/async"), "the corrected path (the 404 finding was wrong paths)");
      return new Response(JSON.stringify({ id: "lf-1" }), { status: 200 });
    }
    polls++;
    if (polls < 3) return new Response(JSON.stringify({ status: "running" }), { status: 200 });
    return new Response(JSON.stringify({ status: "done", data: [{ first_name: "Kostas", last_name: "A", lead_job_title: "Chartering manager", linkedin_url: "https://www.linkedin.com/in/k-a" }] }), { status: 200 });
  }) as typeof fetch;
  const c = new BetterContactClient({ apiKey: "k", fetchImpl });
  const r = await c.leadFinder({ name: "Equinox", domain: "equinox-maritime.com" });
  assert.equal(r.status, "ok");
  assert.equal(r.people[0].name, "Kostas A");
  const postBody = calls[0].body as { filters: { company: { include: string[] } } };
  assert.deepEqual(postBody.filters.company.include, ["equinox-maritime.com"], "filters nest INSIDE each field");
});

test("over-100 submissions throw upstream of the vendor (the cap is the vendor's, the chunk is ours)", async () => {
  const c = new BetterContactClient({ apiKey: "k", fetchImpl: (async () => new Response("{}")) as typeof fetch });
  await assert.rejects(() => c.enrichBulk(Array.from({ length: 101 }, () => ({ name: "x y" }))), /100/);
});

/* ── X40.12aa: the phone doctrine ── */

test("E.164 is the only key; formatting inflation collapses; classification decides the route", () => {
  const a = parsePhone("+971 4 3599955", "AE")!;
  const b = parsePhone("+97143599955", "AE")!;
  assert.equal(a.e164, b.e164, "the two raw forms are ONE number");
  assert.equal(a.e164, "+97143599955");
  const d = dedupePhones(["+971 4 3599955", "+97143599955", "+90 532 616 55 63", "not a number"], "AE");
  assert.equal(d.unparseable, 1);
  assert.equal(d.unique.length, 2, "the two +971 forms collapse to one; junk drops");
  assert.ok(d.whatsapp_capable >= 1);
  const mobile = parsePhone("+90 532 616 55 63", "TR")!;
  assert.equal(mobile.whatsapp_capable, true, "a mobile is a messaging route");
  assert.equal(mobile.is_switchboard, false);
});

/* ── 0a/0b/0c: the ladder ── */

test("the aggregator blacklist rejects ship-database domains in code", () => {
  assert.equal(isAggregatorDomain("magicport.ai"), true);
  assert.equal(isAggregatorDomain("www.vesselfinder.com"), true);
  assert.equal(isAggregatorDomain("bulk"), true, "a bare fragment is not a domain");
  assert.equal(isAggregatorDomain("equinox-maritime.com"), false);
  assert.equal(isAggregatorDomain(null), false);
});

test("the SPV shape: name echoes vessel, flag suffix, no domain", () => {
  assert.equal(isSpvShape({ company_name: "SATURN MARINE", vessel_name: "SATURN J", has_domain: false }), true);
  assert.equal(isSpvShape({ company_name: "VICTORY SHIPPING LTD-MAI", vessel_name: "NEW VICTORY", has_domain: false }), true);
  assert.equal(isSpvShape({ company_name: "Dalga Kargo", vessel_name: "BOS BROOK", has_domain: true }), false, "a real domain says not-a-shell");
  assert.equal(isSpvShape({ company_name: "Brook Ocean Shipping", vessel_name: "BOS BROOK", has_domain: false }), false, "a manager name is not a shell — the fleet-prefix trick finds HER, it does not mark her");
});

test("the ladder: registry first; a silent registry re-asks before dark; the SPV pierces to its manager", async () => {
  // 0a returns a real operator → no FULL 0b shape, only the name-anchored
  // 0b-lite domain lookup (the old "zero calls" spec was the defect itself:
  // domain:null on every registry hit starved contact discovery)
  const r1 = await resolveOperatorLadder(
    { imo: 9876543, vesselName: "MV ALPHA" },
    {
      fetchOwnershipImpl: async () => ({ record: { commercial_manager: "Campbell Shipping", commercial_manager_imo: 5551234 } as never }),
      search: (async () => [{ title: "t", url: "u", snippet: "s", date: null }]) as never,
      chat: (async () => ({ data: { domain: "campbellshipping.com" }, modelId: "t", usage: null })) as never,
    },
  );
  assert.equal(r1.status, "registry");
  assert.equal(r1.operator!.name, "Campbell Shipping");
  assert.equal(r1.operator!.domain, "campbellshipping.com", "0b-lite resolves the domain — enrich-contacts' gate is no longer starved");
  assert.equal(r1.model_calls, 1, "one name-anchored ask, never the full 0b spend");

  // registry silent, shape 1 null, shape 2 resolves — re-ask before dark
  let searches = 0;
  const r2 = await resolveOperatorLadder(
    { imo: 9000001, vesselName: "MUSKY" },
    {
      fetchOwnershipImpl: async () => ({ record: null, reason: "vendor_404" as const }),
      search: (async () => {
        searches++;
        return [{ title: "t", url: "u", snippet: "s", date: null }];
      }) as never,
      chat: (async (opts: { user: string }) => {
        const shape = searches; // 1st call = shape1, 2nd = shape2
        return { data: {
          company_name: shape === 1 ? null : "Canfornav",
          domain: null, company_imo: null, is_manager_of_spv: null, confidence: 0.8,
        }, modelId: "t", usage: null };
      }) as never,
    },
  );
  assert.equal(r2.status, "web_shape2", "the re-ask recovered her (Canfornav for MUSKY, 4 Aug)");
  assert.equal(r2.operator!.name, "Canfornav");
  assert.ok(searches === 2);

  // the SPV shape routes to the pierce — and the aggregator domain dies in code
  const r3 = await resolveOperatorLadder(
    { imo: 9000002, vesselName: "NEW VICTORY" },
    {
      fetchOwnershipImpl: async () => ({ record: { commercial_manager: "VICTORY SHIPPING LTD-MAI" } as never }),
      search: (async () => [{ title: "t", url: "u", snippet: "s", date: null }]) as never,
      chat: (async () => ({ data: { company_name: "GMZ Ship Management", domain: "magicport.ai", company_imo: null, is_manager_of_spv: true, confidence: 0.9 }, modelId: "t", usage: null })) as never,
    },
  );
  assert.equal(r3.status, "spv_pierced", "the shell was pierced to the manager");
  assert.equal(r3.operator!.name, "GMZ Ship Management");
  assert.equal(r3.operator!.domain, null);
  assert.equal(r3.domain_rejected, "magicport.ai", "the database the model read is not the company's domain");
});

test("the ladder: unresolved only after every applicable shape", async () => {
  const r = await resolveOperatorLadder(
    { imo: 9000003, vesselName: "DARK HULL" },
    {
      fetchOwnershipImpl: async () => ({ record: null, reason: "empty_result" as const }),
      search: (async () => []) as never,
    },
  );
  assert.equal(r.status, "unresolved");
  assert.ok(r.notes.some((n) => n.includes("re-ask")), "the doctrine is on the record");
});
