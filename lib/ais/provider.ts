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
  /** AIS-reported draught at fix time, metres (X14.2; crew-set, sticky). */
  draughtM?: number;
  observedAt: string;
  source: string;
}

export interface PositionBatch {
  fixes: PositionFix[];
  /** Per-vessel failures, loud — never a silent skip. */
  errors: string[];
}

/** X14.1: a vessel found by an area sweep, from AIS static data. */
export interface DiscoveredVessel {
  imo: number | null;
  mmsi: number | null;
  name: string | null;
  /** AIS ship_type text ("Bulk Carrier", "General Cargo") — a hint, not a class */
  typeText: string | null;
  dwt: number | null;
  lat: number;
  lon: number;
  draughtM: number | null;
  destinationText: string | null;
  observedAt: string;
}

export interface SweepArea {
  key: string;
  latMin: number; latMax: number;
  lonMin: number; lonMax: number;
}

export interface DiscoveryBatch {
  vessels: DiscoveredVessel[];
  errors: string[];
}

export interface AisProvider {
  readonly source: string;
  latestPositions(imos: number[]): Promise<PositionBatch>;
  /** X14.1: area/type discovery. Optional — a provider without an area
   *  endpoint says so by OMISSION (the sweep skips it loudly, never fakes
   *  discovery by polling the fleet list). */
  areaSweep?(area: SweepArea, opts?: { smallTonnageOnly?: boolean }): Promise<DiscoveryBatch>;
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
  constructor(private fixes: PositionFix[], private discovered: DiscoveredVessel[] = []) {}
  async latestPositions(imos: number[]): Promise<PositionBatch> {
    return { fixes: this.fixes.filter((f) => imos.includes(f.imo)), errors: [] };
  }
  async areaSweep(area: SweepArea): Promise<DiscoveryBatch> {
    return {
      vessels: this.discovered.filter((v) => v.lat >= area.latMin && v.lat <= area.latMax && v.lon >= area.lonMin && v.lon <= area.lonMax),
      errors: [],
    };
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
            const draught = d.draught ?? d.draft ?? d.draught_m;
            return {
              imo,
              lat,
              lon,
              speedKn: sog,
              courseDeg: d.cog != null ? Number(d.cog) : undefined,
              draughtM: draught != null && isFinite(Number(draught)) ? Number(draught) : undefined,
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

  /**
   * X14.1: area discovery via Datalastic's in-area endpoint. NOTE — the exact
   * endpoint/field names are coded to Datalastic's documented `vessel_inarea`
   * shape and read defensively; VERIFY against a live response on the first
   * real sweep and adjust the mapping, never the contract (an unreadable
   * field yields an error entry, never an invented vessel).
   */
  async areaSweep(area: SweepArea, opts?: { smallTonnageOnly?: boolean }): Promise<DiscoveryBatch> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    const url =
      `https://api.datalastic.com/api/v0/vessel_inarea?api-key=${apiKey}` +
      `&lat_min=${area.latMin}&lat_max=${area.latMax}&lon_min=${area.lonMin}&lon_max=${area.lonMax}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return { vessels: [], errors: [`area ${area.key}: datalastic ${res.status}: ${(await res.text()).slice(0, 120)}`] };
      const payload = (await res.json()) as { data?: Record<string, unknown>[] };
      const rows = Array.isArray(payload.data) ? payload.data : [];
      const vessels: DiscoveredVessel[] = [];
      const errors: string[] = [];
      // Number("") is 0 — an empty-string field would pass isFinite and mint
      // a synthetic identity key (IMO 0 / a 0,0° fix). Guard the trim first.
      const num = (x: unknown): number | null => {
        if (x == null) return null;
        if (typeof x === "string" && x.trim() === "") return null;
        const n = Number(x);
        return isFinite(n) ? n : null;
      };
      // an identity number can never be zero (IMO ≥ 1M, MMSI is 9 digits) —
      // a numeric zero is the vendor's null, not an identity (round-2 LOW)
      const idNum = (x: unknown): number | null => {
        const n = num(x);
        return n != null && n > 0 ? n : null;
      };
      for (const d of rows) {
        const lat = num(d.lat ?? d.latitude);
        const lon = num(d.lon ?? d.longitude);
        if (lat == null || lon == null) { errors.push(`area ${area.key}: a row without position was dropped`); continue; }
        const ts = d.timestamp ?? d.last_position_time ?? d.updated_at;
        if (!ts) { errors.push(`area ${area.key}: a row without a timestamp was dropped — freshness is never fabricated`); continue; }
        const tsStr = String(ts);
        const dwt = num(d.dwt) ?? num(d.deadweight);
        // the small-tonnage filter is CLIENT-side: no verified vendor param
        // exists for it, and an invented one is silently ignored (round-1)
        if (opts?.smallTonnageOnly && dwt != null && dwt > 30_000) continue;
        vessels.push({
          imo: idNum(d.imo),
          mmsi: idNum(d.mmsi),
          name: (d.name as string) ?? (d.vessel_name as string) ?? null,
          typeText: (d.type as string) ?? (d.ship_type as string) ?? null,
          dwt,
          lat, lon,
          draughtM: num(d.draught ?? d.draft),
          destinationText: (d.destination as string) ?? null,
          observedAt: /([zZ]|[+-]\d{2}:?\d{2})\s*$/.test(tsStr) ? tsStr : `${tsStr.replace(" ", "T")}Z`,
        });
      }
      return { vessels, errors };
    } catch (e) {
      return { vessels: [], errors: [`area ${area.key}: ${(e as Error).message}`] };
    }
  }
}

export function defaultProvider(): AisProvider {
  // X5.2: Datalastic REST when the key exists (watched-fleet polling, no new
  // runtime). With no key the provider fails closed loudly — there is no
  // aisstream-REST fallback (the endpoint was fictitious).
  if (process.env.DATALASTIC_API_KEY) return new DatalasticProvider();
  return new DatalasticProvider(); // throws AisNotConfigured inside — one honest path
}
