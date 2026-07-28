import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { routeBetween, greatCircleNm } from "@/lib/engine/routing";
import { distanceFixToPort } from "@/lib/ais/worker";
import type { WatchEvent } from "@/lib/watcher/detect";
import {
  etaSlipEvent,
  laycanAtRiskEvent,
  awaitingBerthEvent,
  deviationEvent,
  DEVIATION_THRESHOLD_NM,
} from "./detectors";
import { projectDemurrage } from "./projection";

/**
 * The voyage progress recompute (Market-Execution-SOW X5.3, cron :19): for
 * every active voyage — latest AIS fix → remaining distance via routing v1 →
 * ETA per leg at CP speed → compare against laycan/cancelling and the CP
 * itinerary, then feed the four detectors (X5.4) and persist durable
 * watch_events (the F10 deliver phase picks them up from there).
 *
 * X5.6: a `position_checks` CONTRADICTS verdict on a voyage vessel becomes a
 * deviation event — an owner claiming "passing Gibraltar" while AIS shows
 * Piraeus is a watcher event, not a table row nobody reads.
 *
 * Status machine is deliberately simple and honest: berth/anchorage vs
 * underway comes from port_calls + fix speed; "near" means within the
 * port-call inference radius.
 */

const CP_DEFAULT_SPEED_KN = 12;
const NEAR_PORT_NM = 15; // matches the port-call inference radius

export interface VoyageLeg {
  port: string;
  unlocode?: string;
  purpose: "load" | "disch";
  eta_plan?: string;
  eta_forecast?: string;
  nm?: number;
}

export interface ProgressStats {
  voyages_active: number;
  progressed: number;
  no_fix: number;
  stale_fixes: number;
  events_written: number;
  projections: number;
  status_changes: number;
  warnings: string[];
  errors: string[];
}

