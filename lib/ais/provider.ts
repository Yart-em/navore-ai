import { vendorFetch } from "@/lib/ais/vendor-pool";

/**
 * AIS provider interface + implementations (SOW F4 position layer, X5.2, X14).
 * Fail-closed without a configured provider; a fixture provider keeps the
 * whole downstream path testable.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DATALASTIC SURFACE — VERIFIED against docs.datalastic.com (2026-07-28)
 * ─────────────────────────────────────────────────────────────────────────
 * Base: `https://api.datalastic.com/api/v0/`. Envelope: `{data, meta:{duration, endpoint, success}}`.
 * Rate: 600 req/min → 429. Only SUCCESSFUL requests deduct credits; 404s are free.
 *
 * The endpoints this file uses, exactly as documented:
 *
 *   GET /vessel            1 credit  — basic tracking. Params: api-key + uuid|mmsi|imo.
 *                          Fields: uuid, name, mmsi, imo, eni, country_iso, type, type_specific,
 *                          lat, lon, speed, course, navigation_status, heading, destination,
 *                          last_position_epoch, last_position_UTC.
 *                          NO draught, NO dwt, NO standardized port fields.
 *   GET /vessel_pro        3 credits — basic + current_draught (m), dest_port(+_unlocode),
 *                          dep_port(+_unlocode), atd/eta epoch+UTC.
 *                          NO owner/manager/operator fields anywhere (X16.1's confirmation —
 *                          ownership is the separate `maritime_reports/ownership` add-on).
 *   GET /vessel_inradius   1 credit PER VESSEL FOUND (cap 500/request) — the ONLY area search.
 *                          Params: api-key, lat+lon anchor (or port_uuid/port_unlocode/uuid/mmsi/imo),
 *                          radius (NM, max 50), type?, type_specific?, exclude?, empty?, nav_status? (int),
 *                          next (pagination token, ≤500/page). Response: data.vessels[] with the
 *                          basic fields + eta_epoch/eta_UTC + distance. NO dwt, NO draught.
 *   GET /stat              free — key_status + requests_remaining (the budget's own gauge).
 *
 * Earlier failure classes, closed by this mapping:
 * - `vessel_inarea` with lat_min/lat_max/lon_min/lon_max was CODED-NEVER-EXISTING (round-1).
 * - timestamp was read as `timestamp|last_position_time|updated_at` — the real field is
 *   `last_position_UTC` (ISO Z) or `last_position_epoch` (int).
 * - draught was hoped into the basic tier — it is pro-only (`current_draught`).
 *
 * Bug-bounty notes carried over:
 * - A payload without a timestamp yields NO fix (never fabricate observedAt=now).
 * - An unreadable vessel is an ERROR ENTRY, never an invented fix.
 */

export interface PositionFix {
  imo: number;
  lat: number;
  lon: number;
  speedKn?: number;
  courseDeg?: number;
  status?: "underway" | "anchored" | "moored";
  /** AIS-reported draught at fix time, metres (vessel_pro only — undefined on the basic tier). */
  draughtM?: number;
  /** AIS destination as broadcast (basic) — on pro, dest_port_unlocode preferred. Never a guess. */
  destinationText?: string;
  /** the vendor's ETA at the destination (vessel_pro only — X40.4 times laden
   *  ships through discharge on it when present, never computed backward) */
  etaUtc?: string;
  observedAt: string;
  source: string;
}

export interface PositionBatch {
  fixes: PositionFix[];
  /** Per-vessel failures, loud — never a silent skip. */
  errors: string[];
}

/**
 * X42.33(b): a vessel's registry statics from GET /vessel_info (1 credit) —
 * the fields vessel_inradius refuses (deadweight, year_built, draught_max).
 * nulls where the vendor carries nothing — never invented.
 */
export interface VesselStatics {
  imo: number;
  name: string | null;
  dwt: number | null;
  builtYear: number | null;
  draughtMaxM: number | null;
  grossTonnage: number | null;
  typeSpecific: string | null;
}

