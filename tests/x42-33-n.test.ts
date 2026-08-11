/**
 * X42.33(n) — the shared resolvePlace: artifact first, gazetteer over 17.5k,
 * coords riding for the router's coordinate-snap; whitespace-tolerant codes;
 * ambiguity refused loudly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolvePlace, codeCandidate } from "../lib/engine/matching/resolve-place";
import { matchPortCode } from "../lib/engine/matching/candidates";
import { runMatchingFunnel } from "../lib/engine/matching/funnel";

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: [string, string, unknown][] = [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "ilike", "select"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "select") filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "ilike") {
            const pattern = String(v ?? "");
            const re = new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", "i");
            return typeof r[col] === "string" && re.test(r[col] as string);
          }
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

const PORTS = [
  { unlocode: "ESVLC", name: "Valencia", country: "ES", geo: "(-0.3245,39.4499)" },
  { unlocode: "NGLOS", name: "Lagos", country: "NG", geo: "(3.406,6.431)" },
  { unlocode: "ESABC", name: "Santa Cruz", country: "ES", geo: "(-16.25,28.47)" },
  { unlocode: "USCRQ", name: "Santa Cruz", country: "US", geo: "(-122.03,36.97)" },
];

test("X42.33(n): artifact first (whitespace-tolerant codes), then gazetteer code, then gazetteer name", async () => {
  const db = fakeDb({ ports: PORTS.map((p) => ({ ...p })) });
  // 1. artifact code — "BD CGP" with a SPACE resolves (the Chittagong lesson)
  const cgp = await resolvePlace(db.client as never, "BD CGP");
  assert.equal(cgp.code, "BDCGP");
  assert.equal(cgp.via, "artifact_code");
  assert.equal(cgp.routable, true);
  // 2. artifact name
  const rot = await resolvePlace(db.client as never, "rotterdam");
  assert.equal(rot.code, "NLRTM");
  assert.equal(rot.via, "artifact_name");
  // 3. gazetteer code the artifact never heard — coords ride for the snap
  const vlc = await resolvePlace(db.client as never, "ESVLC");
  assert.equal(vlc.code, "ESVLC");
  assert.equal(vlc.via, "gazetteer_code");
  assert.equal(vlc.routable, true);
  assert.ok(Math.abs(vlc.lat! - 39.4499) < 0.001 && Math.abs(vlc.lon! - -0.3245) < 0.001, "Valencia's coords");
  assert.ok(vlc.note!.includes("coordinate-snap"), "the provenance is named");
  // 4. gazetteer name
  const lagos = await resolvePlace(db.client as never, "lagos");
  assert.equal(lagos.code, "NGLOS");
  assert.equal(lagos.via, "gazetteer_name");
  // ambiguity refuses, named
  const amb = await resolvePlace(db.client as never, "santa cruz");
  assert.equal(amb.code, null);
  assert.ok(amb.note!.includes("ambiguous") || amb.note!.includes("matches 2"), "never an order-dependent guess");
  // genuinely unknown, stated
  const none = await resolvePlace(db.client as never, "NOWHERE PORT");
  assert.equal(none.code, null);
  assert.ok(none.note!.includes("genuinely unknown"));
});

test("X42.33(n)/X42.34: matchPortCode strips inner whitespace on the code path", () => {
  assert.equal(codeCandidate("BD CGP"), "BDCGP");
  assert.equal(matchPortCode("BD CGP"), "BDCGP", "the space no longer loses Chittagong");
  assert.equal(matchPortCode("constanta"), matchPortCode("Constanta"), "names untouched by the change");
});

test("X42.33(n): a gazetteer-resolved open port prices by coordinate-snap, flagged", () => {
  // Valencia open → Mundra load: ESVLC is NOT in the baked graph — coords route her
  const r = runMatchingFunnel(
    {
      qty_mt: 55000, load_port: "INMUN", disch_port: "BDCHG",
      laycan_from: "2026-08-10", laycan_to: "2026-10-15",
      min_dwt: 55000, max_dwt: 67000,
    },
    [{
      name: "VALENCIA-OPEN", dwt: 60000, built_year: 2014, confidence: 0.9,
      open_port: "ESVLC", open_coords: { lat: 39.4499, lon: -0.3245 }, open_date: "2026-08-01",
    }],
    { now: new Date("2026-08-01T00:00:00Z") },
  );
  assert.equal(r.survivors.length, 1, "she prices — ESVLC is no longer a quarantine");
  assert.ok(r.survivors[0].flags.some((f) => f.includes("coordinate-snap")), "the snap is flagged on the row");
});

/* ── X43 live QA: "Port, Country" is how brokers write a port ── */

