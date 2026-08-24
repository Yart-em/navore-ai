/**
 * X55.5 — the commissioned GEOMETRY BACKFILL for live orders.
 *
 * Basins are the control flow (X49.2 wins; the radius is demoted to the
 * named fallback), and the lane now ensures geometry on entry — but the
 * standing fleet of pre-X55.5 orders should not wait for its first lane run
 * to carry a circle. This is the one commissioned pass: every active/heard
 * order lacking a complete, inputs-current reach_basins set gets the same
 * ensure the lane entry runs — ensureReachBasins over the vendor-cached
 * chokepoint graph (the corridor legs are bought once EVER into the
 * permanent sea_route_cache), the legacy radial circle via
 * ensureReachRadius when the vendor is dark, NAMED either way.
 *
 * The semantics live here; the route (app/api/workers/reach-backfill) is the
 * thin secret-gated adapter. The one-off precedent (email-repair /
 * contact-dedup / tonnage-identity): dry-run DEFAULT, batched, idempotent,
 * self-chaining until queue_empty — NO cron, no WORKERS/QUEUES/vercel.json
 * entry (ops-incidents binds that registry to crons EXACTLY).
 *
 * Named counts:
 *   computed        — the isochrone stood and was persisted (or WOULD be, on
 *                     a dry run: the compute fires for real so the report
 *                     names what an apply stamps; only the cargo_orders write
 *                     is withheld — the sea_route_cache legs it rode stay
 *                     cached either way);
 *   fallback_radial — the vendor answered NO graph leg (dark or
 *                     unconfigured); the legacy radial circle was ensured
 *                     beside, NAMED (X49.2's own fallback doctrine);
 *   no_load_port    — REFUSED LOUDLY, per order, listed: no load_port code
 *                     on the row (a heard row's free text never resolved) or
 *                     a code neither the artifact nor the gazetteer places —
 *                     a POL is never guessed (X47.E1);
 *   no_cancelling   — listed: no laycan_to and the terms synthesize no
 *                     spot/prompt window (X49.3) — no budget exists to walk;
 *                     the lane still enters such an order and its sea gate
 *                     reports gates_inert;
 *   errors          — listed: the ensure answered unavailable/write-failed.
 *
 * Idempotent by the ensure functions' own freshness/inputs key: an order
 * whose complete basin set still matches (cancelling, load port, class) is
 * `fresh` and skipped — the honest re-run computes ZERO.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { appendAuditLog } from "@/lib/audit";
import { ensureReachBasins, readReachBasinsDoc, type IsochroneRouteFn } from "@/lib/ais/isochrone";
import { ensureReachRadius, portCoordsAny } from "@/lib/ais/reachability";
import { synthesizeCancelling, basinKeyForPoint } from "@/lib/engine/matching/laycan-inference";

/** The chain runaway wall — the tonnage-identity precedent's depth guard. */
export const REACH_BACKFILL_MAX_CHAIN_DEPTH = 25;

/** The scan page — the live cohort is ~500 rows, so this is one read; paged
 *  regardless because a cohort that outgrows the page must not truncate. */
const SCAN_PAGE = 500;

export interface ReachBackfillRefusal {
  order_id: string;
  reason: string;
}

export interface ReachBackfillStats {
  dry_run: boolean;
  /** every active/heard row examined this hop (the full cohort is scanned
   *  every hop so `remaining`/`queue_empty` are the truth, not an estimate). */
  scanned: number;
  /** complete basin set, inputs current — skipped, never recomputed. */
  fresh: number;
  /** the isochrone stood (persisted, or would-be on dry_run). */
  computed: number;
  /** vendor dark — the legacy radial circle stands, NAMED. */
  fallback_radial: number;
  /** a spot/prompt stem's window was synthesized (X49.3) to budget the walk. */
  cancelling_synthesized: number;
  no_load_port: ReachBackfillRefusal[];
  no_cancelling: ReachBackfillRefusal[];
  errors: ReachBackfillRefusal[];
  /** orders the batch cap deferred to the next hop (compute-eligible only —
   *  refusals are not work and never hold the chain open). */
  remaining: number;
  queue_empty: boolean;
  /** what this hop actually moved (writes, or would-be writes on dry_run) —
   *  the chain's honesty rule: a run that moves nothing fires nothing. */
  moved: number;
  notes: string[];
}