/** X14.1: a vessel found by an area sweep, from AIS static data. */
export interface DiscoveredVessel {
  imo: number | null;
  mmsi: number | null;
  name: string | null;
  /** AIS `type` text ("Bulk Carrier", "General Cargo") — a hint, not a class */
  typeText: string | null;
  /** AIS `type_specific` — the client-side dry-cargo boundary reads this (X14.1) */
  typeSpecific?: string | null;
  /** null on the inradius surface (no dwt there) — never invented */
  dwt: number | null;
  lat: number;
  lon: number;
  draughtM: number | null;
  destinationText: string | null;
  observedAt: string;
}

export interface SweepAnchor {
  /** anchor key: "<basin>#<tile>" */
  key: string;
  basin: string;
  lat: number;
  lon: number;
  radiusNm: number;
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
  latestPositions(imos: number[], opts?: { pro?: boolean }): Promise<PositionBatch>;
  /** X14.1: area discovery from ONE anchor (radius ≤ 50 NM, pages followed).
   *  vendorParams: ONLY probe-verified ones (X14.1 doctrine) — anything else
   *  is silently ignored by the vendor and corrupts coverage belief. */
  areaSweep?(anchor: SweepAnchor, opts?: { smallTonnageOnly?: boolean; vendorParams?: Record<string, string> }): Promise<DiscoveryBatch>;
  /** X42.33(b): registry statics for ONE hull (vessel_info, 1 credit).
   *  Throws on transport failure — the statics stage names it per hull. */
  vesselInfo?(imo: number): Promise<VesselStatics | null>;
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
  constructor(
    private fixes: PositionFix[],
    private discovered: DiscoveredVessel[] = [],
    private statics: Map<number, VesselStatics> = new Map(),
  ) {}
  async latestPositions(imos: number[]): Promise<PositionBatch> {
    return { fixes: this.fixes.filter((f) => imos.includes(f.imo)), errors: [] };
  }
  async areaSweep(anchor: SweepAnchor): Promise<DiscoveryBatch> {
    return {
      vessels: this.discovered.filter((v) => Math.abs(v.lat - anchor.lat) <= 1 && Math.abs(v.lon - anchor.lon) <= 1),
      errors: [],
    };
  }
  /** X42.33(b): the fixture's statics surface — a hull absent from the map is
   *  a vendor MISS (the statics stage counts it), never an error. */
  async vesselInfo(imo: number): Promise<VesselStatics | null> {
    return this.statics.get(imo) ?? null;
  }
}

/** Field readers shared by every Datalastic mapping (the documented names only). */
const num = (x: unknown): number | null => {
  if (x == null) return null;
  if (typeof x === "string" && x.trim() === "") return null;
  const n = Number(x);
  return isFinite(n) ? n : null;
};
/** an identity number can never be zero (IMO ≥ 1M, MMSI is 9 digits) — a numeric zero is the vendor's null. */
const idNum = (x: unknown): number | null => {
  const n = num(x);
  return n != null && n > 0 ? n : null;
};
/** the documented timestamp pair: last_position_UTC (ISO Z) else last_position_epoch (int).
 *  An epoch before 2000 is the vendor's zero/unknown, not a 1970 fix. */
function positionTime(d: Record<string, unknown>): string | null {
  const utc = d.last_position_UTC;
  if (typeof utc === "string" && utc.length >= 16) return utc;
  const epoch = num(d.last_position_epoch);
  return epoch != null && epoch > 946_684_800 ? new Date(epoch * 1000).toISOString() : null;
}

/** the pro-tier ETA pair: eta_UTC (ISO Z) else eta_epoch (int) — same zero
 *  discipline as positionTime; the vendor's unknown is never a 1970 date. */
