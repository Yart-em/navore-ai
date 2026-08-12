/**
 * X46.4 — live bunker prices: ONE read path for the fuel number.
 *
 * The source is bulugo.com's own JSON endpoint, https://bulugo.com/prices.json
 * (verified 2026-08-12: { lastUpdated, ports: [{ name, country, region,
 * fuels: { VLSFO|MGO|IFO380|LSMGO: { price, currency:"USD", unit:"MT",
 * price_min, price_max, price_change } } }] } — 94 ports, 4 regions,
 * refreshed ~2h; robots.txt allows the fetch; the page loads these exact
 * figures by JavaScript from this URL). The refresh worker appends to
 * bunker_prices; consumers read through bunkerQuote — the TCT estimator
 * (/api/engine/estimate), the matching env's bunkerPrice() (lane-run) and
 * run_estimate all ride it, so the lanes never diverge on the fuel number.
 *
 * The staleness chain is never silent:
 *   1. the hub's latest row, fresh (≤12h) — basis names port + as-of;
 *   2. the hub's latest row, STALE — last-known, served with the age NAMED;
 *   3. feed dark (no covered hub, no row for the grade) → BUNKER_PRICE_USD
 *      env, labelled;
 *   4. the config fallback ($620 flat, the voyage.ts convention), labelled.
 * A live-looking number with a dead feed behind it is the failure mode.
 */
import { matchPortCode } from "@/lib/engine/matching/candidates";
import { portCoordsAny } from "@/lib/ais/reachability";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";

export const BULUGO_PRICES_URL = "https://bulugo.com/prices.json";
/** Past this age a price is last-known: served, with the age NAMED on the basis. */
export const BUNKER_STALE_HOURS = 12;

export type BunkerGrade = "vlsfo" | "mgo" | "ifo380";
const GRADE_LABEL: Record<BunkerGrade, string> = { vlsfo: "VLSFO", mgo: "MGO", ifo380: "IFO380" };

export interface BunkerQuote {
  usd: number;
  /** the full basis string — the SAME string every consumer shows. */
  basis: string;
  source: "bulugo" | "bulugo_stale" | "env" | "fallback";
  /** the bulugo port serving the price (null on the fallback chain). */
  hub: string | null;
  as_of: string | null;
  age_hours: number | null;
}

/** Minimal db shape — the read path never needs more than from() (portCoordsAny's own convention). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (t: string) => any };

const asOfFmt = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}Z`;

/** Every port the feed currently covers (the append-only table's distinct names). */
async function coveredPorts(db: Db): Promise<{ ports: { port: string; port_code: string | null }[]; error: string | null }> {
  const { data, error } = await db.from("bunker_prices_latest").select("port, port_code");
  if (error) return { ports: [], error: error.message };
  const seen = new Map<string, string | null>();
  for (const r of data ?? []) {
    const p = r as { port: string; port_code: string | null };
    if (!seen.has(p.port)) seen.set(p.port, p.port_code);
  }
  return { ports: [...seen.entries()].map(([port, port_code]) => ({ port, port_code })), error: null };
}

async function coordsOf(db: Db, portOrCode: string): Promise<{ lat: number; lon: number } | null> {
  const code = matchPortCode(portOrCode) ?? portOrCode.trim().toUpperCase();
  return portCoordsAny(db, code);
}

/**
 * Which hub serves this voyage: the given bunkering hub when covered, else
 * the nearest covered hub to the route's endpoints by great-circle. A port
 * with no covered hub returns null with the reason named — the caller falls
 * to the chain, and the basis says why.
 */
