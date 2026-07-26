/**
 * Oil futures feeds (SOW F7 inputs): Brent + WTI from Yahoo's public chart
 * API — dated, free, no key. Baltic indices and the FFA curve have no free
 * public feed; they remain procurement items and this module says so rather
 * than fabricating them.
 */

export interface OilFeed {
  symbol: string;
  name: string;
  last: number;
  week_ago: number;
  delta_pct: number;
  as_of: string;
  source: string;
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export class MarketFeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketFeedError";
  }
}

/** Parse Yahoo chart JSON into dated closes (nulls dropped, order preserved). */
export function parseChartSeries(payload: unknown): { at: string; close: number }[] {  const chart = payload as { chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] } };
  const r = chart.chart?.result?.[0];
  const ts = r?.timestamp ?? [];
  const closes = r?.indicators?.quote?.[0]?.close ?? [];
  const out: { at: string; close: number }[] = [];
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (typeof c === "number" && c > 0) {
      out.push({ at: new Date(ts[i] * 1000).toISOString().slice(0, 10), close: c });
    }
  }
  return out;
}

/** Latest close vs the close ~7 calendar days back, as a feed. */
export function seriesToFeed(symbol: string, name: string, series: { at: string; close: number }[]): OilFeed | null {
  if (series.length < 2) return null;
  const last = series[series.length - 1];
  const cutoff = Date.parse(last.at) - 6 * 86400_000;
  const weekAgo = [...series].reverse().find((p) => Date.parse(p.at) <= cutoff) ?? series[0];
  return {
    symbol,
    name,
    last: last.close,
    week_ago: weekAgo.close,
    delta_pct: Math.round(((last.close - weekAgo.close) / weekAgo.close) * 10000) / 100,
    as_of: last.at,
    source: "yahoo finance chart (public, unofficial)",
  };
}

/**
 * EIA.gov (US Energy Information Administration) — the production path.
 * Official US-gov daily spot prices, free with a registration key, no
 * aggressive shared-IP limiting (Yahoo 429s Vercel's egress range).
 */
const EIA_SERIES: Record<string, { series: string; name: string }> = {
  "BZ=F": { series: "RBRTE", name: "Brent daily spot" },
  "CL=F": { series: "RWTC", name: "WTI daily spot" },
};

export function parseEiaSeries(payload: unknown): { at: string; close: number }[] {
  const data = (payload as { response?: { data?: { period?: string; value?: number | string | null }[] } }).response?.data ?? [];
  const out: { at: string; close: number }[] = [];
  for (const row of data) {
    const v = typeof row.value === "string" ? Number(row.value) : row.value;
    if (row.period && typeof v === "number" && v > 0) out.push({ at: row.period, close: v });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}

async function fetchOilFeedEia(symbol: "BZ=F" | "CL=F", name: string): Promise<OilFeed> {
  const apiKey = process.env.EIA_API_KEY;
  if (!apiKey) throw new MarketFeedError("EIA_API_KEY not set — falling back to Yahoo");
  const { series } = EIA_SERIES[symbol];
  const url =
    `https://api.eia.gov/v2/petroleum/pri/spt/data/?api_key=${apiKey}` +
    `&facets[series][]=${series}&data[]=value&sort[0][column]=period&sort[0][direction]=desc&length=15`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new MarketFeedError(`EIA ${res.status} for ${symbol}`);
  const seriesData = parseEiaSeries(await res.json());
  const feed = seriesToFeed(symbol, EIA_SERIES[symbol].name, seriesData);
  if (!feed) throw new MarketFeedError(`no usable EIA series for ${symbol}`);
  return { ...feed, source: "EIA.gov (US Energy Information Administration, official)" };
}

export async function fetchOilFeed(symbol: "BZ=F" | "CL=F", name: string): Promise<OilFeed> {
  if (process.env.EIA_API_KEY) {
    try {
      return await fetchOilFeedEia(symbol, name);
    } catch {
      // EIA failure falls through to Yahoo — one honest source down is not both
    }
  }
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1mo`;
  const hosts = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"];
  let lastErr = "";
  for (const host of hosts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${host}${path}`, { signal: AbortSignal.timeout(15_000), headers: { "user-agent": UA } });
      if (res.status === 429) {
        lastErr = `yahoo chart 429 for ${symbol}`;
        await new Promise((r) => setTimeout(r, 2500));
        continue; // shared egress IPs get rate-limited — one retry per host
      }
      if (!res.ok) throw new MarketFeedError(`yahoo chart ${res.status} for ${symbol}`);
      const series = parseChartSeries(await res.json());
      const feed = seriesToFeed(symbol, name, series);
      if (!feed) throw new MarketFeedError(`no usable series for ${symbol} — feed returned no data`);
      return feed;
    }
  }
  throw new MarketFeedError(lastErr || `no oil feed for ${symbol}`);
}

/** Both oil futures, or the honest failure of each independently. */
export async function oilFeeds(): Promise<{ feeds: OilFeed[]; errors: string[] }> {
  const out: OilFeed[] = [];
  const errors: string[] = [];
  for (const [symbol, name] of [["BZ=F", "Brent front future"], ["CL=F", "WTI front future"]] as const) {
    try {
      out.push(await fetchOilFeed(symbol, name));
    } catch (e) {
      errors.push(`${symbol}: ${(e as Error).message}`);
    }
  }
  return { feeds: out, errors };
}

/**
 * Oil futures are TIME-SENSITIVE: consumers fetch them live when they need
 * them, not from a snapshot. The 60 s TTL is only a politeness buffer for
 * bursty callers on the same instance — it never substitutes for a live read.
 */
let oilCache: { at: number; result: { feeds: OilFeed[]; errors: string[] } } | null = null;
const OIL_TTL_MS = 60_000;

export async function oilFeedsLive(): Promise<{ feeds: OilFeed[]; errors: string[]; live: true; cached_at: string }> {
  if (oilCache && Date.now() - oilCache.at < OIL_TTL_MS) {
    return { ...oilCache.result, live: true, cached_at: new Date(oilCache.at).toISOString() };
  }
  const result = await oilFeeds();
  oilCache = { at: Date.now(), result };
  return { ...result, live: true, cached_at: new Date(oilCache.at).toISOString() };
}
