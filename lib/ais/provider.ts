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

export function defaultProvider(): AisProvider {
  return new AisstreamProvider();
}