export async function resolveBunkerHub(
  db: Db,
  opts: { hub?: string | null; load?: string | null; disch?: string | null },
): Promise<{ hub: string; note: string } | { hub: null; reason: string }> {
  const { ports, error } = await coveredPorts(db);
  if (error) return { hub: null, reason: `bunker_prices read failed (${error})` };
  if (ports.length === 0) return { hub: null, reason: "bulugo feed dark — no covered port in bunker_prices" };

  if (opts.hub) {
    const wanted = opts.hub.trim().toLowerCase();
    const byName = ports.find((p) => p.port.toLowerCase() === wanted);
    const code = byName ? null : matchPortCode(opts.hub);
    const byCode = byName == null && code != null ? ports.find((p) => p.port_code === code) : undefined;
    const hit = byName ?? byCode;
    if (hit) return { hub: hit.port, note: "the voyage's bunkering hub" };
    return { hub: null, reason: `bunkering hub "${opts.hub}" is not bulugo-covered` };
  }

  const loadCoords = opts.load ? await coordsOf(db, opts.load) : null;
  const dischCoords = opts.disch ? await coordsOf(db, opts.disch) : null;
  if (!loadCoords && !dischCoords) {
    return { hub: null, reason: `no route endpoint resolves to coordinates (load ${opts.load ?? "—"}, disch ${opts.disch ?? "—"})` };
  }
  let best: { port: string; nm: number; via: string } | null = null;
  const unresolved: string[] = [];
  for (const p of ports) {
    if (!p.port_code) { unresolved.push(p.port); continue; }
    const c = await portCoordsAny(db, p.port_code);
    if (!c) { unresolved.push(p.port); continue; }
    const dLoad = loadCoords ? greatCircleNm([loadCoords.lat, loadCoords.lon], [c.lat, c.lon]) : Infinity;
    const dDisch = dischCoords ? greatCircleNm([dischCoords.lat, dischCoords.lon], [c.lat, c.lon]) : Infinity;
    const nm = Math.min(dLoad, dDisch);
    if (best == null || nm < best.nm) best = { port: p.port, nm, via: dLoad <= dDisch ? `load ${opts.load}` : `disch ${opts.disch}` };
  }
  if (!best) return { hub: null, reason: "no covered port resolves to coordinates (gazetteer gap)" };
  return { hub: best.port, note: `nearest hub to route (${Math.round(best.nm)}nm from ${best.via})` };
}

/** The ONE read path. Every consumer shows quote.basis verbatim. */
export async function bunkerQuote(
  db: Db,
  opts: {
    hub?: string | null;
    load?: string | null;
    disch?: string | null;
    /** grade follows the vessel's ECA/scrubber context where known; VLSFO default. */
    grade?: BunkerGrade;
    /** the caller's config fallback (cfg.bunker_price_fallback_usd). */
    fallbackUsd?: number;
    now?: Date;
  },
): Promise<BunkerQuote> {
  const grade = opts.grade ?? "vlsfo";
  const label = GRADE_LABEL[grade];
  const now = opts.now ?? new Date();
  const fallbackUsd = opts.fallbackUsd ?? 620; // the voyage.ts convention

  const chain = (reason: string): BunkerQuote => {
    const env = process.env.BUNKER_PRICE_USD;
    if (env != null && Number.isFinite(Number(env))) {
      return { usd: Number(env), basis: `env BUNKER_PRICE_USD $${Number(env)}/mt (${reason})`, source: "env", hub: null, as_of: null, age_hours: null };
    }
    return {
      usd: fallbackUsd,
      basis: `fallback $${fallbackUsd} flat (the voyage.ts convention; ${reason})`,
      source: "fallback", hub: null, as_of: null, age_hours: null,
    };
  };

  const hub = await resolveBunkerHub(db, opts);
  if (hub.hub == null) return chain(hub.reason);

  const { data: row, error } = await db
    .from("bunker_prices_latest")
    .select("port, grade, usd_mt, as_of")
    .eq("port", hub.hub)
    .eq("grade", grade)
    .maybeSingle();
  if (error) return chain(`bunker_prices read failed (${error.message})`);
  if (!row) return chain(`no bulugo ${label} row for ${hub.hub}`);

  const r = row as { port: string; grade: string; usd_mt: number; as_of: string };
  const usd = Number(r.usd_mt);
  const ageH = (now.getTime() - Date.parse(r.as_of)) / 3_600_000;
  const ageTxt = Number.isFinite(ageH) ? Math.round(ageH) : null;
  const base = `${label} $${usd}/mt — bulugo ${r.port}, as-of ${asOfFmt(r.as_of)} (${hub.note})`;
  if (ageTxt != null && ageTxt > BUNKER_STALE_HOURS) {
    return {
      usd, basis: `${base} — LAST-KNOWN, ${ageTxt}h old (the feed is silent since)`, source: "bulugo_stale",
      hub: r.port, as_of: r.as_of, age_hours: ageTxt,
    };
  }
  return { usd, basis: base, source: "bulugo", hub: r.port, as_of: r.as_of, age_hours: ageTxt };
}

