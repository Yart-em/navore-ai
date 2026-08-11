/**
 * X22.3 — the vendor key registry, LIVE. One row per env var: vendor, the
 * datasets the system depends on, and the per-dataset verification status
 * (X22.1 rule 4: key validity ≠ dataset scope). The ops cockpit displays
 * this; a key silently losing a grant surfaces as `key_grant_lost` — an
 * incident, not a mystery.
 *
 * Health checks are FREE-ENDPOINT-ONLY: a probe that costs credits to prove
 * a key alive is its own defect class (Datalastic `/stat` is documented
 * free; nobody else on this list offers one — presence is reported, scope
 * is not guessed).
 */

export type KeyScopeStatus = "verified" | "pending" | "unverified" | "deferred" | "superseded";

export interface KeyDataset {
  name: string;
  status: KeyScopeStatus;
  note?: string;
}

export interface VendorKey {
  env: string;
  vendor: string;
  datasets: KeyDataset[];
  /** free live health probe, where the vendor documents one — else undefined.
   *  ok: true healthy · false VENDOR-ANSWERED unhealthy · null INCONCLUSIVE
   *  (a network failure is not evidence about the key) */
  healthCheck?: () => Promise<{ ok: boolean | null; detail: string }>;
}

async function datalasticStat(): Promise<{ ok: boolean | null; detail: string }> {
  const key = process.env.DATALASTIC_API_KEY;
  if (!key) return { ok: false, detail: "env not set" };
  // docs.datalastic.com credit-system page: /stat is free, returns
  // key_status + requests_remaining
  let res: Response;
  try {
    res = await fetch(`https://api.datalastic.com/api/v0/stat?api-key=${key}`, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    // a network failure is INCONCLUSIVE, never "the vendor said unhealthy" —
    // that claim pages sev 3 on a Vercel egress blip
    return { ok: null, detail: `probe incomplete: ${(e as Error).message}` };
  }
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
  const body = (await res.json()) as { data?: { key_status?: string; requests_remaining?: number }; meta?: { success?: boolean }; error?: { message?: string } };
  if (body.meta?.success === false) return { ok: false, detail: body.error?.message ?? "meta.success=false" };
  const status = body.data?.key_status ?? "unknown";
  return {
    ok: status === "active",
    detail: `key_status=${status}${body.data?.requests_remaining != null ? `, ${body.data.requests_remaining.toLocaleString()} credits left` : ""}`,
  };
}

export const KEY_REGISTRY: VendorKey[] = [
  {
    env: "DATALASTIC_API_KEY",
    vendor: "Datalastic — AIS core + ownership add-on (purchased)",
    datasets: [
      { name: "vessel_inradius", status: "verified" },
      { name: "vessel_pro", status: "verified" },
      { name: "vessel_info", status: "verified" },
      { name: "vessel_history", status: "verified", note: "1 credit per vessel-day" },
      { name: "maritime_reports/ownership", status: "verified", note: "unlimited on the reports subscription" },
    ],
    healthCheck: datalasticStat,
  },
  {
    env: "AISSTREAM_API_KEY",
    vendor: "aisstream.io — live firehose",
    datasets: [
      {
        name: "websocket firehose", status: "deferred",
        note: "X22a probe 2026-07-29: 567 unique vessels in 45 s over Black Sea + Med; ShipStaticData carries IMO, destination, MaximumStaticDraught, LOA, ETA, call sign — the vessel_pro-equivalent fields, FREE; FiltersShipMMSI works (named-fleet watch). Constraint is cadence: statics every ~6 min (a short listen catches ~6%; an always-on recorder catches everything). Websockets cannot run on Vercel — the recorder needs the X5.2 persistent worker (deferred by Artem). Integration fact for that day: Node's global WebSocket delivers frames as Blob — decode or read a silent zero, which looks exactly like a bad key.",
      },
    ],
  },
  {
    env: "SHIPFINDER_API_KEY",
    vendor: "Elane ShipFinder — new platform (api.elaneglobal.com)",
    datasets: [
      { name: "AIS (VesselPositionSingle / VesselSearch / VesselsNearby / VesselFlagInfo)", status: "verified", note: "free key rate-limited ~1 req / 20–30 s (vendor status 29) — shortlist instrument, never bulk" },
      { name: "History (VesselHistoryTrack)", status: "verified", note: "grant landed — probe-verified 2026-07-29: 24,623 points over a 7-day window; dwell-clustering converts raw history to port calls (the paid per-vessel endpoint is a convenience)" },
      { name: "VesselsInZone / PortBerthed / PortAnchored / PortCallRecordsByVessel", status: "pending", note: "UNAUTHORIZED on the free key (X22a probe) — the area census + port-call convenience lanes stay Datalastic until a paid grant" },
    ],
  },
  {
    env: "MYSHIPTRACKING_API_KEY",
    vendor: "MyShipTracking — port calls, zones, history",
    datasets: [{ name: "all", status: "pending", note: "keys with Artem — env add pending; x-api-key header auth, trial 2,000 coins" }],
  },
  {
    env: "VESELFINDER_API_KEY",
    vendor: "VesselFinder — PortCalls, MasterData ownership",
    datasets: [{ name: "PortCalls (2 cr/record)", status: "pending", note: "reserved; awaiting sales reply" }],
  },
  {
    env: "PERPLEXITY_API_KEY",
    vendor: "Perplexity — RETIRED 2026-08-11 (Artem): no lane touches api.perplexity.ai; web evidence rides sonar via OpenRouter (OPENROUTER_API_KEY)",
    datasets: [{ name: "POST /search", status: "superseded", note: "replaced by sonar-via-OpenRouter with citations; the direct endpoint and its key are no longer used anywhere" }],
  },
  {
    env: "BETTERCONTACT_API_KEY",
    vendor: "BetterContact — contact waterfall",
    datasets: [{ name: "find_contacts", status: "verified", note: "live-tested 2026-07-28; thin for small shipowners (last rung)" }],
  },
  {
    env: "OPENSANCTIONS_API_KEY",
    vendor: "OpenSanctions — sanctions screen",
    datasets: [{ name: "screening", status: "verified", note: "worker-verified" }],
  },
];

export interface KeyHealthRow {
  env: string;
  vendor: string;
  configured: boolean;
  datasets: KeyDataset[];
  health: { ok: boolean | null; detail: string } | null;
}

/** The live table: presence (never values) + a free health probe where one
 *  exists. A failed probe is data for the detector, not a thrown error. */
export async function keyHealthSnapshot(): Promise<KeyHealthRow[]> {
  return Promise.all(KEY_REGISTRY.map(async (k) => {
    const configured = Boolean(process.env[k.env]);
    let health: KeyHealthRow["health"] = null;
    if (configured && k.healthCheck) {
      try {
        health = await k.healthCheck();
      } catch (e) {
        health = { ok: null, detail: `probe incomplete: ${(e as Error).message}` };
      }
    }
    return { env: k.env, vendor: k.vendor, configured, datasets: k.datasets, health };
  }));
}
