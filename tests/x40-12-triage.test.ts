/**
 * Copilot's three-vessel owner-resolve triage (Artem, 2026-08-06): all three
 * REAL bugs — the dead enrich-contacts lane (phantom created_at), the 0a
 * domain starvation, and the X39.1 tier inversion (HIGHLAND A / YALISSA).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveOperatorLadder } from "../lib/discovery/operator-ladder";
import { operatorTierDecision } from "../lib/discovery/tier-guard";

// ── Bug 1: the dead lane — the phantom column is gone and the rotation is real ──

test("Bug 1: enrich-contacts no longer queries a phantom column, and the rotation stamps enriched_at", () => {
  const src = readFileSync(new URL("../app/api/workers/enrich-contacts/route.ts", import.meta.url), "utf8");
  const companiesQuery = src.slice(src.indexOf('.from("companies")'), src.indexOf('.from("companies")') + 700);
  assert.doesNotMatch(companiesQuery, /\.select\([^)]*created_at/, "the phantom select that killed EVERY call since landing is gone");
  assert.doesNotMatch(companiesQuery, /\.order\("created_at"/, "the phantom order is gone too");
  assert.match(companiesQuery, /enriched_at/, "the rotation rides a column that exists");
  assert.match(companiesQuery, /\.order\("enriched_at", \{ ascending: true, nullsFirst: true \}\)/, "never-enriched first, deterministic");
  assert.match(src, /\.update\(\{ enriched_at: new Date\(\)\.toISOString\(\) \}\)/, "coverage is stamped — the rotation means something");
  assert.match(src, /out\.state === "adjudicated" \|\| out\.vendor\.submitted > 0/, "a batch that died before covering stamps nothing");
});

// ── Bug 2: the 0a domain starvation ──

const ownershipHit = (rec: Record<string, unknown>) => () => Promise.resolve({ record: rec, reason: undefined } as never);
const pages = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `p${i}`, url: `https://co.example/fleet`, snippet: "fleet page", date: null }));

test("Bug 2: a registry-named operator gets a domain from the 0b-lite lookup — discovery is no longer starved", async () => {
  const chats: { system: string; user: string }[] = [];
  const r = await resolveOperatorLadder(
    { imo: 9081729, vesselName: "YALISSA" },
    {
      fetchOwnershipImpl: ownershipHit({ commercial_manager: "Rimas Shipping Ltd", commercial_manager_imo: 6043364 }) as never,
      search: () => Promise.resolve(pages(3)),
      chat: ((o: { system: string; user: string }) => {
        chats.push({ system: o.system, user: o.user });
        return Promise.resolve({ data: { domain: "rimas.gr" }, modelId: "test", usage: null });
      }) as never,
    },
  );
  assert.equal(r.status, "registry");
  assert.equal(r.operator?.domain, "rimas.gr", "0a used to return domain:null and SKIP the only resolver — the gate starved");
  assert.equal(r.operator?.company_imo, 6043364);
  assert.ok(chats[0].system.includes("NAME is known"), "the lite ask is name-anchored, cheaper than a full 0b");
});

test("Bug 2: an aggregator domain from 0b-lite is rejected, and a no-page lookup is named — never dark", async () => {
  const r1 = await resolveOperatorLadder(
    { imo: 9081729, vesselName: "YALISSA" },
    {
      fetchOwnershipImpl: ownershipHit({ commercial_manager: "Rimas Shipping Ltd", commercial_manager_imo: 6043364 }) as never,
      search: () => Promise.resolve(pages(2)),
      chat: (() => Promise.resolve({ data: { domain: "vesselfinder.com" }, modelId: "test", usage: null })) as never,
    },
  );
  assert.equal(r1.operator?.domain, null, "the database the model read is NOT the company domain");
  assert.ok(r1.notes.some((n) => n.includes("rejected")));

  const r2 = await resolveOperatorLadder(
    { imo: 9081729, vesselName: "YALISSA" },
    {
      fetchOwnershipImpl: ownershipHit({ commercial_manager: "Rimas Shipping Ltd", commercial_manager_imo: 6043364 }) as never,
      search: () => Promise.resolve([]),
      chat: (() => Promise.reject(new Error("never called"))) as never,
    },
  );
  assert.equal(r2.operator?.domain, null);
  assert.ok(r2.notes.some((n) => n.includes("0b-lite: no pages")), "a failed lite lookup is named, never silent");
});

// ── Bug 3: the tier guard ──

test("Bug 3: HIGHLAND A's class — a conflicting web name/IMO mints NOTHING; agreement attaches under the hard identity", () => {
  // the registry names AJ Maritime (co-IMO 6262765); the web resolved a
  // competing name with no IMO → conflict, never a clean entity
  const d1 = operatorTierDecision({ registryName: "AJ Maritime", registryImo: 6262765, webName: "SEAS LAND SHIP MANAGEMENT", webImo: null });
  assert.deepEqual(d1, { action: "conflict", kind: "name", registryName: "AJ Maritime" });

  // the web verified a DIFFERENT hard IMO → hard conflict
  const d2 = operatorTierDecision({ registryName: "AJ Maritime", registryImo: 6262765, webName: "AJ Maritime", webImo: 1111111 });
  assert.deepEqual(d2, { action: "conflict", kind: "hard_imo", registryName: "AJ Maritime" });

  // same name under the registry's IMO → attach under the hard identity
  const d3 = operatorTierDecision({ registryName: "AJ Maritime", registryImo: 6262765, webName: "aj  maritime", webImo: null });
  assert.deepEqual(d3, { action: "attach", wantedImo: 6262765 }, "spelling differs but identity holds (the alias path's class)");

  // the web's own hard IMO wins when the registry has none
  const d4 = operatorTierDecision({ registryName: null, registryImo: null, webName: "New Co", webImo: 777 });
  assert.deepEqual(d4, { action: "attach", wantedImo: 777 });

  // YALISSA's class: same company by name → attach under the registry IMO
  const d5 = operatorTierDecision({ registryName: "Rimas Shipping Ltd", registryImo: 6043364, webName: "Rimas Shipping Ltd", webImo: null });
  assert.deepEqual(d5, { action: "attach", wantedImo: 6043364 });
});

test("Bug 3: the route returns registry_answer on a verifier rejection (never a bare downgrade) and short-circuits a fresh registry row", () => {
  const src = readFileSync(new URL("../app/api/workers/operator-resolve/route.ts", import.meta.url), "utf8");
  assert.match(src, /status: "registry_answer"/, "a registry answer is the response, not a downgrade");
  assert.match(src, /web_outcome/, "the web's rejection rides as context, never the hull's state");
  assert.match(src, /30 \* 86_400_000/, "a fresh registry row (≤30d) short-circuits the spend");
  assert.match(src, /operatorTierDecision\(/, "the tier guard is called before anything is written");
  assert.match(src, /status: "tier_conflict"/, "the conflict is a named status, with not_minted on the response");
});