test('X43 QA: "Bizerte, Tunisia" resolves — a comma is a DISAMBIGUATOR, not a lookup killer', async () => {
  // Found running three real desk orders end to end (2026-08-09): every one
  // of them lost its discharge port. "Bizerte, Tunisia" normalizes to
  // "bizerte tunisia" and is matched with ilike against a row named
  // "Bizerte" — so it missed, and with it went the reachability circle.
  const db = fakeDb({
    ports: [
      { unlocode: "TNBIZ", name: "Bizerte", country: "TN", geo: "(9.8739,37.2744)" },
      { unlocode: "ESVLC", name: "Valencia", country: "ES", geo: "(-0.3167,39.45)" },
      { unlocode: "VEVLN", name: "Valencia", country: "VE", geo: "(-68.0,10.1667)" },
    ],
  }).client as unknown as Parameters<typeof resolvePlace>[0];

  const bizerte = await resolvePlace(db, "Bizerte, Tunisia");
  assert.equal(bizerte.code, "TNBIZ", "the port segment resolves");
  assert.equal(bizerte.routable, true, "…and carries coordinates, so the circle can be drawn");
  assert.match(bizerte.note!, /Port, Country/, "the note names why this path exists");

  // the country segment DISAMBIGUATES a name that is ambiguous across countries
  const spain = await resolvePlace(db, "Valencia, Spain");
  assert.equal(spain.code, "ESVLC", "Spain picks the Spanish Valencia");
  const venez = await resolvePlace(db, "Valencia, Venezuela");
  assert.equal(venez.code, "VEVLN", "Venezuela picks the Venezuelan one — the same text, two answers, both right");

  // and a country that CONTRADICTS the only match is a refusal, not a relocation
  const wrong = await resolvePlace(db, "Bizerte, Spain");
  assert.equal(wrong.code, null, "a contradicting country refuses rather than silently relocating the port");
  assert.match(wrong.note!, /CONTRADICTS/);
});

test("X43 QA: register_order resolves through the GAZETTEER, not the 178-name artifact", () => {
  // The resolver shipped in X42.33(n) was wired into the lane and NOT into
  // registration — where an order's ports are first set. So every order the
  // desk registered resolved against the routing artifact's 178 names, and
  // any port outside them (Bizerte, Rosario, Latakia, Orlivka) came back
  // "did not resolve to a routable port". That killed the reachability
  // circle, which killed the sweep, which left the order unworkable — while
  // the port sat in the 17,525-row gazetteer the whole time.
  const src = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  const reg = src.slice(src.indexOf("const resolvePort ="), src.indexOf("const load = await resolvePort"));
  assert.ok(reg.includes("await resolvePlace(db, text)"), "registration uses the shared gazetteer-first resolver");
  assert.ok(!/const code = matchPortCode\(text\);/.test(reg), "the artifact-only lookup is gone from registration");
  assert.ok(reg.includes('select("unlocode")'), "the ports FK still binds — a code the table lacks stays text");
});

