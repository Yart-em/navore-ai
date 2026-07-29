import type { AisProvider, PositionBatch, PositionFix } from "./provider";
import { AisNotConfigured } from "./provider";

/**
 * ShipFinder (Elane new platform) AIS provider — X22 vendor doctrine.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * VERIFIED against https://docs.shipfinder.com (2026-07-29) and the SOW key
 * registry (X22.3): this is the NEW platform (api.elaneglobal.com, paths
 * /v1/<Dataset>/<Method>, auth ?key=, envelope {status, msg, data}, 0=ok).
 * The LEGACY host (api.shipxy.com, /apicall/v3/*) is a DIFFERENT generation
 * with a separate key namespace — it answers status 9 ("key不存在") to
 * new-platform keys. Never fall back to it.
 *
 * Per-endpoint KEY SCOPE (X22.1 rule 4 — key validity ≠ dataset scope):
 *   /v1/AIS/*           VERIFIED LIVE (SOW X22.3: VesselFlagInfo probe-passed).
 *   /v1/History/*       status 21 "No service usage permission" — paid grant
 *                       PENDING. historyTrack() throws WITHOUT calling: a
 *                       status-21 answer is an incident to surface, never a
 *                       fallback cue and never a silent skip.
 *
 * Documented shapes used below (doc page ids in each method's comment):
 *   VesselPositionSingle  docs.shipfinder.com/428990613e0 — data: mmsi, imo,
 *                         call_sign, ship_name, ship_type, draught, dest,
 *                         destcode, eta, navistat, lat, lng, sog, cog, hdg,
 *                         last_time.
 *   VesselSearch          docs.shipfinder.com/428749512e0 — unlimited calls;
 *                         match_type 1=name 2=callsign 3=mmsi 5=imo.
 *                         DOC BUG: the page's example uses the legacy
 *                         /apicall/v3/ path — the table's /v1/AIS/VesselSearch
 *                         is the wired path.
 *   VesselFlagInfo        docs.shipfinder.com/429919472e0 — data.registry.
 *   VesselHistoryTrack    docs.shipfinder.com/430346103e0 — NOT WIRED
 *                         (status 21). Its required-but-easily-missed param
 *                         is `simplift_level` (verbatim typo in the spec).
 *
 * Status codes (docs.shipfinder.com/8401497m0): 6 expired, 7 locked,
 * 9 key missing, 12 volume exceeded, 14 unbound domain, 21 NO DATASET GRANT,
 * 28 track window exceeded, 100 parameter error.
 */

const BASE = "https://api.elaneglobal.com";

export class ShipFinderNotConfigured extends AisNotConfigured {
  constructor() {
    super("shipfinder");
  }
}

export class ShipFinderGrantMissing extends Error {
  constructor(dataset: string) {
    super(
      `ShipFinder key has NO GRANT for the ${dataset} dataset (vendor status 21 "No service usage permission"). ` +
      `This is a scope gap on a VALID key, not an auth failure — console open.shipfinder.com or support@elaneglobal.com. ` +
      `Not called, per X22.1's key-scope rule; surface the gap, never work around it.`,
    );
    this.name = "ShipFinderGrantMissing";
  }
}

interface SfEnvelope<T> {
  status: number;
  msg?: string;
  total?: number;
  data: T;
}

const num = (x: unknown): number | null => {
  if (x == null || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const txt = (x: unknown): string | null =>
  typeof x === "string" && x.trim() ? x.trim() : null;

async function sfGet<T>(path: string, params: Record<string, string>): Promise<T> {
  const key = process.env.SHIPFINDER_API_KEY;
  if (!key) throw new ShipFinderNotConfigured();
  const qs = new URLSearchParams({ key, ...params }).toString();
  const res = await fetch(`${BASE}${path}?${qs}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`shipfinder ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const env = (await res.json()) as SfEnvelope<T>;
  if (env.status === 21) throw new ShipFinderGrantMissing(path.split("/")[2] ?? path);
  if (env.status !== 0) {
    throw new Error(`shipfinder status ${env.status}: ${env.msg ?? "no message"}`);
  }
  return env.data;
}

export class ShipFinderProvider implements AisProvider {
  readonly source = "shipfinder";

  /** docs/428990613e0 — one position per MMSI (imo resolved via VesselSearch first). */
  async latestPositions(imos: number[]): Promise<PositionBatch> {
    const fixes: PositionFix[] = [];
    const errors: string[] = [];
    for (const imo of imos) {
      try {
        const mmsi = await this.resolveMmsi(imo);
        if (mmsi == null) { errors.push(`imo ${imo}: not found via VesselSearch (match_type 5)`); continue; }
        const d = await sfGet<Record<string, unknown>>("/v1/AIS/VesselPositionSingle", { mmsi: String(mmsi) });
        const lat = num(d.lat);
        const lon = num(d.lng);
        if (lat == null || lon == null) { errors.push(`imo ${imo}: no position in response`); continue; }
        const observedAt = txt(d.last_time);
        if (!observedAt) { errors.push(`imo ${imo}: no last_time — freshness is never fabricated`); continue; }
        const speed = num(d.sog);
        fixes.push({
          imo,
          lat, lon,
          speedKn: speed ?? undefined,
          courseDeg: num(d.cog) ?? undefined,
          draughtM: num(d.draught) ?? undefined,
          destinationText: txt(d.destcode) ?? txt(d.dest) ?? undefined,
          status: (speed != null && speed < 1 ? "anchored" : "underway") as PositionFix["status"],
          observedAt,
          source: this.source,
        });
      } catch (e) {
        errors.push(`imo ${imo}: ${(e as Error).message}`);
      }
    }
    return { fixes, errors };
  }

  /** docs/428749512e0 — imo → mmsi (match_type 5). Unlimited per the docs. */
  async resolveMmsi(imo: number): Promise<number | null> {
    const rows = await sfGet<Record<string, unknown>[]>("/v1/AIS/VesselSearch", { keywords: String(imo), max: "10" });
    const hit = (rows ?? []).find((r) => num(r.imo) === imo);
    return hit ? num(hit.mmsi) : null;
  }

  /** docs/429919472e0 — the flag-state registry name (VERIFIED LIVE per SOW X22.3). */
  async flagOf(mmsi: number): Promise<string | null> {
    const d = await sfGet<Record<string, unknown>>("/v1/AIS/VesselFlagInfo", { mmsi: String(mmsi) });
    return txt(d.registry);
  }

  /**
   * docs/430346103e0 — NOT WIRED. The key's History-dataset grant is pending
   * (vendor status 21, live-verified per SOW X22.3). X22.1 rule 4: a key
   * that authenticates on one dataset may be unauthorized on another, so
   * this throws WITHOUT calling — the grant gap is surfaced, never probed
   * around. Wire it the day the grant lands, against the doc's own shape
   * (params incl. the required-but-typo'd `simplift_level`).
   */
  async historyTrack(): Promise<never> {
    throw new ShipFinderGrantMissing("History");
  }
}
