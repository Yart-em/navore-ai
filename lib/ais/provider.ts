/**
 * AIS provider interface + implementations (SOW F4 position layer, X5.2).
 * Fail-closed without a configured provider; a fixture provider keeps the
 * whole downstream path testable.
 *
 * Bug-bounty notes:
 * - The old `AisstreamProvider` POSTed to an aisstream REST "snapshot"
 *   endpoint that does not exist (aisstream is websocket-only) — a fallback
 *   that could only ever fail. It is DELETED, not patched: if a persistent
 *   collector is ever wanted it lives outside serverless (SOW X5.2), not in
 *   a pretend REST call.
 * - `latestPositions` returns per-vessel errors alongside fixes: one bad IMO
 *   (404/429/timeout) must never cost the whole fleet's tick.
 * - A payload without a timestamp yields NO fix (never fabricate
 *   observedAt=now and pass it off as fresh).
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

export interface PositionBatch {
  fixes: PositionFix[];
  /** Per-vessel failures, loud — never a silent skip. */
  errors: string[];
}

export interface AisProvider {
  readonly source: string;
  latestPositions(imos: number[]): Promise<PositionBatch>;
}

export class AisNotConfigured extends Error {
  constructor(provider: string) {
    super(`AIS provider ${provider} is not configured — position layer off, matching falls back to ledger claims (documented, not hidden)`);
    this.name = "AisNotConfigured";
  }
}

/** Deterministic fixture provider for tests and dry runs. */
export class FixtureProvider implements AisProvider {
  readonly source = "fixture";
  constructor(private fixes: PositionFix[]) {}
  async latestPositions(imos: number[]): Promise<PositionBatch> {
    return { fixes: this.fixes.filter((f) => imos.includes(f.imo)), errors: [] };
  }
}

/**
 * Datalastic REST polling (Market-Execution-SOW X5.2): the no-new-runtime
 * collector — Vercel crons poll the WATCHED FLEET ONLY (active voyages +
 * funnel survivors + open-tonnage claimants), so credit usage stays flat.
 *
 * Response shape is read defensively (lat/lon/sog/cog with fallbacks) — an
 * unreadable vessel is an ERROR ENTRY, never an invented fix. Verify field
 * names against a live response when the key first lands.
 */
export class DatalasticProvider implements AisProvider {
  readonly source = "datalastic";
  private static CHUNK = 10; // bounded concurrency — their rate limit, our credits

  async latestPositions(imos: number[]): Promise<PositionBatch> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    const fixes: PositionFix[] = [];
    const errors: string[] = [];
    for (let i = 0; i < imos.length; i += DatalasticProvider.CHUNK) {
      const chunk = imos.slice(i, i + DatalasticProvider.CHUNK);
      const results = await Promise.all(
        chunk.map(async (imo): Promise<PositionFix | null> => {
          try {
            const res = await fetch(`https://api.datalastic.com/api/v0/vessel?api-key=${apiKey}&imo=${imo}`, {
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) throw new Error(`datalastic ${res.status}: ${(await res.text()).slice(0, 120)}`);
            const payload = (await res.json()) as { data?: Record<string, unknown> };
            const d = (payload.data ?? payload) as Record<string, unknown>;
            const lat = Number(d.lat ?? d.latitude);
            const lon = Number(d.lon ?? d.longitude);
            if (!isFinite(lat) || !isFinite(lon)) {
              errors.push(`imo ${imo}: vessel unseen by the network (no position in response)`);
              return null;
            }
            const ts = d.timestamp ?? d.last_position_time ?? d.updated_at;
            if (!ts) {
              errors.push(`imo ${imo}: position has no timestamp — dropped, never passed off as fresh`);
              return null;
            }
            // Datalastic stamps UTC ("2026-07-26 09:00:00") WITHOUT an offset —
            // passing it verbatim lets Postgres guess the session zone. Their
            // format is declared UTC, so make the zone explicit, never a guess.
            const tsStr = String(ts);
            const observedAt = /([zZ]|[+-]\d{2}:?\d{2})\s*$/.test(tsStr)
              ? tsStr
              : `${tsStr.replace(" ", "T")}Z`;
            const sog = d.sog != null ? Number(d.sog) : undefined;
            return {
              imo,
              lat,
              lon,
              speedKn: sog,
              courseDeg: d.cog != null ? Number(d.cog) : undefined,
              status: (sog != null && sog < 1 ? "anchored" : "underway") as PositionFix["status"],
              observedAt,
              source: this.source,
            };
          } catch (e) {
            errors.push(`imo ${imo}: ${(e as Error).message}`);
            return null;
          }
        }),
      );
      for (const f of results) if (f) fixes.push(f);
    }
    return { fixes, errors };
  }
}

export function defaultProvider(): AisProvider {
  // X5.2: Datalastic REST when the key exists (watched-fleet polling, no new
  // runtime). With no key the provider fails closed loudly — there is no
  // aisstream-REST fallback (the endpoint was fictitious).
  if (process.env.DATALASTIC_API_KEY) return new DatalasticProvider();
  return new DatalasticProvider(); // throws AisNotConfigured inside — one honest path
}
