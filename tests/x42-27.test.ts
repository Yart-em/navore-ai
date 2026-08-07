/**
 * X42.27 — single-pass extraction + gazetteer-verified port normalisation +
 * coordinates on rows. The verifier's behavior is tested against a fake
 * ports table; the extraction contract and validation rules are pinned at
 * the source (the model path itself is the eval canary's).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyPortClaim, PORT_GEO_SANITY_NM } from "../lib/engine/matching/port-verify";
import { parseLocodeCoords, parseGazetteer } from "../tools/gazetteer-load";
import { FactSchema } from "../lib/pipeline/extract";
import { fakeSupabase } from "./fake-supabase";

const extractSrc = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
const batchSrc = readFileSync(new URL("../lib/pipeline/extract-batch.ts", import.meta.url), "utf8");
const dispatchSrc = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
const migrationSrc = readFileSync(new URL("../supabase/migrations/0090_order_port_coords.sql", import.meta.url), "utf8");

/* ── (b) the gazetteer tooling ── */

test("X42.27(b): parseLocodeCoords reads the UNECE format, guards the hemispheres", () => {
  assert.deepEqual(parseLocodeCoords("4230N 00131E"), { lat: 42.5, lon: 1.5167 });
  assert.deepEqual(parseLocodeCoords("2220N 09150E"), { lat: 22.3333, lon: 91.8333 }, "Chattogram's real row");
  assert.equal(parseLocodeCoords("3442S 01831W")!.lat < 0, true);
  assert.equal(parseLocodeCoords(undefined), null);
  assert.equal(parseLocodeCoords("garbage"), null);
});

test("X42.27(b): the loader keeps SEAPORTS only (the function flag's first digit)", () => {
  const csv = "Change,Country,Location,Name,NameWoDiacritics,Subdivision,Status,Function,Date,IATA,Coordinates,Remarks\n" +
    ",MA,JFL,Jorf Lasfar,Jorf Lasfar,,RL,1-3-----,1101,,,\n" +
    ",AD,ALV,Andorra la Vella,Andorra la Vella,,AI,--34-6--,0601,,4230N 00131E,\n" +
    ",BD,CGP,Chattogram,Chattogram,10,AI,1--45---,1901,,2220N 09150E,\n";
  const rows = parseGazetteer(csv);
  assert.equal(rows.length, 2, "the inland city (no port function) is out");
  assert.deepEqual(rows.map((r) => r.unlocode).sort(), ["BDCGP", "MAJFL"]);
  assert.deepEqual(rows.find((r) => r.unlocode === "BDCGP"), { unlocode: "BDCGP", name: "Chattogram", country: "BD", lat: 22.3333, lon: 91.8333 });
  assert.equal(rows.find((r) => r.unlocode === "MAJFL")!.lat, null, "Jorf Lasfar carries no UNECE coords — the artifact supplies them");
});

/* ── (b) the verifier ── */

test("X42.27(b): a fabricated UN/LOCODE is rejected loudly; a real one verifies with GAZETTEER geo", async () => {
  const { db } = fakeSupabase({
    ports: [{ unlocode: "BDCGP", name: "Chattogram", country: "BD", geo: "(91.8333,22.3333)" }],
  });
  const bad = await verifyPortClaim(db as never, { text: "Chittagong", unlocode: "BDXXX" });
  assert.equal(bad.status, "text_only");
  if (bad.status === "text_only") assert.match(bad.reason, /not in the UNECE gazetteer/);

  const good = await verifyPortClaim(db as never, { text: "Chittagong", unlocode: "bdcgp", lat: 22.31, lon: 91.8 });
  assert.equal(good.status, "verified");
  if (good.status === "verified") {
    assert.equal(good.code, "BDCGP");
    assert.equal(good.lat, 22.3333, "the gazetteer's geo wins, never the model's");
  }
});

test("X42.27(b): model coords past the sanity band keep the text and flag loudly", async () => {
  const { db } = fakeSupabase({
    ports: [{ unlocode: "NLRTM", name: "Rotterdam", country: "NL", geo: "(4.5,51.9)" }],
  });
  const v = await verifyPortClaim(db as never, { text: "Rotterdam", unlocode: "NLRTM", lat: -23.9, lon: -46.3 }); // Santos coords
  assert.equal(v.status, "text_only");
  if (v.status === "text_only") assert.match(v.reason, new RegExp(`sanity band`));
  assert.equal(PORT_GEO_SANITY_NM, 60, "the SOW's band");
});