test("X42.33(n) live-QA: 'Novo' prefix-resolves Novorossiysk — unique shorthand only, ambiguity named", async () => {
  const db = fakeDb({ ports: [
    { unlocode: "RUNVO", name: "Novorossiysk", country: "RU", geo: "(37.77,44.72)" },
    { unlocode: "ESVLC", name: "Valencia", country: "ES", geo: "(-0.3245,39.4499)" },
  ] });
  const novo = await resolvePlace(db.client as never, "Novo");
  assert.equal(novo.code, "RUNVO", "the desk's shorthand for the Black Sea grain port resolves");
  assert.ok(novo.note!.includes("broker-shorthand prefix"), "the expansion is named");
  assert.ok(novo.routable);
  // a shared ≥4-char prefix refuses, named
  const db2 = fakeDb({ ports: PORTS.map((p) => ({ ...p })) });
  const amb = await resolvePlace(db2.client as never, "sant");
  assert.equal(amb.code, null);
  assert.ok(amb.note!.includes("prefixes 2"), "two Santa Cruz ports — never a guess");
});

test("X42.33(n) live-QA: a multi-match shorthand resolves ONLY via the curated alias — computed tiebreaks are dead", async () => {
  // the production shape: five Novo-prefixed gazetteer rows
  const novoRows = [
    { unlocode: "BRNAO", name: "Navegantes do Norte", country: "BR", geo: null },
    { unlocode: "RUNVO", name: "Novorossiysk", country: "RU", geo: "(37.77,44.72)" },
    { unlocode: "RUNDK", name: "Novodvinsk", country: "RU", geo: null },
    { unlocode: "RUNMK", name: "Novomoskovsk", country: "RU", geo: null },
  ];
  // no alias row → ambiguous, named, and the note points at port_aliases
  const bare = fakeDb({ ports: novoRows.map((r) => ({ ...r })), port_aliases: [] });
  const amb = await resolvePlace(bare.client as never, "Novo");
  assert.equal(amb.code, null);
  assert.ok(amb.note!.includes("port_aliases"), "the refusal names the curation table — no trading-set tiebreak anymore");
  // the curated alias resolves, outranking every computed match
  const db = fakeDb({ ports: novoRows.map((r) => ({ ...r })), port_aliases: [{ alias: "novo", unlocode: "RUNVO", note: "desk shorthand" }] });
  const novo = await resolvePlace(db.client as never, "Novo");
  assert.equal(novo.code, "RUNVO");
  assert.ok(novo.note!.includes("alias table"), "curated, named");
  assert.ok(novo.routable, "coords ride for the vendor route");
});

test("X42.33(n): a MISSING alias table degrades, never kills the run (the 13:17 price-death lesson)", async () => {
  const db = {
    from: (t: string) => t === "port_aliases"
      ? { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: { message: "Could not find the table 'public.port_aliases' in the schema cache" } }) }) }) }
      : fakeDb({ ports: PORTS.map((p) => ({ ...p })) }).client.from(t),
  };
  const r = await resolvePlace(db as never, "ESVLC");
  assert.equal(r.code, "ESVLC", "the computed ladder still answers");
  const miss = await resolvePlace(db as never, "Novo");
  assert.equal(miss.code, null, "no alias → ambiguity still refuses");
  assert.ok(miss.note!.includes("port_aliases unreadable"), "the degraded ladder is NAMED, never silent");
});

test("the re-ask doctrine: ambiguous resolutions carry CANDIDATES the planner can offer", async () => {
  const db = fakeDb({ ports: PORTS.map((p) => ({ ...p })), port_aliases: [] });
  const amb = await resolvePlace(db.client as never, "sant");
  assert.equal(amb.code, null);
  assert.ok(Array.isArray(amb.candidates) && amb.candidates.length === 2, "the two Santa Cruz ports ride the refusal");
  assert.ok(amb.candidates!.some((c) => c.code === "ESVLC" || c.name === "Valencia") === false, "only the actual matches");
  assert.ok(amb.candidates!.every((c) => c.code && c.name), "code + name per candidate");
});

test("the re-ask doctrine: the planner prompt owns the rule and register_order returns needs_clarification", () => {
  const prompts = readFileSync(new URL("../lib/copilot/prompts/index.ts", import.meta.url), "utf8");
  assert.ok(prompts.includes("needs_clarification"), "P-PLAN names the clarification contract");
  assert.ok(/never register or match on an unresolved place/.test(prompts), "the never-proceed rule is written");
  const dispatch = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  assert.ok(dispatch.includes("needs_clarification"), "register_order returns the structured clarification");
});
