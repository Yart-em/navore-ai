/**
 * X55.8 — the operator ladder goes ledger-first (X47.D rung 0 wins over
 * X16.0): rung 0 = THE LEDGER (vessel_ownership + vessel_contacts,
 * TTL-checked at X50.3's OWNERSHIP_FRESH_MS) INSIDE resolveOperatorLadder,
 * before any vendor call. A fresh row answers with provenance `ledger` and
 * zero spend; a stale/absent one falls through to the paid rungs. X16.0's
 * "mailbox xref FIRST" is the older text and lost — the mailbox stays a
 * sort tiebreaker, exactly as the code already makes it (pinned below).
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveOperatorLadder, type LedgerLookupResult } from "../lib/discovery/operator-ladder";
import { OWNERSHIP_FRESH_MS } from "../lib/discovery/ownership";

const REAL_FETCH = globalThis.fetch;
afterEach(() => { globalThis.fetch = REAL_FETCH; });

const freshLedger = (over: Partial<LedgerLookupResult> = {}): LedgerLookupResult => ({
  state: "fresh",
  fetched_at: new Date(Date.now() - 5 * 86_400_000).toISOString(),
  age_days: 5,
  operator: { name: "Campbell Shipping", domain: null, company_imo: 5551234 },
  source: "datalastic_ownership_addon",
  contacts_known: 2,
  ...over,
});

test("rung 0: a FRESH ledger row answers with ZERO vendor calls — provenance ledger, the freshness named", async () => {
  let fetchCalls = 0, ownershipCalls = 0, searchCalls = 0, chatCalls = 0;
  globalThis.fetch = (async () => { fetchCalls++; return new Response("{}"); }) as typeof fetch;
  const r = await resolveOperatorLadder(
    { imo: 9876543, vesselName: "MV ALPHA", tenantId: "t-1" },
    {
      ledgerLookup: async () => freshLedger(),
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: null, reason: "vendor_404" as const }; }) as never,
      search: (async () => { searchCalls++; return []; }) as never,
      chat: (async () => { chatCalls++; return { data: {}, modelId: "t", usage: null }; }) as never,
    },
  );
  assert.equal(r.status, "ledger");
  assert.equal(r.provenance, "ledger", "the answer is marked provenance ledger");
  assert.equal(r.operator!.name, "Campbell Shipping");
  assert.equal(r.operator!.company_imo, 5551234);
  assert.equal(ownershipCalls + searchCalls + chatCalls + fetchCalls, 0, "ZERO vendor spend — the ledger answered (X47.D.25: a ledger hit spends nothing)");
  assert.equal(r.model_calls, 0, "not even the 0b-lite domain ask — the book's answer is free");
  assert.ok(r.ledger, "the freshness rides ON the answer");
  assert.equal(r.ledger!.age_days, 5);
  assert.equal(r.ledger!.contacts_known, 2, "the vessel_contacts side of the ledger is named");
  assert.ok(r.notes.some((n) => /rung 0 ledger/.test(n) && /TTL/.test(n) && /ZERO vendor spend/.test(n)), "the freshness rule is on the record");
});

test("rung 0: a STALE ledger row falls through to the paid rungs — the re-verify named", async () => {
  let ownershipCalls = 0;
  const r = await resolveOperatorLadder(
    { imo: 9000001, vesselName: "MUSKY" },
    {
      ledgerLookup: async () => freshLedger({ state: "stale", age_days: 45, fetched_at: new Date(Date.now() - 45 * 86_400_000).toISOString() }),
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: { commercial_manager: "Canfornav", commercial_manager_imo: null } }; }) as never,
      search: (async () => [{ title: "t", url: "u", snippet: "s", date: null }]) as never,
      chat: (async () => ({ data: { domain: "canfornav.com", class_ok: true, class_reason: null }, modelId: "t", usage: null })) as never,
    },
  );
  assert.equal(ownershipCalls, 1, "past the TTL the paid registry rung fires");
  assert.equal(r.status, "registry");
  assert.equal(r.operator!.name, "Canfornav");
  assert.equal(r.provenance, null, "only the ledger answer wears the ledger provenance");
  assert.ok(r.notes.some((n) => /STALE/.test(n) && /TTL/.test(n)), "the fall-through is named, never silent");
});

test("rung 0: an ABSENT row starts priced, and a failed read fails OPEN and named (X50.3's rule)", async () => {
  let ownershipCalls = 0;
  const r1 = await resolveOperatorLadder(
    { imo: 9000003, vesselName: "DARK HULL" },
    {
      ledgerLookup: async () => ({ state: "absent", fetched_at: null, age_days: null, operator: null, source: null, contacts_known: 0 }),
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: null, reason: "vendor_404" as const }; }) as never,
      search: (async () => []) as never,
    },
  );
  assert.equal(ownershipCalls, 1, "no ledger row → the vendor rung fires");
  assert.equal(r1.status, "unresolved");
  assert.ok(r1.notes.some((n) => n.includes("no vessel_ownership row")), "the empty book is named");

  const r2 = await resolveOperatorLadder(
    { imo: 9000003, vesselName: "DARK HULL" },
    {
      ledgerLookup: async () => { throw new Error("db down"); },
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: null, reason: "vendor_404" as const }; }) as never,
      search: (async () => []) as never,
    },
  );
  assert.equal(ownershipCalls, 2, "a dark ledger read never blocks the ladder");
  assert.equal(r2.status, "unresolved");
  assert.ok(r2.notes.some((n) => /ledger read failed/.test(n) && /fail-open/.test(n)), "the degradation is named, never silent");
});

test("rung 0: a fresh row holding only the SPV shell pierces straight from the book (NEW VICTORY's class) — the paid re-ask skipped", async () => {
  let ownershipCalls = 0;
  const r = await resolveOperatorLadder(
    { imo: 9000002, vesselName: "NEW VICTORY" },
    {
      ledgerLookup: async () => freshLedger({ operator: { name: "VICTORY SHIPPING LTD-MAI", domain: null, company_imo: null } }),
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: null }; }) as never,
      search: (async () => [{ title: "t", url: "u", snippet: "s", date: null }]) as never,
      chat: (async () => ({ data: { company_name: "GMZ Ship Management", domain: "gmz.example", company_imo: null, is_manager_of_spv: true, confidence: 0.9 }, modelId: "t", usage: null })) as never,
    },
  );
  assert.equal(ownershipCalls, 0, "the ledger's fresh row IS the registry's answer — re-buying it says nothing new");
  assert.equal(r.status, "spv_pierced", "the shell routes to the pierce exactly as 0a's did");
  assert.equal(r.operator!.name, "GMZ Ship Management");
  assert.ok(r.notes.some((n) => /holds only the SPV shell/.test(n)), "the ledger-origin shell is named");
});

test("rung 0: a fresh row carrying NO operator is the bought silence — 0a's re-ask skipped, the web shapes run", async () => {
  let ownershipCalls = 0, searches = 0;
  const r = await resolveOperatorLadder(
    { imo: 9000004, vesselName: "SEA HENKE" },
    {
      ledgerLookup: async () => freshLedger({ operator: null }),
      fetchOwnershipImpl: (async () => { ownershipCalls++; return { record: null }; }) as never,
      search: (async () => { searches++; return [{ title: "t", url: "u", snippet: "s", date: null }]; }) as never,
      chat: (async () => ({ data: { company_name: "Henke Shipping", domain: null, company_imo: null, is_manager_of_spv: null, confidence: 0.7 }, modelId: "t", usage: null })) as never,
    },
  );
  assert.equal(ownershipCalls, 0, "the registry's bought answer is silence — no second purchase inside the TTL (X50.3)");
  assert.equal(searches, 1, "0b shape 1 resolves her");
  assert.equal(r.status, "web_shape1");
  assert.ok(r.notes.some((n) => /bought answer is silence/.test(n)), "the skipped re-ask is named");
});

test("wiring: rung 0 precedes the paid rung and rides X50.3's own TTL constant; the route skips the write-back on a ledger hit", () => {
  const mod = readFileSync(new URL("../lib/discovery/operator-ladder.ts", import.meta.url), "utf8");
  assert.ok(mod.indexOf("rung 0 ledger") > 0 && mod.indexOf("rung 0 ledger") < mod.indexOf("0a — the registry add-on"), "rung 0 runs BEFORE 0a");
  assert.ok(mod.includes("OWNERSHIP_FRESH_MS"), "the TTL is X50.3's guard constant, not a new number");
  assert.equal(OWNERSHIP_FRESH_MS, 30 * 86_400_000, "the 30-day ownership volatility class");
  assert.ok(mod.includes("readLedgerLive"), "the live default reads vessel_ownership + vessel_contacts");

  const route = readFileSync(new URL("../app/api/workers/operator-ladder/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes('o.status === "ledger"'), "the route recognizes the ledger outcome");
  assert.ok(route.includes("tenantId: parsed.data.tenant_id"), "the tenant context rides for the vessel_contacts side of the ledger");
  assert.ok(route.includes("ledger_hits"), "the saved spend is counted and audited");
  const ledgerBlock = route.slice(route.indexOf('o.status === "ledger"'), route.indexOf('o.status === "ledger"') + 500);
  assert.doesNotMatch(ledgerBlock, /vessel_ownership"\)\.upsert/, "a ledger hit is never written back — re-stamping fetched_at would make the TTL self-perpetuating");
});

test("X16.0 loses as stamped: the mailbox is a SORT TIEBREAKER, never the ladder's first rung", () => {
  const registry = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  // the tiebreaker, exactly as code already makes it: mailbox_known is the
  // LAST comparator of the willingness sort — cohort and score lead
  const sortIdx = registry.indexOf("Number(y.mailbox_known) - Number(x.mailbox_known)");
  const cohortIdx = registry.indexOf('x.cohort === "A" ? 0 : 1');
  assert.ok(sortIdx > 0, "the mailbox tiebreaker exists");
  assert.ok(cohortIdx > 0 && cohortIdx < sortIdx, "cohort and score outrank the mailbox — it breaks ties, it never leads");
  // the ladder itself carries no mailbox/evidence-first read — rung 0 is the
  // vessel_ownership + vessel_contacts ledger, not the inbox
  const mod = readFileSync(new URL("../lib/discovery/operator-ladder.ts", import.meta.url), "utf8");
  assert.ok(!mod.includes('from("evidence")'), "no mailbox xref rung in the ladder — X16.0's FIRST is dead in code as in the doc");
});
