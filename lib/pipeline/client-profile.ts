/**
 * F9 — client profile, derived nightly. NO FORMS, NO LLM.
 *
 * The planner reads this on EVERY inquiry (default cells, disambiguation, not
 * asking a question the desk already answered), and the relevance watcher reads
 * it for every proactive update — the same congestion event scores 0.93 for a
 * desk with two live Alexandria stems and 0.04 for a USG-only desk. So this is
 * a small table that decides a lot, and it is derived from what the desk
 * actually did rather than from what anyone typed into a settings screen.
 *
 * TWO THINGS THIS DELIBERATELY DOES NOT DO:
 *
 *  1. It never writes `alert_prefs`. Those are user-set. A nightly job that
 *     recomputes them would silently revert a desk's muting the morning after
 *     they set it — the classic derived-job-clobbers-user-intent bug.
 *
 *  2. It does not invent desk attribution. cargo_orders/fixtures/estimates
 *     carry tenant_id but no desk_id today, so a per-desk picture is not
 *     derivable. Rather than fabricate one, every desk in a tenant gets the
 *     tenant-wide picture and `derivation.grain` says "tenant" out loud. When
 *     desk_id lands on the deal tables this tightens to "desk" and the consumers
 *     do not change.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const DERIVER_VERSION = "client-profile-v1.0";

/** How far back the lane/cargo picture looks. A year of a desk's own trading. */
const WINDOW_DAYS = 365;
/** Lanes below this many observations are noise, not a trading pattern. */
const MIN_LANE_N = 2;
const MAX_LANES = 25;
const MAX_VOCAB = 50;
/**
 * Read caps. A profile derived from a capped read is a PARTIAL picture, and a
 * partial picture presented as complete is the quiet version of being wrong —
 * so hitting either cap is reported in `warnings` and stamped into
 * `derivation.truncated`, never swallowed.
 */
const MAX_ESTIMATES = 1000;
const MAX_CORRECTIONS = 500;
/**
 * Supabase's API caps a response at 1000 rows by default. Asking for 2000 and
 * believing the answer means the "deterministic" lane ranking silently reflects
 * an arbitrary 1000-row slice that can differ run to run — so the cap is stated
 * here, an explicit order makes the slice stable, and hitting it is reported.
 */
const MAX_ORDERS = 1000;

export interface ProfileStats {
  tenants: number;
  desks_written: number;
  lanes_total: number;
  vocabulary_terms: number;
  grain: "tenant" | "desk";
  warnings: string[];
  errors: string[];
}

interface LaneCount { lane: string; n: number }

const laneKey = (load: string | null, disch: string | null): string | null =>
  load && disch ? `${load}→${disch}` : null;

function tally<T>(rows: T[], key: (r: T) => string | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (!k) continue;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/** Exported for tests — the ranking must be stable, not merely plausible. */
export function topN(counts: Map<string, number>, min: number, max: number): LaneCount[] {
  return [...counts.entries()]
    .filter(([, n]) => n >= min)
    // count desc, then key asc — deterministic across runs, so a profile only
    // changes when the underlying trading changed
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, max)
    .map(([lane, n]) => ({ lane, n }));
}

/**
 * Vocabulary the desk actually uses, learned from its own corrections.
 *
 * When someone retypes an extracted port as what they meant ("alex" → EGALY),
 * that correction is ground truth about this desk's shorthand — far better
 * evidence than guessing from free text, and it is already typed and stored.
 */
export function vocabularyFromCorrections(
  corrections: { field: string | null; old_value: unknown; new_value: unknown }[],
): Record<string, string> {
  const vocab: Record<string, string> = {};
  for (const c of corrections) {
    const from = typeof c.old_value === "string" ? c.old_value.trim() : null;
    const to = typeof c.new_value === "string" ? c.new_value.trim() : null;
    if (!from || !to || from.toLowerCase() === to.toLowerCase()) continue;
    // Only shorthand→canonical mappings are useful vocabulary; a numeric or
    // long-prose correction is a data fix, not a term.
    if (from.length > 24 || to.length > 24) continue;
    if (/^\d+([.,]\d+)?$/.test(from)) continue;
    vocab[from.toLowerCase()] = to;
    if (Object.keys(vocab).length >= MAX_VOCAB) break;
  }
  return vocab;
}

