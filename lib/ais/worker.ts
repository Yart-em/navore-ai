import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { routeBetween, RoutingError, knownPorts } from "@/lib/engine/routing";
import { greatCircleNm } from "@/lib/engine/routing";
import { matchPortCode } from "@/lib/engine/matching/candidates";
import { AisNotConfigured, defaultProvider, type AisProvider, type PositionFix } from "./provider";

/**
 * AIS position layer (SOW F4: "AIS ballast/idle inference"). Two jobs:
 *   1. persist the latest fix per vessel;
 *   2. CHECK the ledger's claimed open position against the fix — a vessel
 *      claiming "open Santos ppt" while sitting off Cape Town is not open in
 *      Santos. The verdict rides on routing-engine distance, never a guess.
 */

export type Verdict = "consistent" | "stale" | "contradicts";

/** Verdict bands (nm between the fix and the claimed port). */
export function verdictFor(distanceNm: number, claimedAgeDays: number): Verdict {
  if (claimedAgeDays > 21) return "stale"; // the claim itself is old regardless of the fix
  if (distanceNm > 300) return "contradicts";
  return "consistent";
}

export interface PositionCheck {
  imo: number;
  claimed_port: string | null;
  claimed_at: string | null;
  distance_nm: number | null;
  verdict: Verdict;
  note?: string;
}

/** Distance from a fix to a claimed port — routing engine first, great-circle floor. */
export function distanceFixToPort(fix: { lat: number; lon: number }, claimedPortCode: string): number {
  const port = knownPorts().find((p) => p.code === claimedPortCode);
  if (!port) throw new Error(`claimed port ${claimedPortCode} unknown to the routing artifact`);
  try {
    return routeBetween({ lat: fix.lat, lon: fix.lon }, claimedPortCode).distance_nm;
  } catch (e) {
    if (e instanceof RoutingError) {
      // fix far offshore or snap-capped: the great circle is the honest floor
      return greatCircleNm([fix.lat, fix.lon], [port.lat, port.lon]);
    }
    throw e;
  }
}

export interface AisStats {
  imos_tracked: number;
  fixes: number;
  checks: number;
  consistent: number;
  stale: number;
  contradicts: number;
  errors: string[];
  not_configured: boolean;
}

export async function runAisBatch(provider: AisProvider = defaultProvider(), limitImos = 200): Promise<AisStats> {
  const db = supabaseAdmin();
  const stats: AisStats = { imos_tracked: 0, fixes: 0, checks: 0, consistent: 0, stale: 0, contradicts: 0, errors: [], not_configured: false };

  // vessels of interest: recent open-tonnage evidence
  const { data: ev } = await db
    .from("evidence")
    .select("imo, payload, observed_at")
    .eq("fact_type", "open_tonnage")
    .eq("quarantined", false)
    .not("imo", "is", null)
    .order("observed_at", { ascending: false })
    .limit(2000);

  const latestClaim = new Map<number, { port: string | null; at: string }>();
  for (const r of ev ?? []) {
    const imo = r.imo as number;
    if (!latestClaim.has(imo)) {
      latestClaim.set(imo, { port: matchPortCode((r.payload as { load_port?: string })?.load_port) ?? null, at: r.observed_at as string });
    }
  }
  const imos = [...latestClaim.keys()].slice(0, limitImos);
  stats.imos_tracked = imos.length;
  if (!imos.length) return stats;

  let fixes: PositionFix[] = [];
  try {
    fixes = await provider.latestPositions(imos);
  } catch (e) {
    if (e instanceof AisNotConfigured) {
      stats.not_configured = true;
      return stats;
    }
    throw e;
  }
  stats.fixes = fixes.length;

  const now = Date.now();
  for (const fix of fixes) {
    const { error } = await db.from("vessel_positions").upsert({
      imo: fix.imo,
      lat: fix.lat,
      lon: fix.lon,
      speed_kn: fix.speedKn ?? null,
      course_deg: fix.courseDeg ?? null,
      status: fix.status ?? null,
      observed_at: fix.observedAt,
      source: fix.source,
    });
    if (error) {
      stats.errors.push(`position ${fix.imo}: ${error.message}`);
      continue;
    }

    const claim = latestClaim.get(fix.imo);
    let distance: number | null = null;
    let note: string | undefined;
    if (claim?.port) {
      try {
        distance = Math.round(distanceFixToPort(fix, claim.port) * 10) / 10;
      } catch (e) {
        note = (e as Error).message;
      }
    }
    const ageDays = claim ? (now - Date.parse(claim.at)) / 86400_000 : 999;
    const verdict = distance != null || !claim?.port ? verdictFor(distance ?? Infinity, ageDays) : "stale";
    stats[verdict === "consistent" ? "consistent" : verdict === "stale" ? "stale" : "contradicts"]++;
    const { error: chkErr } = await db.from("position_checks").insert({
      imo: fix.imo,
      claimed_port: claim?.port ?? null,
      claimed_at: claim?.at ?? null,
      distance_nm: distance,
      verdict,
    });
    if (chkErr) stats.errors.push(`check ${fix.imo}: ${chkErr.message}`);
    else stats.checks++;
  }

  await appendAuditLog(db, "worker:ais", { provider: provider.source, stats });
  return stats;
}