export async function runVoyageProgress(): Promise<ProgressStats> {
  const db = supabaseAdmin();
  const now = new Date();
  const stats: ProgressStats = { voyages_active: 0, progressed: 0, no_fix: 0, stale_fixes: 0, events_written: 0, projections: 0, status_changes: 0, warnings: [], errors: [] };

  const { data: voyages, error } = await db
    .from("voyages")
    .select("id, tenant_id, fixture_id, vessel_imo, vessel_name, cp_terms, legs, status")
    .neq("status", "complete")
    .order("updated_at", { ascending: true }) // deterministic processing order
    .limit(200);
  if (error) throw new Error(`voyages fetch: ${error.message}`);
  stats.voyages_active = voyages?.length ?? 0;
  if (!voyages?.length) return stats;

  for (const v of voyages) {
    try {
      if (v.vessel_imo == null) {
        stats.warnings.push(`voyage ${v.id}: no vessel imo — progress unverifiable`);
        continue;
      }
      const { data: fix } = await db
        .from("vessel_positions")
        .select("lat, lon, speed_kn, observed_at, source")
        .eq("imo", v.vessel_imo)
        .order("observed_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!fix) {
        stats.no_fix++;
        // touch the clock: a chronically-skipped voyage must cycle to the tail
        // of the updated_at-ordered queue, not pin the front forever (round-2)
        await db.from("voyages").update({ updated_at: now.toISOString() }).eq("id", v.id);
        continue;
      }
      // X5.6 staleness guard: a weeks-old fix drives no ETA and no event —
      // every number from here on must be fresh or loudly absent.
      const fixAgeH = (now.getTime() - Date.parse(fix.observed_at as string)) / 3_600_000;
      if (!Number.isFinite(fixAgeH) || fixAgeH > 48) {
        stats.stale_fixes++;
        await db.from("voyages").update({ updated_at: now.toISOString() }).eq("id", v.id);
        continue;
      }

      const cp = (v.cp_terms ?? {}) as Record<string, unknown>;
      const speedKn = typeof cp.speed_kn === "number" && cp.speed_kn > 0 ? cp.speed_kn : CP_DEFAULT_SPEED_KN;
      const legs = (v.legs ?? []) as VoyageLeg[];
      const loadLeg = legs.find((l) => l.purpose === "load");
      const dischLeg = legs.find((l) => l.purpose === "disch");
      const loadCode = loadLeg?.unlocode ?? (typeof cp.load_port === "string" ? cp.load_port : null);
      const dischCode = dischLeg?.unlocode ?? (typeof cp.disch_port === "string" ? cp.disch_port : null);

      // port-call state at either end (open call = slow near port ≥ once)
      const { data: openCalls } = await db
        .from("port_calls")
        .select("id, port, first_seen_at, last_seen_at")
        .eq("imo", v.vessel_imo)
        .is("departed_at", null);
      const callAtLoad = (openCalls ?? []).find((c) => c.port === loadCode) ?? null;
      const callAtDisch = (openCalls ?? []).find((c) => c.port === dischCode) ?? null;

      // TERMINAL STATE (round-2: nothing ever completed a voyage — delivered
      // cargo kept cycling as laden forever, firing false ETAs daily). A
      // CLOSED call at the discharge port means the job is done: complete,
      // persist, and move on — no ETA, no events, no regrowth.
      if (dischCode) {
        const { data: closedDisch } = await db
          .from("port_calls")
          .select("id")
          .eq("imo", v.vessel_imo)
          .eq("port", dischCode)
          .not("departed_at", "is", null)
          .order("departed_at", { ascending: false })
          .limit(1);
        if ((closedDisch ?? []).length > 0 && v.status !== "complete") {
          const { error: cErr } = await db.from("voyages").update({ status: "complete", updated_at: now.toISOString() }).eq("id", v.id);
          if (cErr) stats.errors.push(`voyage complete ${v.id}: ${cErr.message}`);
          else stats.status_changes++;
        }
        if ((closedDisch ?? []).length > 0) continue;
      }

      // status machine (X5.1's living field) — from port-call STATE, not
      // distance-to-load: distance cannot distinguish "hasn't reached load"
      // from "already left it" (bug-bounty HIGH — a laden vessel 2,500 nm out
      // got false ballast ETAs and a magnitude-1 false laycan_at_risk). A
      // CLOSED call at the load port means laden; open at load means loading;
      // open at disch means discharging; otherwise ballast.
      let status: string = v.status as string;
      if (callAtDisch) status = "discharging";
      else if (callAtLoad) status = "loading";
      else if (loadCode) {
        const { data: closedLoad } = await db
          .from("port_calls")
          .select("id")
          .eq("imo", v.vessel_imo)
          .eq("port", loadCode)
          .not("departed_at", "is", null)
          .order("departed_at", { ascending: false })
          .limit(1);
        status = (closedLoad ?? []).length > 0 ? "laden" : "ballast";
      }

      // ETA at the next unfinished port
      const target = status === "ballast" || status === "loading" ? loadLeg : dischLeg;
      const targetCode = status === "ballast" || status === "loading" ? loadCode : dischCode;
      let forecastEta: string | null = null;
      if (targetCode) {
        const d = safeDistance(fix, targetCode);
        if (d != null) {
          const days = d / (speedKn * 24);
          forecastEta = new Date(now.getTime() + days * 86_400_000).toISOString();
        }
      }

      const events: WatchEvent[] = [];

      // X5.4 detectors
      if (forecastEta && target?.eta_plan) {
        const ev = etaSlipEvent({
          voyageId: v.id as string,
          vesselName: (v.vessel_name as string) ?? "unknown",
          load: loadCode, disch: dischCode,
          plannedEta: target.eta_plan,
          forecastEta,
          now,
        });
        if (ev) events.push(ev);
      }
      const cancelling = typeof cp.laycan_to === "string" ? cp.laycan_to : typeof cp.cancelling === "string" ? cp.cancelling : null;
      if (forecastEta && cancelling && (status === "ballast" || status === "loading")) {
        const ev = laycanAtRiskEvent({
          voyageId: v.id as string,
          vesselName: (v.vessel_name as string) ?? "unknown",
          load: loadCode, disch: dischCode,
          forecastEta,
          cancelling,
          now,
        });
        if (ev) events.push(ev);
      }

      // awaiting_berth + the X5.5 projection, labelled end to end
      let projection: ReturnType<typeof projectDemurrage> = null;
      const anchorCall = callAtDisch ?? callAtLoad;
      if (anchorCall) {
        const idleH = (now.getTime() - Date.parse(anchorCall.first_seen_at as string)) / 3_600_000;
        const ev = awaitingBerthEvent({
          voyageId: v.id as string,
          vesselName: (v.vessel_name as string) ?? "unknown",
          port: anchorCall.port as string,
          portCallId: anchorCall.id as number,
          idleHours: idleH,
        });
        if (ev) {
          projection = projectDemurrage({
            waitingSince: new Date(anchorCall.first_seen_at as string),
            now,
            cargoQtyMt: typeof cp.cargo_qty_mt === "number" ? cp.cargo_qty_mt : null,
            terms: {
              rate_mt_day: typeof cp.handling_rate_mt_day === "number" ? cp.handling_rate_mt_day : null,
              turn_time_hours: typeof cp.turn_time_hours === "number" ? cp.turn_time_hours : null,
              demurrage_per_day: typeof cp.demurrage_per_day === "number" ? cp.demurrage_per_day : null,
              basis: (cp.laytime_basis as "shex" | "shinc" | undefined) ?? null,
              form: (cp.form as "gencon" | "synacomex" | undefined) ?? null,
            },
          });
          if (projection) {
            stats.projections++;
            ev.facts.projection_kind = "projection";
            ev.facts.projected_demurrage_hours = projection.projected_demurrage_hours;
            ev.facts.projected_demurrage_usd = projection.projected_demurrage_usd;
            ev.facts.projection_basis = projection.basis.join("; ");
          } else {
            // X5.5 says hours-only honestly — a skipped projection is LOUD,
            // never an invisible null (qty/rate enrichment is tracked upstream)
            stats.warnings.push(`voyage ${v.id}: awaiting_berth projection skipped (no qty/handling rate in cp_terms or unsupported terms)`);
          }
          events.push(ev);
        }
      }

      // X5.6: position_checks contradicts on a voyage vessel → deviation event.
      // Only DISTANCE-bearing checks count here — X14.2's ballast-vs-voyage-state
      // rows (claimed_port/distance null) are a different incident class, and a
      // latest-row shadow would otherwise swallow a real distance deviation
      // (round-1 MEDIUM).
      const { data: chk } = await db
        .from("position_checks")
        .select("id, verdict, distance_nm, claimed_port, claimed_at")
        .eq("imo", v.vessel_imo)
        .not("distance_nm", "is", null)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (chk?.verdict === "contradicts" && chk.distance_nm != null) {
        events.push(deviationEvent({
          voyageId: v.id as string,
          vesselName: (v.vessel_name as string) ?? "unknown",
          basis: "position_check",
          detail: `claimed ${chk.claimed_port ?? "?"} at ${String(chk.claimed_at).slice(0, 10)}, AIS shows ${Math.round(Number(chk.distance_nm ?? 0))} nm away`,
          referenceId: chk.id as number,
          ports: [loadCode, dischCode].filter((p): p is string => !!p),
        }));
      } else if (loadCode && dischCode && (status === "laden" || status === "discharging")) {
        // corridor check against the ROUTED polyline (routing v1's own path),
        // never an equirectangular chord — a straight chord over an ocean
        // crossing measures correctly-routed vessels hundreds of nm "off
        // corridor" and false-fires every day (round-2 HIGH).
        try {
          const routed = routeBetween(loadCode, dischCode);
          const path = routed.polyline;
          if (path.length > 0) {
            let dev = Infinity;
            for (const [plat, plon] of path) {
              const d = greatCircleNm([fix.lat as number, fix.lon as number], [plat, plon]);
              if (d < dev) dev = d;
            }
            if (dev > DEVIATION_THRESHOLD_NM) {
              events.push(deviationEvent({
                voyageId: v.id as string,
                vesselName: (v.vessel_name as string) ?? "unknown",
                basis: "corridor",
                detail: `${Math.round(dev)} nm off the routed ${loadCode}→${dischCode} corridor (routing polyline, not a chord)`,
                referenceId: `${dayKeyOf(now)}`,
                ports: [loadCode, dischCode],
              }));
            }
          }
        } catch { /* unroutable lane → no corridor opinion, not a deviation */ }
      }

      // persist: durable watch_events. Voyage topics carry TIME-DERIVED facts
      // under stable keys (idle_hours, projections) — they must UPDATE on
      // conflict, not freeze at first write. Desks dedupe on
      // proactive_updates(desk_id, event_key), so updating facts re-notifies
      // nobody; `ignoreDuplicates` was the freeze bug (bug-bounty MEDIUM).
      if (events.length) {
        // X5.4 delivery contract: the F10 scorer reads port_names + regions
        // off the ROW — empty on all three scores 0.05 forever (a detector
        // that works perfectly and delivers nothing, found by [ui]).
        // Resolve the voyage's ports to names + basins at construction.
        const codes = [...new Set(events.flatMap((e) => e.ports))];
        const { data: portRows, error: portErr } = codes.length
          ? await db.from("ports").select("unlocode, name, region_id, regions(name)").in("unlocode", codes)
          : { data: [], error: null };
        if (portErr) stats.errors.push(`ports enrich voyage events: ${portErr.message}`);
        const portName = new Map((portRows ?? []).map((p) => [p.unlocode, p.name as string]));
        const portRegion = new Map((portRows ?? []).map((p) => [p.unlocode, ((p as { regions?: { name?: string } | null }).regions?.name ?? null) as string | null]));

        const rows = events.map((e) => ({
          event_key: e.eventKey,
          topic: e.topic,
          ports: e.ports,
          port_names: e.ports.map((c) => portName.get(c) ?? c), // unknown codes pass through loudly, never dropped
          regions: [...new Set(e.ports.map((c) => portRegion.get(c)).filter((r): r is string => !!r))],
          cell_ids: e.cellIds,
          route_ids: e.routeIds,
          magnitude: e.magnitude,
          corroboration: e.corroboration,
          facts: e.facts,
          source_refs: e.sourceRefs,
          expires_at: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
        }));
        const { data: written, error: evErr } = await db
          .from("watch_events")
          .upsert(rows, { onConflict: "event_key" })
          .select("event_key");
        if (evErr) stats.errors.push(`watch_events voyage ${v.id}: ${evErr.message}`);
        else stats.events_written += (written ?? []).length; // count REAL writes, not attempts
      }

      // persist: the voyage board itself
      const nextLegs = legs.map((l) => {
        if (target && l === target && forecastEta) return { ...l, eta_forecast: forecastEta };
        return l;
      });
      const { error: upErr } = await db
        .from("voyages")
        .update({ status, legs: nextLegs, updated_at: now.toISOString() })
        .eq("id", v.id);
      if (upErr) stats.errors.push(`voyage update ${v.id}: ${upErr.message}`);
      else {
        stats.progressed++;
        if (status !== v.status) stats.status_changes++;
      }
    } catch (e) {
      stats.errors.push(`voyage ${v.id}: ${(e as Error).message}`);
    }
  }

  await appendAuditLog(db, "worker:voyage-progress", { stats });
  return stats;
}

function safeDistance(fix: { lat: unknown; lon: unknown }, portCode: string): number | null {
  try {
    return distanceFixToPort({ lat: Number(fix.lat), lon: Number(fix.lon) }, portCode);
  } catch {
    return null;
  }
}

function dayKeyOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}