test("X42.27(b): name+country verifies; an ambiguous name keeps text (honest-null doctrine)", async () => {
  const { db } = fakeSupabase({
    ports: [
      { unlocode: "MAJFL", name: "Jorf Lasfar", country: "MA", geo: null },
      { unlocode: "BRSSZ", name: "Santos", country: "BR", geo: "(-46.3,-23.9)" },
    ],
  });
  const byName = await verifyPortClaim(db as never, { text: "Jorf Lasfar", name: "Jorf Lasfar", country: "Morocco" });
  assert.equal(byName.status, "verified");
  if (byName.status === "verified") assert.equal(byName.code, "MAJFL");
  const missing = await verifyPortClaim(db as never, { text: "Nowhere Port", name: "Nowhere Port", country: "Morocco" });
  assert.equal(missing.status, "text_only");
});

/* ── (a) the single-pass contract ── */

test("X42.27(a): the Fact schema carries model-assigned fact_type + port claims", () => {
  const ok = FactSchema.safeParse({
    fact_type: "cargo_order", subject: "wheat", value: 40000, unit: "mt", currency: null, dwt: null,
    laycan_from: "2026-08-18", laycan_to: "2026-08-20", load_port: "MAJFL", disch_port: "BDCGP",
    indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
    comm_adcom_pct: 1.25, comm_broker_pct: null, comm_total_pct: 2.5, qty_max: null, gear_required: null,
    ports: [{ text: "Jorf Lasfar", name: "Jorf Lasfar", country: "MA", unlocode: "MAJFL", lat: null, lon: null }],
    confidence: 0.9, null_reason: null,
  });
  assert.ok(ok.success, JSON.stringify(ok.success ? {} : ok.error.issues.slice(0, 2)));
  // a pre-v0.5 payload (no fact_type, no ports) still parses — fact_type
  // defaults null, and the band rejects it loudly rather than filing a
  // guessed type
  const legacy = FactSchema.parse({
    subject: "MV X", value: null, unit: null, currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: null, disch_port: null,
    confidence: 0.5, null_reason: null,
  });
  assert.equal(legacy.fact_type, null);
  assert.deepEqual(legacy.ports, []);
});

test("X42.27(a): one pass, the eval seam filters, validation rules exist in the band", () => {
  assert.ok(extractSrc.includes("export async function extractEnvelopeFromText"), "the single-pass entry exists");
  assert.ok(extractSrc.includes("env.facts.filter((f) => f.fact_type === factType)"), "the eval seam filters the SAME envelope — one code path, never a copy");
  assert.ok(extractSrc.includes("minimum-viable-order rule"), "the MV-order rule");
  assert.ok(extractSrc.includes("message.is_own_origin"), "the own-origin guard");
  assert.ok(extractSrc.includes("verifyPortClaim(db, claim)"), "claims verified in the band");
  assert.ok(extractSrc.includes('EXTRACTOR_VERSION = "extract-v0.'), "the version stamps the v0.x envelope contract (v0.6 = X42.33 tolerance/SF/cubic fields)");
  assert.ok(batchSrc.includes("extractEnvelopeBatch"), "the batch path is one envelope call per group");
  assert.ok(!batchSrc.includes("extractFactsBatch"), "the per-type batch call is gone");
});

/* ── (c) coordinates on rows ── */

test("X42.27(c): the migration carries the four coord columns and the register path writes them", () => {
  for (const col of ["load_lat", "load_lon", "disch_lat", "disch_lon"]) assert.ok(migrationSrc.includes(col), col);
  assert.ok(dispatchSrc.includes("portCoordsAny(db, load.code)"), "register resolves the centre");
  assert.ok(dispatchSrc.includes("load_lat: loadGeo?.lat ?? null"), "and writes it");
  assert.ok(extractSrc.includes("ports_verified"), "the evidence payload carries the verification trail");
});
