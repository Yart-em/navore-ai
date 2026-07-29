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
 *   /v1/AIS/*           VERIFIED LIVE (probe 2026-07-29: position/flag/search).
 *   /v1/History/*       VERIFIED LIVE 2026-07-29 — the SOW's status-21 scope
 *                       gap was closed at the vendor console (historyTrack
 *                       returns real fixes). A REVOKED grant maps back to the
 *                       named grant error (status 21 branch in sfGet) — scope
 *                       is verified per call, never assumed from key validity.
 *
 *   last_time is EPOCH SECONDS (probe: 1785333221), not the doc's prose
 *   format — positionTime handles both; destcode arrives EMPTY when the
 *   broadcast is free text ("MD GIU", padded) — trim, never trust width.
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
 * 23 query frequency exceeds limit, 28 track window exceeded,
 * 29 RATE LIMITED ("Request frequently" — retryable), 100 parameter error.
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

/** Key-level failure (6 expired, 7 locked, 9 missing, 14 unbound domain):
 *  rotate at the console — every per-vessel call would fail identically. */
export class ShipFinderAuthError extends Error {
  constructor(status: number, msg: string) {
    super(
      `ShipFinder key is dead (vendor status ${status}: ${msg}) — rotate at open.shipfinder.com; ` +
      `every call on this key fails identically, so this is reported once, not per vessel`,
    );
    this.name = "ShipFinderAuthError";
  }
}

const AUTH_STATUSES = new Set([6, 7, 9, 14]);

/** The trial/free key's rate limit (X22a, probe-verified 2026-07-29):
 *  ~1 request per 20–30 s — a SHORTLIST instrument, never a bulk one. */
export const SHIPFINDER_MIN_INTERVAL_MS = 25_000;

/** Vendor status 29 "Request frequently" — the free key's rate limit. It is
 *  a WAIT, never a failure: the caller waits and retries, or shapes the ask
 *  smaller (X22a: 45 vessels ≈ 20 min of polling on the free key). */