export async function runClientProfileDerivation(): Promise<ProfileStats> {
  const db = supabaseAdmin();
  const stats: ProfileStats = {
    tenants: 0, desks_written: 0, lanes_total: 0, vocabulary_terms: 0,
    grain: "tenant", warnings: [], errors: [],
  };

  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const sinceDate = since.slice(0, 10);

  const { data: desks, error: desksErr } = await db.from("desks").select("id, tenant_id");
  if (desksErr) throw new Error(`desk fetch failed: ${desksErr.message}`);
  if ((desks ?? []).length === 0) {
    stats.warnings.push("no desks — nothing to derive; the planner will run without a profile");
    return stats;
  }

  const byTenant = new Map<string, string[]>();
  for (const d of desks ?? []) {
    const list = byTenant.get(d.tenant_id) ?? [];
    list.push(d.id);
    byTenant.set(d.tenant_id, list);
  }
  stats.tenants = byTenant.size;

  for (const [tenantId, deskIds] of byTenant) {
    const { data: orders, error: ordersErr } = await db
      .from("cargo_orders")
      .select("id, load_port, disch_port, laycan_from, laycan_to, status, stem_qty, terms")
      .order("id", { ascending: true })
      .limit(MAX_ORDERS)
      .eq("tenant_id", tenantId);
    if (ordersErr) { stats.errors.push(`orders ${tenantId}: ${ordersErr.message}`); continue; }

    const { data: estimates, error: estErr } = await db
      .from("estimates")
      .select("inputs")
      .eq("tenant_id", tenantId)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(MAX_ESTIMATES);
    if (estErr) stats.warnings.push(`estimates ${tenantId}: ${estErr.message}`);

    const { data: fixtures, error: fixErr } = await db
      .from("fixtures")
      .select("imo, fixed_on, disputed")
      .eq("tenant_id", tenantId)
      .gte("fixed_on", sinceDate);
    if (fixErr) stats.warnings.push(`fixtures ${tenantId}: ${fixErr.message}`);

    const { data: corrections, error: corrErr } = await db
      .from("corrections")
      .select("field, old_value, new_value")
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: false })
      .limit(MAX_CORRECTIONS);
    if (corrErr) stats.warnings.push(`corrections ${tenantId}: ${corrErr.message}`);

    // No silent caps: say which reads were truncated, and record it on the row
    // so a consumer can see the picture is partial without reading the logs.
    const truncated: string[] = [];
    if ((orders ?? []).length >= MAX_ORDERS) truncated.push(`cargo_orders@${MAX_ORDERS}`);
    if ((estimates ?? []).length >= MAX_ESTIMATES) truncated.push(`estimates@${MAX_ESTIMATES}`);
    if ((corrections ?? []).length >= MAX_CORRECTIONS) truncated.push(`corrections@${MAX_CORRECTIONS}`);
    if (truncated.length > 0) {
      stats.warnings.push(
        `tenant ${tenantId}: derivation read hit its cap (${truncated.join(", ")}) — ` +
        `lanes and vocabulary reflect the most recent slice only`,
      );
    }

    // Lanes: cargo orders are the intent, estimates are the exploration. Both
    // count — a lane a desk keeps pricing but has not fixed is still its lane.
    const orderLanes = tally(orders ?? [], (o) => laneKey(o.load_port, o.disch_port));
    const estimateLanes = tally(estimates ?? [], (e) => {
      const i = (e.inputs ?? {}) as Record<string, unknown>;
      return laneKey(
        typeof i.load_port === "string" ? i.load_port : null,
        typeof i.disch_port === "string" ? i.disch_port : null,
      );
    });
    for (const [k, n] of estimateLanes) orderLanes.set(k, (orderLanes.get(k) ?? 0) + n);
    const lanes = topN(orderLanes, MIN_LANE_N, MAX_LANES);

    const watchedPorts = [...new Set(
      lanes.flatMap((l) => l.lane.split("→")).filter((p) => p.length > 0),
    )].sort();

    // "Active" is laycan-based, not status-based: a stem whose laycan has passed
    // is history even if nobody closed the row.
    const today = new Date().toISOString().slice(0, 10);
    const active = (orders ?? [])
      .filter((o) => o.status === "active" && (!o.laycan_to || o.laycan_to >= today))
      .sort((a, b) => String(a.laycan_from ?? "").localeCompare(String(b.laycan_from ?? "")))
      .slice(0, 20)
      .map((o) => ({
        id: o.id as string,
        label: `${o.load_port ?? "?"}→${o.disch_port ?? "?"}` +
          `${o.stem_qty ? ` ${o.stem_qty}mt` : ""}` +
          `${o.laycan_from ? ` laycan ${String(o.laycan_from).slice(5)}` : ""}`,
      }));

    const cargoes = [...new Set(
      (orders ?? [])
        .map((o) => ((o as Record<string, unknown>).terms as Record<string, unknown> | null)?.cargo)
        .filter((c): c is string => typeof c === "string" && c.length > 0),
    )].sort();

    const vocabulary = vocabularyFromCorrections(corrections ?? []);

    const derivation = {
      grain: "tenant" as const,
      grain_note: "cargo_orders/fixtures/estimates carry no desk_id; every desk in this tenant shares one derived picture",
      // cargo_orders has NO created_at column, so no window can be applied to
      // it — the estimate/fixture windows are real, the order set is all of
      // history. Recording one blanket window_days would have been provenance
      // that is written down and wrong.
      window_days: { estimates: WINDOW_DAYS, fixtures: WINDOW_DAYS, cargo_orders: null },
      not_derived: ["watched_cells", "side_profile", "alert_prefs", "fixtures->lanes"],
      deriver_version: DERIVER_VERSION,
      truncated,
      counts: {
        orders: (orders ?? []).length,
        estimates: (estimates ?? []).length,
        fixtures: (fixtures ?? []).filter((f) => !f.disputed).length,
        corrections: (corrections ?? []).length,
      },
      derived_at: new Date().toISOString(),
    };

    for (const deskId of deskIds) {
      // Explicit column list, no alert_prefs: upsert would null out a column it
      // omits only if we listed it, but being explicit here is the point —
      // alert_prefs is user-owned and this job must never touch it.
      const { error: upErr } = await db.from("client_profiles").upsert(
        {
          desk_id: deskId,
          tenant_id: tenantId,
          lanes,
          cargoes,
          active_inquiries: active,
          watched_ports: watchedPorts,
          vocabulary,
          derivation,
          derived_at: new Date().toISOString(),
        },
        { onConflict: "desk_id" },
      );
      if (upErr) {
        stats.errors.push(`profile ${deskId}: ${upErr.message}`);
        continue;
      }
      stats.desks_written++;
    }

    stats.lanes_total += lanes.length;
    stats.vocabulary_terms += Object.keys(vocabulary).length;

    if (lanes.length === 0) {
      stats.warnings.push(
        `tenant ${tenantId}: no lanes met the ${MIN_LANE_N}-observation floor — ` +
        `profile written empty rather than inventing a pattern from one order`,
      );
    }
  }

  await appendAuditLog(db, "worker:client-profile", { stats, window_days: WINDOW_DAYS });
  return stats;
}
