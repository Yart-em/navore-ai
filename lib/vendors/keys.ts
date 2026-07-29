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

export type KeyScopeStatus = "verified" | "pending" | "unverified" | "deferred";

export interface KeyDataset {
  name: string;
  status: KeyScopeStatus;
  note?: string;
}

export interface VendorKey {
  env: string;
  vendor: string;
  datasets: KeyDataset[];
  /** free live health probe, where the vendor documents one — else undefined */
  healthCheck?: () => Promise<{ ok: boolean; detail: string }>;
}

async function datalasticStat(): Promise<{ ok: boolean; detail: string }> {
  const key = process.env.DATALASTIC_API_KEY;
  if (!key) return { ok: false, detail: "env not set" };
  // docs.datalastic.com credit-system page: /stat is free, returns
  // key_status + requests_remaining
  const res = await fetch(`https://api.datalastic.com/api/v0/stat?api-key=${key}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
  const body = (await res.json()) as { data?: { key_status?: string; requests_remaining?: number }; meta?: { success?: boolean } };
  if (body.meta?.success === false) return { ok: false, detail: "meta.success=false" };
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
    datasets: [{ name: "websocket firehose", status: "deferred", note: "recorder deferred by Artem; a persistent socket cannot run on serverless" }],
  },
  {
    env: "SHIPFINDER_API_KEY",
    vendor: "Elane ShipFinder — new platform (api.elaneglobal.com)",
    datasets: [
      { name: "AIS (VesselPositionSingle / VesselSearch / VesselFlagInfo)", status: "verified" },
      { name: "History (VesselHistoryTrack)", status: "verified", note: "grant landed — probe-verified 2026-07-29 (was the SOW's status-21 gap); legacy host api.shipxy.com rejects this key (separate generation)" },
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
  health: { ok: boolean; detail: string } | null;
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
        health = { ok: false, detail: (e as Error).message };
      }
    }
    return { env: k.env, vendor: k.vendor, configured, datasets: k.datasets, health };
  }));
}