export class ShipFinderThrottled extends Error {
  constructor() {
    super(`ShipFinder rate limit (vendor status 29 "Request frequently") — the free key admits ~1 call per ${SHIPFINDER_MIN_INTERVAL_MS / 1000} s; wait and retry, or shrink the batch`);
    this.name = "ShipFinderThrottled";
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

/** last_time arrives as EPOCH SECONDS (probe-verified 2026-07-29: 1785333221),
 *  with an ISO string tolerated for fixture/doc drift. An epoch before 2000
 *  is the vendor's zero, not a 1970 fix. */
function positionTime(x: unknown): string | null {
  if (typeof x === "string" && x.length >= 16 && isFinite(Date.parse(x))) return new Date(Date.parse(x)).toISOString();
  const epoch = num(x);
  return epoch != null && epoch > 946_684_800 ? new Date(epoch * 1000).toISOString() : null;
}

async function sfGetEnvelope<T>(path: string, params: Record<string, string>): Promise<SfEnvelope<T>> {
  const key = process.env.SHIPFINDER_API_KEY;
  if (!key) throw new ShipFinderNotConfigured();
  const qs = new URLSearchParams({ key, ...params }).toString();
  const res = await fetch(`${BASE}${path}?${qs}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`shipfinder ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const env = (await res.json()) as SfEnvelope<T>;
  if (env.status === 21) throw new ShipFinderGrantMissing(path.split("/")[2] ?? path);
  if (env.status != null && AUTH_STATUSES.has(env.status)) throw new ShipFinderAuthError(env.status, env.msg ?? "no message");
  if (env.status === 29) throw new ShipFinderThrottled();
  if (env.status === 28) {
    throw new Error(`shipfinder status 28: the history window exceeds the vendor's limit (latest-month default scope) — narrow the window; the 30-day clamp in historyTrack should have caught this`);
  }
  if (env.status !== 0) {
    throw new Error(`shipfinder status ${env.status}: ${env.msg ?? "no message"}`);
  }
  return env;
}

async function sfGet<T>(path: string, params: Record<string, string>): Promise<T> {
  return (await sfGetEnvelope<T>(path, params)).data;
}

export class ShipFinderProvider implements AisProvider {
  readonly source = "shipfinder";

  /** ShipFinder's single position call already returns draught — there is no
   *  separate pro tier to buy a second pass for (the worker checks this). */
  readonly proIncluded = true;

  /** docs/428990613e0 — one position per MMSI (imo resolved via VesselSearch first). */
  async latestPositions(imos: number[], opts?: { pro?: boolean }): Promise<PositionBatch> {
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
        const observedAt = positionTime(d.last_time);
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
        if (e instanceof ShipFinderAuthError || e instanceof ShipFinderThrottled) {
          // a dead key or the rate limit fails every remaining call identically
          // — report once, stop (a 29 inside the window is guaranteed for all of them)
          errors.push((e as Error).message);
          break;
        }
        errors.push(`imo ${imo}: ${(e as Error).message}`);
      }
    }
    return { fixes, errors };
  }

  /** docs/428749512e0 — imo → mmsi (match_type 5). Unlimited per the docs.
   *  One IMO maps to SEVERAL MMSIs over time (probe-verified: IMO 9558050 →
   *  three rows, the freshest being the CURRENT broadcast identity — MMSI
   *  reassignment is a real thing, so the newest last_time wins, never the
   *  array's first row). */
  async resolveMmsi(imo: number): Promise<number | null> {
    const rows = await sfGet<Record<string, unknown>[]>("/v1/AIS/VesselSearch", { keywords: String(imo), max: "10" });
    const matches = (rows ?? []).filter((r) => num(r.imo) === imo && num(r.mmsi) != null);
    if (matches.length === 0) return null;
    // sort by PARSED time, not num(): an ISO-string last_time parses to NaN
    // and would silently sort as 0 — stale MMSI first (the exact failure this
    // sort exists to prevent)
    const ts = (r: Record<string, unknown>) => {
      const t = positionTime(r.last_time);
      return t ? Date.parse(t) : 0;
    };
    matches.sort((a, b) => ts(b) - ts(a));
    return num(matches[0].mmsi);
  }

  /** docs/429919472e0 — the flag-state registry name (VERIFIED LIVE per SOW X22.3). */
  async flagOf(mmsi: number): Promise<string | null> {
    const d = await sfGet<Record<string, unknown>>("/v1/AIS/VesselFlagInfo", { mmsi: String(mmsi) });
    return txt(d.registry);
  }

  /**
   * docs/430346103e0 — vessel history track. LIVE-VERIFIED 2026-07-29 (the
   * key's History grant LANDED — an earlier status-21 scope gap, closed at
   * the vendor console; the probe returns real fixes). Per the doc: params
   * mmsi, start_time, end_time (Unix seconds), output=1 (JSON), and the
   * required-but-typo'd `simplift_level`. The vendor's default scope is the
   * LATEST MONTH — the window CLAMPS to 30 days (earlier requires support,
   * and status 28 "track query time exceeds limit" maps to an actionable
   * error, never a blind retry). A clamp is named in the result, never
   * silent. A revoked grant still maps to the named grant error via the
   * status-21 branch in sfGet.
   */
  async historyTrack(mmsi: number, from: Date, to: Date): Promise<{ fixes: { lat: number; lon: number; speedKn: number | null; courseDeg: number | null; observedAt: string }[]; clampedDays: number | null }> {
    const MAX_DAYS = 30; // the vendor's documented default scope — earlier requires support
    const spanDays = (to.getTime() - from.getTime()) / 86_400_000;
    const over = spanDays > MAX_DAYS;
    // gate on the SPAN, not a floored count: a 30.5-day window must clamp too
    // (Math.floor(0.5) = 0 is falsy and used to let it through to status 28)
    const clampedDays = over ? Math.round((spanDays - MAX_DAYS) * 10) / 10 : null;
    const effFrom = over ? new Date(to.getTime() - MAX_DAYS * 86_400_000) : from;
    const payload = await sfGetEnvelope<Record<string, unknown>[]>("/v1/History/VesselHistoryTrack", {
      mmsi: String(mmsi),
      start_time: String(Math.floor(effFrom.getTime() / 1000)),
      end_time: String(Math.floor(to.getTime() / 1000)),
      output: "1",
      simplift_level: "3", // verbatim required (the spec's own typo)
    });
    const out: { lat: number; lon: number; speedKn: number | null; courseDeg: number | null; observedAt: string }[] = [];
    for (const d of payload.data ?? []) {
      const lat = num(d.lat);
      const lon = num(d.lng);
      const at = positionTime(d.utc);
      if (lat == null || lon == null || !at) continue; // an unreadable fix is dropped, never invented
      out.push({ lat, lon, speedKn: num(d.sog), courseDeg: num(d.cog), observedAt: at });
    }
    out.sort((a, b) => a.observedAt.localeCompare(b.observedAt)); // vendor order never assumed
    if (payload.total != null && payload.total > out.length) {
      throw new Error(`shipfinder history truncated: vendor reports total ${payload.total} but returned ${out.length} fix(es) — a per-call record cap the caller must not mistake for the whole track`);
    }
    return { fixes: out, clampedDays };
  }
}