export interface ReachBackfillOpts {
  dryRun: boolean;
  batchSize: number;
  tenantId?: string;
  /** X49.2's route seam — production defaults inside ensureReachBasins to
   *  vendorSeaRouteNm (cache-first); the tests drive fixtures through it. */
  route?: IsochroneRouteFn;
  /** the caller's clock, never the wall's — a test run computes the SAME
   *  circles every time (the x42-20 time-bomb lesson). */
  now?: Date;
  /** per-order graph budget, bounded so a hop fits the route's maxDuration. */
  budgetMs?: number;
  maxBuys?: number;
}

interface CohortRow {
  id: string;
  tenant_id: string;
  status: string | null;
  load_port: string | null;
  load_lat: number | null;
  load_lon: number | null;
  laycan_from: string | null;
  laycan_to: string | null;
  terms: unknown;
  reach_basins: unknown;
  reach_radius_nm: number | null;
  reach_inputs: unknown;
}

export async function runReachBackfill(
  opts: ReachBackfillOpts,
  db: SupabaseClient,
): Promise<ReachBackfillStats> {
  const now = opts.now ?? new Date();
  const stats: ReachBackfillStats = {
    dry_run: opts.dryRun,
    scanned: 0, fresh: 0, computed: 0, fallback_radial: 0, cancelling_synthesized: 0,
    no_load_port: [], no_cancelling: [], errors: [],
    remaining: 0, queue_empty: false, moved: 0,
    notes: [],
  };
  const persist = !opts.dryRun;
  /** the POL read, once per port code per hop — the gazetteer round trip is
   *  not paid per order. */
  const coordsByPort = new Map<string, { lat: number; lon: number } | null>();
  const coordsOf = async (code: string) => {
    if (!coordsByPort.has(code)) coordsByPort.set(code, await portCoordsAny(db, code));
    return coordsByPort.get(code) ?? null;
  };

  let processed = 0; // compute-eligible orders ensured this hop (the batch)
  for (let from = 0; ; from += SCAN_PAGE) {
    let q = db.from("cargo_orders")
      .select("id, tenant_id, status, load_port, load_lat, load_lon, laycan_from, laycan_to, terms, reach_basins, reach_radius_nm, reach_inputs")
      .in("status", ["active", "heard"])
      .order("id")
      .range(from, from + SCAN_PAGE - 1);
    if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
    const { data, error } = await q;
    if (error) throw new Error(`reach-backfill cohort read: ${error.message}`);
    const rows = (data ?? []) as CohortRow[];
    for (const o of rows) {
      stats.scanned++;
      const terms = (o.terms ?? {}) as Record<string, unknown>;
      const vesselClass = (terms.vessel_class as string | null) ?? null;
      const loadPort = o.load_port ?? null;

      // ── the POL, or a loud refusal ──
      if (!loadPort) {
        stats.no_load_port.push({
          order_id: o.id,
          reason: `no load_port on the row (status ${o.status ?? "?"}) — the heard free text (terms.load_text "${String(terms.load_text ?? "∅").slice(0, 60)}") was never resolved to a port code; the graph needs a POL, never a guessed one (X47.E1)`,
        });
        continue;
      }
      const coords = await coordsOf(loadPort);
      if (!coords) {
        stats.no_load_port.push({
          order_id: o.id,
          reason: `load_port ${loadPort} resolves to NO coordinates — the routing artifact and the gazetteer are both silent; a POL is never guessed (X42.27c)`,
        });
        continue;
      }

      // ── the cancelling the budget walks against: stated/registered, else
      //    the X49.3 synthesis for a spot/prompt stem ──
      let cancelling = Number.isFinite(Date.parse(o.laycan_to ?? "")) ? o.laycan_to as string : null;
      if (cancelling == null) {
        const synth = await synthesizeCancelling(db, {
          text: [terms.raw, terms.terms_text, terms.text, terms.cargo, terms.source_text, terms.laycan_text_from, terms.laycan_text_to]
            .filter((x): x is string => typeof x === "string" && x.trim() !== "")
            .join(" "),
          basin: basinKeyForPoint(coords.lat, coords.lon),
          size_class: vesselClass,
          now,
        });
        if (synth) { cancelling = synth.to; stats.cancelling_synthesized++; }
      }
      if (cancelling == null) {
        stats.no_cancelling.push({
          order_id: o.id,
          reason: "no laycan_to and the terms carry no spot/prompt window to synthesize (X49.3) — no budget exists to walk; the lane still enters this order and its sea gate reports gates_inert",
        });
        continue;
      }

      // ── freshness, the ensure functions' own inputs key ──
      const stored = readReachBasinsDoc(o.reach_basins);
      if (stored != null && stored.complete && stored.basins.length > 0 &&
        stored.inputs.laycan_to === cancelling && stored.inputs.load_port === loadPort && stored.inputs.vessel_class === vesselClass) {
        stats.fresh++;
        continue;
      }

      if (processed >= opts.batchSize) { stats.remaining++; continue; }
      processed++;

      // ── the ensure: basins FIRST, the radial circle the named fallback ──
      const iso = await ensureReachBasins(db, {
        id: o.id, laycan_to: cancelling, load_port: loadPort,
        reach_basins: o.reach_basins, terms: o.terms,
      }, {
        ...(opts.route ? { route: opts.route } : {}), now,
        persist, ...(opts.budgetMs ? { budgetMs: opts.budgetMs } : {}), ...(opts.maxBuys ? { maxBuys: opts.maxBuys } : {}),
      });
      if (iso.source === "isochrone") {
        if (iso.recomputed) { stats.computed++; stats.moved++; }
        else stats.fresh++; // a fresher writer beat this hop to it — the set rides
        continue;
      }
      if (iso.source === "radial_fallback") {
        const rr = await ensureReachRadius(db, {
          id: o.id, laycan_to: cancelling, load_port: loadPort,
          reach_radius_nm: o.reach_radius_nm, reach_inputs: o.reach_inputs, terms: o.terms,
        }, { now, persist });
        if (rr.radius_nm != null) {
          stats.fallback_radial++;
          if (rr.recomputed) stats.moved++;
          stats.notes.push(`${o.id} (${loadPort}): vendor dark — the LEGACY radial circle ${rr.radius_nm.toLocaleString()} nm stands (the NAMED fallback, X49.2)`);
        } else {
          stats.errors.push({ order_id: o.id, reason: `radial fallback could not stand either: ${rr.notes.join(" · ").slice(0, 200)}` });
        }
        continue;
      }
      // unavailable — the POL/cancelling were pre-filtered above, so this is
      // the write failing; listed, never silent
      stats.errors.push({ order_id: o.id, reason: (iso.notes[iso.notes.length - 1] ?? "reach_basins unavailable").slice(0, 200) });
    }
    if (rows.length < SCAN_PAGE) break;
  }

  stats.queue_empty = stats.remaining === 0;
  if (stats.no_load_port.length) {
    stats.notes.push(`${stats.no_load_port.length} order(s) REFUSED — no resolvable load port (listed in no_load_port); a POL is never guessed, and these orders need the port resolved before any circle can stand`);
  }
  if (stats.no_cancelling.length) {
    stats.notes.push(`${stats.no_cancelling.length} order(s) carry no cancelling and synthesize none (listed in no_cancelling) — the lane enters them regardless; the sea gate reports gates_inert (X49.3)`);
  }
  try {
    await appendAuditLog(db, "worker:reach-backfill", { stats: { ...stats, notes: stats.notes.slice(0, 10) } });
  } catch { /* the audit stamp is telemetry — it never fails the pass */ }
  return stats;
}

/**
 * The self-chain decision (the signature-mine / tonnage-identity precedent):
 * work remains AND this run moved work AND the depth wall stands. A DRY RUN
 * never chains — one report. A vendor-dark run that could only re-attempt
 * the same unanswered legs moves nothing and stops itself, named.
 */
export function reachBackfillChainBody(
  stats: Pick<ReachBackfillStats, "dry_run" | "queue_empty" | "moved">,
  aim: { tenantId?: string; batchSize?: number },
  chainDepth: number,
): Record<string, unknown> | null {
  if (stats.dry_run || stats.queue_empty || stats.moved === 0 || chainDepth >= REACH_BACKFILL_MAX_CHAIN_DEPTH) return null;
  return {
    dry_run: false,
    ...(aim.tenantId ? { tenant_id: aim.tenantId } : {}),
    ...(aim.batchSize ? { batch_size: aim.batchSize } : {}),
    chain_depth: chainDepth + 1,
  };
}