function etaTime(d: Record<string, unknown>): string | null {
  const utc = d.eta_UTC;
  if (typeof utc === "string" && utc.length >= 16) return utc;
  const epoch = num(d.eta_epoch);
  return epoch != null && epoch > 946_684_800 ? new Date(epoch * 1000).toISOString() : null;
}

/**
 * Datalastic REST polling (X5.2, X14): watched-fleet positions via /vessel
 * (basic) or /vessel_pro (draught + last voyage, 3× credits — the worker
 * chooses per subset; pro is where X14.2's ballast inference lives).
 */
export class DatalasticProvider implements AisProvider {
  readonly source = "datalastic";
  // the pool (vendorFetch) gates the REAL concurrency; the chunk is just the
  // per-round fan-out — 10 starved it into serial rounds at 2k-hull scale
  // (X46 QA loop 3: the 800 s ceiling death)
  private static CHUNK = 32;

  /**
   * X42.33(b): GET /vessel_info — the statics vessel_inradius refuses. Through
   * the shared vendor pool (X42.33-l): unlimited credits, bounded concurrency.
   */
  async vesselInfo(imo: number): Promise<VesselStatics | null> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    const res = await vendorFetch(`https://api.datalastic.com/api/v0/vessel_info?api-key=${apiKey}&imo=${imo}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return null; // unseen by the vendor — free, and not an error
    if (!res.ok) throw new Error(`datalastic vessel_info ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const payload = (await res.json()) as { data?: Record<string, unknown>; meta?: { success?: boolean } };
    if (payload.meta?.success === false) throw new Error(`datalastic vessel_info: meta.success=false for imo ${imo}`);
    const d = (payload.data ?? payload) as Record<string, unknown>;
    const dwt = num(d.deadweight ?? d.dwt);
    const built = idNum(d.year_built ?? d.built ?? d.build_year);
    const draught = num(d.draught_max ?? d.draught ?? d.max_draught);
    if (dwt == null && built == null && draught == null) return null; // a statics-free envelope is a miss, not a row
    return {
      imo,
      name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : null,
      dwt,
      builtYear: built,
      draughtMaxM: draught,
      grossTonnage: num(d.gross_tonnage),
      typeSpecific: (d.type_specific as string) ?? null,
    };
  }

