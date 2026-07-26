/**
 * AIS provider interface + aisstream.io implementation (SOW F4 position layer).
 * Fail-closed without AISSTREAM_API_KEY; a fixture provider keeps the whole
 * downstream path testable.
 */

export interface PositionFix {
  imo: number;
  lat: number;
  lon: number;
  speedKn?: number;
  courseDeg?: number;
  status?: "underway" | "anchored" | "moored";
  observedAt: string;
  source: string;
}

export interface AisProvider {
  readonly source: string;
  latestPositions(imos: number[]): Promise<PositionFix[]>;
}

export class AisNotConfigured extends Error {
  constructor(provider: string) {
    super(`AIS provider ${provider} is not configured — position layer off, matching falls back to ledger claims (documented, not hidden)`);
    this.name = "AisNotConfigured";
  }
}

/** aisstream.io HTTP snapshot endpoint (api key required). */
export class AisstreamProvider implements AisProvider {
  readonly source = "aisstream";
  async latestPositions(imos: number[]): Promise<PositionFix[]> {
    const apiKey = process.env.AISSTREAM_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    if (!imos.length) return [];
    const res = await fetch("https://stream.aisstream.io/v0/snapshot", {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ mmsi: imos }),
    });
    if (!res.ok) throw new Error(`aisstream ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const payload = (await res.json()) as { ships?: Record<string, unknown>[] };
    return (payload.ships ?? []).map((s) => ({
      imo: Number(s.imo ?? s.mmsi),
      lat: Number(s.lat),
      lon: Number(s.lon),
      speedKn: s.sog != null ? Number(s.sog) : undefined,
      courseDeg: s.cog != null ? Number(s.cog) : undefined,
      status: (Number(s.sog ?? 99) < 1 ? "anchored" : "underway") as PositionFix["status"],
      observedAt: String(s.timestamp ?? new Date().toISOString()),
      source: this.source,
    })).filter((f) => isFinite(f.lat) && isFinite(f.lon));
  }
}

/** Deterministic fixture provider for tests and dry runs. */
export class FixtureProvider implements AisProvider {
  readonly source = "fixture";
  constructor(private fixes: PositionFix[]) {}
  async latestPositions(imos: number[]): Promise<PositionFix[]> {
    return this.fixes.filter((f) => imos.includes(f.imo));
  }
}

/**
 * Datalastic REST polling (Market-Execution-SOW X5.2): the no-new-runtime
 * collector — Vercel crons poll the WATCHED FLEET ONLY (active voyages +
 * funnel survivors + open-tonnage claimants), so credit usage stays flat.
 * aisstream's persistent socket remains the upgrade path if stream
 * granularity is ever needed; it cannot live in a serverless function.
 *
 * Response shape is read defensively (lat/lon/sog/cog with fallbacks) — an
 * unreadable vessel is skipped, never fabricated. Verify field names against
 * a live response when the key first lands.
 */
export class DatalasticProvider implements AisProvider {
  readonly source = "datalastic";
  private static CHUNK = 10; // bounded concurrency — their rate limit, our credits

  async latestPositions(imos: number[]): Promise<PositionFix[]> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    if (!imos.length) return [];
    const out: PositionFix[] = [];
    for (let i = 0; i < imos.length; i += DatalasticProvider.CHUNK) {
      const chunk = imos.slice(i, i + DatalasticProvider.CHUNK);
      const fixes = await Promise.all(
        chunk.map(async (imo): Promise<PositionFix | null> => {
          const res = await fetch(`https://api.datalastic.com/api/v0/vessel?api-key=${apiKey}&imo=${imo}`, {
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) throw new Error(`datalastic ${res.status} for imo ${imo}: ${(await res.text()).slice(0, 120)}`);
          const payload = (await res.json()) as { data?: Record<string, unknown> };
          const d = (payload.data ?? payload) as Record<string, unknown>;
          const lat = Number(d.lat ?? d.latitude);
          const lon = Number(d.lon ?? d.longitude);
          if (!isFinite(lat) || !isFinite(lon)) return null; // vessel unseen by the network — skip, never invent a fix
          const sog = d.sog != null ? Number(d.sog) : undefined;
          return {
            imo,
            lat,
            lon,
            speedKn: sog,
            courseDeg: d.cog != null ? Number(d.cog) : undefined,
            status: (sog != null && sog < 1 ? "anchored" : "underway") as PositionFix["status"],
            observedAt: String(d.timestamp ?? d.last_position_time ?? d.updated_at ?? new Date().toISOString()),
            source: this.source,
          };
        }),
      );
      for (const f of fixes) if (f) out.push(f);
    }
    return out;
  }
}

export function defaultProvider(): AisProvider {
  // X5.2: Datalastic REST when the key exists (watched-fleet polling, no new
  // runtime); aisstream snapshot otherwise; fail-closed loudly with neither.
  if (process.env.DATALASTIC_API_KEY) return new DatalasticProvider();
  return new AisstreamProvider();
}