/* ─────────────────────────── the refresh lane ─────────────────────────── */

export interface BunkerRefreshStats {
  as_of: string | null;
  ports_seen: number;
  rows_written: number;
  /** ports our gazetteer cannot code — NAMED, never silently uncoded. */
  uncoded_ports: string[];
  /** feed rows skipped (non-USD, non-positive, unknown grade) — named, never dropped quietly. */
  skipped: string[];
  errors: string[];
}

interface BulugoFuel { price?: unknown; currency?: unknown; unit?: unknown }
interface BulugoPort { name?: unknown; country?: unknown; region?: unknown; fuels?: Record<string, BulugoFuel> }

/** The page's own endpoint, parsed with every drop named. Injectable fetch for tests. */
export async function runBunkerRefresh(
  db: Db,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<BunkerRefreshStats> {
  const stats: BunkerRefreshStats = { as_of: null, ports_seen: 0, rows_written: 0, uncoded_ports: [], skipped: [], errors: [] };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(BULUGO_PRICES_URL, {
    headers: { "user-agent": "navore-bunker-refresh/1.0 (hub prices for voyage estimates; 3h poll)", accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`bulugo prices fetch: HTTP ${res.status}`);
  const body = (await res.json()) as { lastUpdated?: unknown; ports?: BulugoPort[] };
  if (typeof body?.lastUpdated !== "string" || !Array.isArray(body.ports)) {
    throw new Error("bulugo prices: unexpected shape — no lastUpdated/ports (the endpoint changed; the chain falls back labelled)");
  }
  const asOf = new Date(body.lastUpdated);
  if (Number.isNaN(asOf.getTime())) throw new Error(`bulugo prices: unparseable lastUpdated "${body.lastUpdated}"`);
  stats.as_of = asOf.toISOString();

  const rows: Record<string, unknown>[] = [];
  for (const p of body.ports) {
    if (typeof p?.name !== "string" || p.name.trim() === "") { stats.skipped.push("a port row with no name"); continue; }
    stats.ports_seen++;
    const code = matchPortCode(p.name);
    if (!code) stats.uncoded_ports.push(p.name);
    const fuels = p.fuels ?? {};
    for (const [fuelKey, fuel] of Object.entries(fuels)) {
      const grade = fuelKey.toLowerCase();
      if (!["vlsfo", "mgo", "ifo380", "lsmgo"].includes(grade)) { stats.skipped.push(`${p.name}: unknown grade ${fuelKey}`); continue; }
      if (fuel?.currency !== "USD") { stats.skipped.push(`${p.name} ${fuelKey}: currency ${String(fuel?.currency)} — not USD`); continue; }
      const price = typeof fuel.price === "number" ? fuel.price : Number(fuel.price);
      if (!Number.isFinite(price) || price <= 0) { stats.skipped.push(`${p.name} ${fuelKey}: no usable price`); continue; }
      rows.push({
        port: p.name, port_code: code, region: typeof p.region === "string" ? p.region : null,
        grade, usd_mt: price, as_of: stats.as_of, source: "bulugo",
      });
    }
  }

  // append-only: the (port, grade, as_of) key dedupes a re-fetch of the same
  // window; history is never overwritten
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { error } = await db.from("bunker_prices").upsert(chunk, { onConflict: "port,grade,as_of", ignoreDuplicates: true });
    if (error) { stats.errors.push(`upsert: ${error.message}`); return stats; }
    stats.rows_written += chunk.length;
  }
  return stats;
}