  async latestPositions(imos: number[], opts?: { pro?: boolean }): Promise<PositionBatch> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    const endpoint = opts?.pro ? "vessel_pro" : "vessel";
    const fixes: PositionFix[] = [];
    const errors: string[] = [];
    for (let i = 0; i < imos.length; i += DatalasticProvider.CHUNK) {
      const chunk = imos.slice(i, i + DatalasticProvider.CHUNK);
      const results = await Promise.all(
        chunk.map(async (imo): Promise<PositionFix | null> => {
          try {
            const res = await vendorFetch(`https://api.datalastic.com/api/v0/${endpoint}?api-key=${apiKey}&imo=${imo}`, {
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) throw new Error(`datalastic ${res.status}: ${(await res.text()).slice(0, 120)}`);
            const payload = (await res.json()) as { data?: Record<string, unknown> };
            const d = (payload.data ?? payload) as Record<string, unknown>;
            const lat = num(d.lat);
            const lon = num(d.lon);
            if (lat == null || lon == null) {
              errors.push(`imo ${imo}: vessel unseen by the network (no position in response)`);
              return null;
            }
            const observedAt = positionTime(d);
            if (!observedAt) {
              errors.push(`imo ${imo}: position has no last_position_UTC/epoch — dropped, never passed off as fresh`);
              return null;
            }
            const speed = num(d.speed);
            const draught = num(d.current_draught); // pro-only field; absent on basic
            // pro carries the standardized port pair — prefer the unlocode;
            // basic carries free-text `destination` only. Never invented.
            const destText =
              (typeof d.dest_port_unlocode === "string" && d.dest_port_unlocode.trim() ? d.dest_port_unlocode.trim() : null) ??
              (typeof d.destination === "string" && d.destination.trim() ? d.destination.trim() : null);
            return {
              imo,
              lat,
              lon,
              speedKn: speed ?? undefined,
              courseDeg: num(d.course) ?? undefined,
              draughtM: draught ?? undefined,
              destinationText: destText ?? undefined,
              etaUtc: etaTime(d) ?? undefined, // pro-only; absent on basic
              status: (speed != null && speed < 1 ? "anchored" : "underway") as PositionFix["status"],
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
   * X14.1: area discovery via the ONLY area endpoint, `vessel_inradius`
   * (anchor + radius ≤ 50 NM + next-token pagination, ≤500 vessels/page,
   * 1 credit per vessel FOUND). Inradius results carry no dwt and no
   * draught — DiscoveredVessel.dwt is null by design here; sizing is the
   * registry's job downstream, never invented from type text.
   */
  async areaSweep(anchor: SweepAnchor, opts?: { smallTonnageOnly?: boolean; vendorParams?: Record<string, string>;
    /** epoch-ms deadline — the page loop STOPS past it and returns the partial
     *  batch with a note. A dense anchor (Bosphorus: 10 pages × 500) must not
     *  drag a started sweep past the slice budget. */
    deadlineMs?: number }): Promise<DiscoveryBatch> {
    const apiKey = process.env.DATALASTIC_API_KEY;
    if (!apiKey) throw new AisNotConfigured(this.source);
    const radius = Math.min(anchor.radiusNm, 50); // the documented hard cap
    // X14.1 doctrine: ONLY probe-verified params are ever appended (the caller
    // filters through VERIFIED_VENDOR_PARAMS) — an unverified vendor param is
    // silently ignored by the vendor and corrupts coverage belief
    const vendorQs = Object.entries(opts?.vendorParams ?? {})
      .filter(([k]) => ["type", "type_specific", "exclude", "nav_status"].includes(k))
      .map(([k, v]) => `&${k}=${encodeURIComponent(v)}`)
      .join("");
    const vessels: DiscoveredVessel[] = [];
    const errors: string[] = [];
    let next: string | null = null;
    let page = 0;
    const MAX_PAGES = 10; // bounded by the same credit doctrine — a dense anchor is at most 5000 vessels
    do {
      page++;
      if (opts?.deadlineMs != null && Date.now() >= opts.deadlineMs) {
        errors.push(`${anchor.key}: page walk stopped at page ${page - 1} — the slice deadline passed (partial batch returned, the tile stays un-cursored)`);
        break;
      }
      const url =
        `https://api.datalastic.com/api/v0/vessel_inradius?api-key=${apiKey}` +
        `&lat=${anchor.lat}&lon=${anchor.lon}&radius=${radius}` + vendorQs +
        (next ? `&next=${encodeURIComponent(next)}` : "");
      try {
        let res = await vendorFetch(url, { signal: AbortSignal.timeout(30_000) });
        if (res.status === 429) {
          // one courtesy retry after a beat — a 429 storm is the CALLER's
          // concurrency problem, but a lone throttle should not fail a tile
          await new Promise((r) => setTimeout(r, 1_500));
          res = await vendorFetch(url, { signal: AbortSignal.timeout(30_000) });
        }
        if (!res.ok) return { vessels, errors: [...errors, `${anchor.key}: datalastic ${res.status}: ${(await res.text()).slice(0, 120)}`] };
        const payload = (await res.json()) as { data?: { vessels?: Record<string, unknown>[]; total?: number }; meta?: { next?: string | null; success?: boolean } };
        // a success:false envelope with HTTP 200 is a vendor-side failure —
        // and a missing vessels array is not a legitimately empty sea
        if (payload.meta?.success === false || !Array.isArray(payload.data?.vessels)) {
          return { vessels, errors: [...errors, `${anchor.key}: malformed or failed envelope (meta.success=${payload.meta?.success ?? "absent"}, vessels ${Array.isArray(payload.data?.vessels) ? "present" : "absent"})`] };
        }
        const rows = payload.data.vessels;
        for (const d of rows) {
          const lat = num(d.lat);
          const lon = num(d.lon);
          if (lat == null || lon == null) { errors.push(`${anchor.key}: a row without position was dropped`); continue; }
          const observedAt = positionTime(d);
          if (!observedAt) { errors.push(`${anchor.key}: a row without a timestamp was dropped — freshness is never fabricated`); continue; }
          vessels.push({
            imo: idNum(d.imo),
            mmsi: idNum(d.mmsi),
            name: (d.name as string) ?? null,
            typeText: (d.type as string) ?? null,
            typeSpecific: (d.type_specific as string) ?? null,
            dwt: null, // inradius does not carry dwt — the registry sizes, never this field
            lat, lon,
            draughtM: null, // nor draught (pro-only per vessel)
            // "" is the vendor's no-destination, NOT a value — writing it would
            // erase a stored pro-captured unlocode on the conditional upsert
            destinationText: (typeof d.destination === "string" && d.destination.trim() ? d.destination.trim() : null),
            observedAt,
          });
        }
        next = (payload.meta?.next as string | null) ?? null;
      } catch (e) {
        return { vessels, errors: [...errors, `${anchor.key}: ${(e as Error).message}`] };
      }
    } while (next && page < MAX_PAGES);
    if (next) errors.push(`${anchor.key}: pagination capped at ${MAX_PAGES} pages — tail truncated loudly, not silently`);
    return { vessels, errors };
  }
}

export async function defaultProvider(): Promise<AisProvider> {
  // X5.2: Datalastic REST when the key exists (watched-fleet polling, no new
  // runtime). With no key the provider fails closed loudly — there is no
  // aisstream-REST fallback (the endpoint was fictitious).
  if (process.env.DATALASTIC_API_KEY) return new DatalasticProvider();
  // X22: ShipFinder is the second verified vendor — its key present, it
  // serves (positions/search/flag live-probed 2026-07-29; area discovery is
  // NOT wired — vessel_inradius has no ShipFinder equivalent in the verified
  // scope, so sweeps stay Datalastic-only and say so).
  if (process.env.SHIPFINDER_API_KEY) {
    const { ShipFinderProvider } = await import("./shipfinder");
    return new ShipFinderProvider();
  }
  return new DatalasticProvider(); // throws AisNotConfigured inside — one honest path
}

/**
 * Basin → anchor tiles for vessel_inradius (the 50 NM radius cap means a
 * named basin is SWEPT, not called once): tiles at ~1.1° lat × ~1.4° lon
 * with 50 NM anchors, overlapping by design. The steps are sized so a cell
 * CORNER stays inside the anchor's 50 NM even at the basin's lowest latitude
 * (1.4° lon ≈ 84 NM × cos φ → 46 NM at φ=57°; corner diagonal then < 50 NM).
 */
export function anchorTiles(area: SweepArea): SweepAnchor[] {
  const LAT_STEP = 1.1, LON_STEP = 1.4, RADIUS = 50;
  const tiles: SweepAnchor[] = [];
  const latCount = Math.max(1, Math.ceil((area.latMax - area.latMin) / LAT_STEP));
  const lonCount = Math.max(1, Math.ceil((area.lonMax - area.lonMin) / LON_STEP));
  for (let i = 0; i < latCount; i++) {
    for (let j = 0; j < lonCount; j++) {
      tiles.push({
        key: `${area.key}#${i * lonCount + j + 1}`,
        basin: area.key,
        lat: Math.round((area.latMin + (i + 0.5) * ((area.latMax - area.latMin) / latCount)) * 100) / 100,
        lon: Math.round((area.lonMin + (j + 0.5) * ((area.lonMax - area.lonMin) / lonCount)) * 100) / 100,
        radiusNm: RADIUS,
      });
    }
  }
  return tiles;
}
