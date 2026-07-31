/**
 * Name → IMO registry growth (0072 / the X30.4 gap).
 *
 * The LADY ANNA fixture is the LIVE vessel_find response, probe-verified
 * 2026-07-31. Seven ships share the name; exactly one is the 5,269 dwt general
 * cargo vessel a broker meant. It is kept verbatim because it exhibits every
 * failure mode this lane must survive at once: MMSI-only rows with no IMO, a
 * sailing yacht, a passenger boat, a fishing vessel, and a SECOND general
 * cargo ship of a different size. Name alone is a one-in-seven guess.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adjudicate,
  toCandidate,
  findByName,
  DWT_TOLERANCE,
  type FindCandidate,
} from "../lib/pipeline/vessel-find";

const LADY_ANNA: FindCandidate[] = [
  { imo: 9523756, mmsi: 305073300, name: "LADY ANNA", deadweight: 5269, year_built: 2008, country_iso: "AG", type: "Cargo", type_specific: "General Cargo" },
  { imo: null, mmsi: 265818680, name: "LADY ANNA", deadweight: null, year_built: 2000, country_iso: "SE", type: "Sailing", type_specific: "Sailing Vessel" },
  { imo: null, mmsi: 635171183, name: "LADY ANNA", deadweight: null, year_built: null, country_iso: "AQ", type: "Passenger", type_specific: "Passenger" },
  { imo: 9624811, mmsi: 246838000, name: "LADY ANNA", deadweight: 3700, year_built: 2012, country_iso: "NL", type: "Cargo", type_specific: "General Cargo" },
  { imo: 9242833, mmsi: 367098770, name: "LADY ANNA", deadweight: null, year_built: 2000, country_iso: "US", type: "Fishing", type_specific: "Fishing Vessel" },
  { imo: null, mmsi: 367142780, name: "LADY ANNA", deadweight: null, year_built: null, country_iso: "US", type: null, type_specific: "Unspecified" },
];

test("picks the one ship whose deadweight corroborates the message", () => {
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: LADY_ANNA });
  assert.equal(v.decision, "merge");
  assert.equal(v.imo, 9523756);
  assert.ok(v.confidence >= 0.9, "must clear MERGE_CONFIDENCE to link");
});

test("tolerates a broker's rounded dwt inside the tolerance", () => {
  // "abt 5,000 dwt" for a 5,269 dwt ship — ~5% out, still her
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5000, candidates: LADY_ANNA });
  assert.equal(v.imo, 9523756);
  assert.ok(Math.abs(5000 - 5269) / 5269 <= DWT_TOLERANCE);
});

test("does not merge the 3,700 dwt namesake when 5,269 was stated", () => {
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: LADY_ANNA });
  assert.notEqual(v.imo, 9624811);
});

test("refuses to merge on a name alone — no stated dwt is never an identity", () => {
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: null, candidates: LADY_ANNA });
  assert.equal(v.decision, "ambiguous");
  assert.equal(v.imo, null);
  // the shortlist still reaches the merge queue — that is the improvement
  assert.ok(v.shortlist.length > 0);
});

test("never merges an MMSI-only row (MMSI is reassignable, so it is a claim)", () => {
  const mmsiOnly = LADY_ANNA.filter((c) => c.imo == null);
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: mmsiOnly });
  assert.equal(v.decision, "none");
  assert.equal(v.imo, null);
});

test("drops non-dry-cargo namesakes rather than treating them as near misses", () => {
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: LADY_ANNA });
  assert.ok(v.shortlist.every((c) => c.type_specific !== "Sailing Vessel"));
  assert.ok(v.shortlist.every((c) => c.type_specific !== "Fishing Vessel"));
});

test("reports none when nothing sits in the stated size band", () => {
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 60000, candidates: LADY_ANNA });
  assert.equal(v.decision, "none");
  assert.match(v.reason, /none within/);
});

test("breaks a same-size tie on an exact name, without a model call", () => {
  const twins: FindCandidate[] = [
    { ...LADY_ANNA[0], imo: 111, name: "LADY ANNA" },
    { ...LADY_ANNA[0], imo: 222, name: "LADY ANNA II" },
  ];
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: twins });
  assert.equal(v.decision, "merge");
  assert.equal(v.imo, 111);
});

test("stays ambiguous when neither name nor size separates two ships", () => {
  const twins: FindCandidate[] = [
    { ...LADY_ANNA[0], imo: 111, name: "LADY ANNA" },
    { ...LADY_ANNA[0], imo: 222, name: "LADY ANNA" },
  ];
  const v = adjudicate({ statedName: "LADY ANNA", statedDwt: 5269, candidates: twins });
  assert.equal(v.decision, "ambiguous");
  assert.equal(v.imo, null);
  assert.equal(v.shortlist.length, 2);
});

test("reads `deadweight`, not `dwt` — the vendor always sends dwt: null", () => {
  const c = toCandidate({ imo: "9523756", mmsi: "305073300", name: "LADY ANNA", deadweight: 5269, dwt: null, year_built: "2008" });
  assert.equal(c.deadweight, 5269);
  assert.equal(c.imo, 9523756);
  assert.equal(c.year_built, 2008);
});

test("treats empty strings as absent rather than as 0", () => {
  const c = toCandidate({ imo: "", deadweight: "", name: "  " });
  assert.equal(c.imo, null);
  assert.equal(c.deadweight, null);
  assert.equal(c.name, null);
});

test("sends a widened dwt band so a marginal candidate is not excluded vendor-side", async () => {
  const seen: string[] = [];
  const fake = (async (url: string) => {
    seen.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { vessels: [] } }) };
  }) as unknown as typeof fetch;
  await findByName("LADY ANNA", 5269, { fetchImpl: fake, apiKey: "k" });
  const u = new URL(seen[0]);
  // ±15% at the vendor, ±10% at the decision — the margin is deliberate
  assert.equal(u.searchParams.get("deadweight_min"), String(Math.floor(5269 * 0.85)));
  assert.equal(u.searchParams.get("deadweight_max"), String(Math.ceil(5269 * 1.15)));
  assert.equal(u.searchParams.get("fuzzy"), "0");
  assert.equal(u.searchParams.get("name"), "LADY ANNA");
});

test("escalates to fuzzy only after an exact search finds nothing", async () => {
  const fuzzies: (string | null)[] = [];
  const fake = (async (url: string) => {
    const f = new URL(String(url)).searchParams.get("fuzzy");
    fuzzies.push(f);
    const vessels = f === "1" ? [{ imo: 1, name: "GOLDEN LION I", deadweight: 5000 }] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { vessels } }) };
  }) as unknown as typeof fetch;
  const r = await findByName("GOLDEN LION", 5000, { fetchImpl: fake, apiKey: "k" });
  assert.deepEqual(fuzzies, ["0", "1"]);
  assert.equal(r.fuzzyUsed, true);
  assert.equal(r.candidates.length, 1);
});

test("omits the band entirely when no dwt was stated", async () => {
  const seen: string[] = [];
  const fake = (async (url: string) => {
    seen.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { vessels: [] } }) };
  }) as unknown as typeof fetch;
  await findByName("ALPHA", null, { fetchImpl: fake, apiKey: "k" });
  assert.equal(new URL(seen[0]).searchParams.get("deadweight_min"), null);
});

test("surfaces a vendor error instead of returning an empty result set", async () => {
  const fake = (async () => ({ ok: false, status: 429, text: async () => "rate limited" })) as unknown as typeof fetch;
  await assert.rejects(
    () => findByName("ALPHA", 5000, { fetchImpl: fake, apiKey: "k" }),
    /429/,
  );
});

test("credits reported equal vessels found — the band is the cost control", async () => {
  const fake = (async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ data: { vessels: [{ imo: 1, deadweight: 5000 }, { imo: 2, deadweight: 5100 }] } }),
  })) as unknown as typeof fetch;
  const r = await findByName("ALPHA", 5000, { fetchImpl: fake, apiKey: "k" });
  assert.equal(r.credits, 2);
});
