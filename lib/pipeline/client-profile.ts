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
 *  2. It does not invent desk attribution — and since 0032 it no longer has to
 *     guess uniformly. `cargo_orders`/`estimates`/`fixtures` now carry
 *     `desk_id`, so a desk with enough attributed rows is derived from ITS OWN
 *     rows; a desk without still gets the tenant-wide picture. Which of the two
 *     a given profile is comes from the DATA, not the schema — rows written
 *     before 0032, and every ingest-derived row, carry null — so
 *     `derivation.grain` says which, per row, along with the count behind it.
 *
 *     Unattributed rows are never folded into a desk. They are tenant-scope
 *     only. Treating "we do not know whose this is" as "this desk's" is the
 *     same mistake `lib/chat/siblings.ts` refuses in the other direction: there
 *     it would widen what a desk SEES, here it would widen what a desk IS.
 *
 *     `vocabulary` and `side_profile` remain tenant-grain even on a per-desk
 *     row, because `corrections` carries no desk at all and negotiations are
 *     counted rather than attributed. `derivation.tenant_grain_fields` names
 *     them rather than letting the row's headline grain imply otherwise.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { resolveRegion } from "@/lib/market-cells";

export const DERIVER_VERSION = "client-profile-v1.0";

/** How far back the lane/cargo picture looks. A year of a desk's own trading. */
const WINDOW_DAYS = 365;
/** Lanes below this many observations are noise, not a trading pattern. */
const MIN_LANE_N = 2;

/**
 * Attributed rows a desk needs before it gets its OWN picture instead of the
 * tenant-wide one.
 *
 * 0032 put `desk_id` on the deal tables, but attribution is a property of the
 * DATA rather than the schema: rows written before it, and every ingest-derived
 * row, carry null. A desk with two attributed orders would get a "desk profile"
 * that reads as specific and is noise — worse than the shared picture it
 * replaces, which is at least honestly labelled as shared. Same reasoning as
 * `SIDE_MIN_N` and `MIN_LANE_N`: below a floor, say less.
 */
const MIN_DESK_ROWS = 5;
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

/**
 * Minimum observations before a per-counterparty seat is asserted at all.
 *
 * side_profile drives negotiation direction, so a seat inferred from one deal
 * is worse than no seat: it reads as knowledge and inverts the advice when
 * wrong. Below the floor the entry is still emitted, but flagged `thin` with its
 * n visible, so a consumer can see exactly how much is behind it.
 */
const SIDE_MIN_N = 3;

export interface ProfileStats {
  tenants: number;
  desks_written: number;
  lanes_total: number;
  vocabulary_terms: number;
  cells_watched: number;
  /** Desks whose profile was derived from their OWN rows, not the tenant's. */
  desks_own_grain: number;
  side_entries: number;
  side_thin: number;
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
  corrections: { field: string | null; old_value: unknown; new_value: unknown; source?: string | null }[],
): Record<string, string> {
  const vocab: Record<string, string> = {};
  for (const c of corrections) {
    // VOCABULARY COMES FROM WHAT THE DESK TYPED, not from every correction row.
    //
    // Estimate-card edits also land in `corrections`, and they are field VALUE
    // changes, not terminology: a seat correction owner→charterer would teach
    // this desk that "charterer" is its shorthand for "owner", and a delivery
    // basis fix would teach that "dop" means "aps". Those then rewrite future
    // extractions. A structured edit to a typed field is a data fix by
    // construction, whatever its values look like.
    if (typeof c.source === "string" && c.source.startsWith("estimate_")) continue;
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

/**
 * Port-code lane keys → region-pair keys.
 *
 * Exported for tests because this is exactly where watched_cells silently
 * broke: lanes are UN/LOCODE pairs ("EGALY→USNYC"), market_cells routes are
 * region pairs ("Med→Continent"), and comparing the two directly matched
 * nothing on any desk on any run. Unit tests passed on both sides of the join
 * while the join itself was dead.
 */
export function laneRegionPairs(
  lanes: { lane: string }[],
  codeToRegion: Map<string, string>,
): Set<string> {
  const out = new Set<string>();
  for (const l of lanes) {
    const [a, b] = l.lane.split("→");
    const ra = codeToRegion.get(a);
    const rb = codeToRegion.get(b);
    // A lane with either end unmapped is skipped, never half-matched.
    if (ra && rb) out.add(`${ra}→${rb}`);
  }
  return out;
}

export interface SideProfile {
  /** The seat this desk most often takes, when the evidence supports one. */
  default_seat: "charterer" | "owner" | "operator" | null;
  by_counterparty: {
    company_id: string;
    name: string;
    /** The seat WE take opposite them — the mirror of their role. */
    our_seat: "charterer" | "owner" | "operator" | null;
    counterparty_role: string | null;
    n: number;
    /** True when n is below the floor: present, but not to be relied on. */
    thin: boolean;
  }[];
  basis: string;
}

/** The seat we take opposite a counterparty is the mirror of theirs. */
const MIRROR: Record<string, "charterer" | "owner" | "operator"> = {
  owner: "charterer",
  charterer: "owner",
  trader: "owner",
};

/**
 * Per-counterparty seat, derived from the counterparty's recorded role.
 *
 * This is deliberately shallow, and says so. A company's `role` is the only
 * durable signal available until F5 accumulates relationship data, so every
 * entry carries its `n` and a `thin` flag rather than being silently omitted or
 * silently asserted. A default_seat is emitted only when the tenant's mirrored
 * roles actually agree — a desk that trades both sides gets null, which is the
 * truthful answer.
 */
export function deriveSideProfile(
  companies: { id: string; name: string; role: string | null }[],
  negotiationCount: number,
): SideProfile {
  const entries = companies
    .filter((c) => c.role)
    .map((c) => {
      const role = String(c.role).toLowerCase();
      return {
        company_id: c.id,
        name: c.name,
        our_seat: MIRROR[role] ?? null,
        counterparty_role: role,
        // No per-counterparty deal counts exist yet (negotiations carry no
        // company_id), so n is the tenant's negotiation volume — an upper
        // bound, and flagged accordingly rather than dressed up as per-party.
        n: negotiationCount,
        thin: negotiationCount < SIDE_MIN_N,
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const seats = new Set(entries.map((e) => e.our_seat).filter(Boolean));
  return {
    default_seat: seats.size === 1 ? [...seats][0]! : null,
    by_counterparty: entries,
    basis:
      "mirrored from companies.role; n is tenant negotiation volume, not per-counterparty " +
      "(negotiations carry no company_id yet). Entries below the floor are marked thin. " +
      "default_seat is null whenever the desk trades both sides.",
  };
}

/**
 * @param dbOverride Injected only by tests. The whole body was unreachable
 * without a live database, which is how a temporal dead zone — `codeToRegion`
 * read forty lines above its `const` — shipped as a `ReferenceError` that
 * killed the nightly run for every tenant with one live cargo order. `tsc` does
 * not see it through a nested arrow, so the only thing that can catch that
 * class of defect is running the function.
 */
export async function runClientProfileDerivation(
  dbOverride?: SupabaseClient,
  /** X42.19(d): derive-on-first-read scopes the run to ONE desk (the copilot
   *  capability's fallback when the nightly row is missing — a missing
   *  profile computes now and caches, never "come back tomorrow") */
  opts?: { onlyDeskId?: string },
): Promise<ProfileStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: ProfileStats = {
    tenants: 0, desks_written: 0, lanes_total: 0, vocabulary_terms: 0,
    cells_watched: 0, side_entries: 0, side_thin: 0, desks_own_grain: 0,
    grain: "tenant", warnings: [], errors: [],
  };

  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const sinceDate = since.slice(0, 10);

  let desksQ = db.from("desks").select("id, tenant_id");
  if (opts?.onlyDeskId) desksQ = desksQ.eq("id", opts.onlyDeskId);
  const { data: desks, error: desksErr } = await desksQ;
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
      .select("id, desk_id, load_port, disch_port, laycan_from, laycan_to, status, stem_qty, terms")
      .order("id", { ascending: true })
      .limit(MAX_ORDERS)
      .eq("tenant_id", tenantId);
    if (ordersErr) { stats.errors.push(`orders ${tenantId}: ${ordersErr.message}`); continue; }

    const { data: estimates, error: estErr } = await db
      .from("estimates")
      .select("desk_id, inputs")
      .eq("tenant_id", tenantId)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(MAX_ESTIMATES);
    if (estErr) stats.warnings.push(`estimates ${tenantId}: ${estErr.message}`);

    const { data: fixtures, error: fixErr } = await db
      .from("fixtures")
      .select("imo, desk_id, fixed_on, disputed")
      .eq("tenant_id", tenantId)
      .gte("fixed_on", sinceDate);
    if (fixErr) stats.warnings.push(`fixtures ${tenantId}: ${fixErr.message}`);

    // Estimate-card edits are excluded IN THE QUERY, not only in the reader.
    // One confirmed revision writes a row per teachable field, so inside a
    // most-recent-500 window they would crowd out the desk's actual "this is
    // wrong" taps — the profile would then be derived mostly from structured
    // field edits, which carry no terminology at all. `source is null` keeps the
    // pre-existing rows, which predate the column being set.
    //
    // Falls back to an unfiltered read if the filter is rejected. That filter
    // is the only PostgREST `not.like` in this codebase and there is no live
    // database here to prove the syntax against — and a rejected filter would
    // otherwise take out the WHOLE correction read, losing the desk's real taps
    // to protect them from crowding. `vocabularyFromCorrections` drops
    // estimate-sourced rows on its own, so the fallback is correct, just noisier.
    const correctionsQuery = () =>
      db.from("corrections")
        .select("field, old_value, new_value, source")
        .eq("tenant_id", tenantId)
        .order("created_at", { ascending: false })
        .limit(MAX_CORRECTIONS);

    let { data: corrections, error: corrErr } = await correctionsQuery()
      .or("source.is.null,source.not.like.estimate_*");
    if (corrErr) {
      const retry = await correctionsQuery();
      if (!retry.error) {
        stats.warnings.push(
          `corrections ${tenantId}: estimate-edit filter rejected (${corrErr.message}) — ` +
          `read unfiltered; vocabulary still excludes them, but they count against ` +
          `the ${MAX_CORRECTIONS} cap`,
        );
        corrections = retry.data;
        corrErr = null;
      }
    }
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
        // cargo_orders has no created_at and its id is a uuid, so its slice is
        // ARBITRARY, not recent. Estimates and corrections really are ordered by
        // time. Calling all three "most recent" was provenance that read as more
        // than it was.
        `estimates/corrections are the most recent N; cargo_orders has no ` +
        `created_at so its slice is arbitrary (ordered by uuid) — lanes may not ` +
        `reflect current trading`,
      );
    }

    // ---- codes -> regions, ONCE for the tenant ----------------------------
    //
    // Built from every port that appears anywhere in this tenant's orders and
    // estimates, not from one scope's lanes, because the per-desk pictures
    // below each need it and re-reading `ports` per desk would turn one query
    // into one-per-desk on a nightly job.
    //
    // BUILT ABOVE ITS FIRST READER. This block sat below the `active_inquiries`
    // map that reads it, which is a temporal dead zone: `ReferenceError` for
    // every tenant holding one live cargo order, thrown rather than continued,
    // so one busy tenant took the whole run down. `tsc` does not see it through
    // a nested arrow.
    const { data: regionRows, error: regionErr } = await db.from("regions").select("id, name");
    if (regionErr) {
      stats.warnings.push(
        `regions ${tenantId}: ${regionErr.message} — no lane could be resolved to a ` +
        `region, so watched_cells is empty for reasons unrelated to this desk`,
      );
    }
    const regionName = new Map((regionRows ?? []).map((r) => [r.id as number, String(r.name)]));

    const allCodes = [...new Set([
      ...(orders ?? []).flatMap((o) => [o.load_port, o.disch_port]),
      ...(estimates ?? []).flatMap((e) => {
        const i = (e.inputs ?? {}) as Record<string, unknown>;
        return [i.load_port, i.disch_port];
      }),
    ])].filter((c): c is string => typeof c === "string" && c.length > 0);

    const codeToRegion = new Map<string, string>();
    if (allCodes.length > 0) {
      const { data: portRows, error: portErr } = await db
        .from("ports")
        .select("unlocode, name, region_id")
        .in("unlocode", allCodes);
      if (portErr) stats.warnings.push(`ports ${tenantId}: ${portErr.message}`);
      for (const pr of portRows ?? []) {
        const region = pr.region_id != null ? regionName.get(pr.region_id as number) : null;
        const resolved = region ?? resolveRegion(String(pr.name ?? "")) ?? null;
        if (resolved) codeToRegion.set(String(pr.unlocode), resolved);
      }
    }
    const unmapped = allCodes.filter((c) => !codeToRegion.has(c));
    if (unmapped.length > 0) {
      stats.warnings.push(
        `tenant ${tenantId}: ${unmapped.length} lane port(s) have no region ` +
        `(${unmapped.slice(0, 8).join(", ")}) — their cells cannot be watched. ` +
        `Set ports.region_id for them.`,
      );
    }

    // ---- the cells, read once ---------------------------------------------
    const { data: cellRows, error: cellErr } = await db
      .from("market_cells")
      .select("id, vessel_class, route_id, routes(load_region_id, disch_region_id)")
      .not("route_id", "is", null);
    if (cellErr) stats.warnings.push(`market_cells ${tenantId}: ${cellErr.message}`);

    // "Active" is laycan-based, not status-based: a stem whose laycan has passed
    // is history even if nobody closed the row.
    const today = new Date().toISOString().slice(0, 10);

    /**
     * One derived picture over a SCOPE of rows.
     *
     * Called once for the tenant and once per attributed desk. Extracted rather
     * than duplicated for the reason this file already learned about the
     * coarsening rule: two copies of a derivation drift, and nobody notices
     * which copy a given desk was written from.
     */
    const picture = (
      scopedOrders: typeof orders,
      scopedEstimates: typeof estimates,
    ) => {
      // Lanes: cargo orders are the intent, estimates are the exploration. Both
      // count — a lane a desk keeps pricing but has not fixed is still its lane.
      const orderLanes = tally(scopedOrders ?? [], (o) => laneKey(o.load_port, o.disch_port));
      const estimateLanes = tally(scopedEstimates ?? [], (e) => {
        const i = (e.inputs ?? {}) as Record<string, unknown>;
        return laneKey(
          typeof i.load_port === "string" ? i.load_port : null,
          typeof i.disch_port === "string" ? i.disch_port : null,
        );
      });
      for (const [k, n] of estimateLanes) orderLanes.set(k, (orderLanes.get(k) ?? 0) + n);
      const lanes = topN(orderLanes, MIN_LANE_N, MAX_LANES);

      const watchedPorts = [...new Set(
        lanes.flatMap((l) => l.lane.split("→")).filter((pt) => pt.length > 0),
      )].sort();

      const active = (scopedOrders ?? [])
        .filter((o) => o.status === "active" && (!o.laycan_to || o.laycan_to >= today))
        .sort((a, b) => String(a.laycan_from ?? "").localeCompare(String(b.laycan_from ?? "")))
        .slice(0, 20)
        .map((o) => ({
          id: o.id as string,
          // Structured fields alongside the label: the F10 watcher was parsing
          // the leading "CODE→CODE" token back out of the display string to
          // score relevance, which is a display format doing load-bearing work.
          load_port: (o.load_port as string | null) ?? null,
          disch_port: (o.disch_port as string | null) ?? null,
          load_region: o.load_port ? codeToRegion.get(String(o.load_port)) ?? null : null,
          disch_region: o.disch_port ? codeToRegion.get(String(o.disch_port)) ?? null : null,
          laycan_from: (o.laycan_from as string | null) ?? null,
          laycan_to: (o.laycan_to as string | null) ?? null,
          stem_qty: (o.stem_qty as number | null) ?? null,
          label: `${o.load_port ?? "?"}→${o.disch_port ?? "?"}` +
            `${o.stem_qty ? ` ${o.stem_qty}mt` : ""}` +
            `${o.laycan_from ? ` laycan ${String(o.laycan_from).slice(5)}` : ""}`,
        }));

      const cargoes = [...new Set(
        (scopedOrders ?? [])
          .map((o) => ((o as Record<string, unknown>).terms as Record<string, unknown> | null)?.cargo)
          .filter((c): c is string => typeof c === "string" && c.length > 0),
      )].sort();

      // Lanes expressed as REGION pairs, which is the grain market_cells uses.
      const lanePairs = laneRegionPairs(lanes, codeToRegion);
      const watchedCells: number[] = [];
      for (const c of cellRows ?? []) {
        const route = (c as Record<string, unknown>).routes as
          | { load_region_id: number; disch_region_id: number }
          | null;
        if (!route) continue;
        const load = regionName.get(route.load_region_id);
        const disch = regionName.get(route.disch_region_id);
        if (!load || !disch) continue;
        // A desk "watches" a cell when it trades that basin pair.
        if (lanePairs.has(`${load}→${disch}`)) watchedCells.push(c.id as number);
      }

      return { lanes, watchedPorts, active, cargoes, watchedCells };
    };

    const vocabulary = vocabularyFromCorrections(corrections ?? []);

    // ---- side_profile: which seat this desk takes, per counterparty --------
    const { data: negotiations, error: negErr } = await db
      .from("negotiations")
      .select("id, state, ladder_events, cargo_order_id")
      .eq("tenant_id", tenantId)
      .limit(MAX_ORDERS);
    if (negErr) stats.warnings.push(`negotiations ${tenantId}: ${negErr.message}`);

    const { data: companies, error: coErr } = await db
      .from("companies")
      .select("id, name, role")
      .eq("tenant_id", tenantId)
      .limit(MAX_ORDERS);
    if (coErr) stats.warnings.push(`companies ${tenantId}: ${coErr.message}`);

    const sideProfile = deriveSideProfile(companies ?? [], (negotiations ?? []).length);
    stats.side_entries += sideProfile.by_counterparty.length;
    stats.side_thin += sideProfile.by_counterparty.filter((e) => e.thin).length;

    const tenantPicture = picture(orders, estimates);

    for (const deskId of deskIds) {
      // ---- PER-DESK GRAIN, where attribution actually exists ---------------
      //
      // 0032 put `desk_id` on cargo_orders/estimates/fixtures, so the blanket
      // "every desk in this tenant shares one derived picture" is no longer
      // true — but it is not universally false either, and which one applies
      // is a property of the DATA, not of the schema. Rows written before 0032,
      // and every ingest-derived row, carry null.
      //
      // So: a desk with enough attributed rows of its own gets its own picture;
      // a desk without gets the tenant one, and `derivation.grain` says which,
      // per row. Inferring a desk's book from a thin slice would be worse than
      // the shared picture it replaces — the shared one is at least honestly
      // labelled, while a two-order "desk profile" reads as specific and is
      // noise.
      //
      // UNATTRIBUTED ROWS ARE NEVER FOLDED INTO A DESK. They belong to the
      // tenant scope only. Treating "we do not know whose this is" as "this
      // desk's" is the same mistake the sibling lane refuses in `lib/chat/
      // siblings.ts`, pointed the other way: there it would widen what a desk
      // SEES, here it would widen what a desk IS.
      const myOrders = (orders ?? []).filter((o) => o.desk_id === deskId);
      const myEstimates = (estimates ?? []).filter((e) => e.desk_id === deskId);
      const myFixtures = (fixtures ?? []).filter((f) => f.desk_id === deskId);
      const attributed = myOrders.length + myEstimates.length;
      const perDesk = attributed >= MIN_DESK_ROWS;
      const view = perDesk ? picture(myOrders, myEstimates) : tenantPicture;

      const derivation = {
        grain: perDesk ? ("desk" as const) : ("tenant" as const),
        grain_note: perDesk
          ? `derived from this desk's own ${attributed} attributed row(s) (0032 desk_id)`
          : `only ${attributed} row(s) carry this desk's id (floor ${MIN_DESK_ROWS}) — ` +
            `showing the tenant-wide picture, which every desk in this tenant shares. ` +
            `Rows written before 0032, and all ingest-derived rows, carry no desk.`,
        attributed_rows: attributed,
        desk_grain_floor: MIN_DESK_ROWS,
        // cargo_orders has NO created_at column, so no window can be applied to
        // it — the estimate/fixture windows are real, the order set is all of
        // history. Recording one blanket window_days would have been provenance
        // that is written down and wrong.
        window_days: { estimates: WINDOW_DAYS, fixtures: WINDOW_DAYS, cargo_orders: null },
        // `vocabulary` and `side_profile` stay TENANT-grain even on a per-desk
        // row, and say so here rather than being quietly implied by the row's
        // headline grain. `corrections` carries no desk_id at all (0001 has only
        // `created_by`), and negotiations are counted, not attributed.
        not_derived: ["alert_prefs", "fixtures->lanes"],
        tenant_grain_fields: ["vocabulary", "side_profile", "counts.corrections"],
        side_profile_floor_n: SIDE_MIN_N,
        deriver_version: DERIVER_VERSION,
        truncated,
        // EVERY MEMBER AT THE ROW'S OWN GRAIN, or named as an exception.
        //
        // `counts` was a mixed-grain object with no marker: `orders` and
        // `estimates` switched to desk grain and `fixtures`/`corrections` did
        // not, so a `grain: "desk"` row reported the whole tenant's fixtures as
        // its own. `fixtures` carries `desk_id` since 0032 and simply was not
        // attributed — the same defect this commit fixed one field over.
        // `corrections` genuinely cannot be attributed, so it is named in
        // `tenant_grain_fields` rather than left to be inferred.
        counts: {
          orders: perDesk ? myOrders.length : (orders ?? []).length,
          estimates: perDesk ? myEstimates.length : (estimates ?? []).length,
          fixtures: (perDesk ? myFixtures : (fixtures ?? [])).filter((f) => !f.disputed).length,
          corrections: (corrections ?? []).length,
        },
        derived_at: new Date().toISOString(),
      };

      // Explicit column list, no alert_prefs: upsert would null out a column it
      // omits only if we listed it, but being explicit here is the point —
      // alert_prefs is user-owned and this job must never touch it.
      const { error: upErr } = await db.from("client_profiles").upsert(
        {
          desk_id: deskId,
          tenant_id: tenantId,
          lanes: view.lanes,
          cargoes: view.cargoes,
          active_inquiries: view.active,
          watched_ports: view.watchedPorts,
          watched_cells: view.watchedCells,
          side_profile: sideProfile,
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
      if (perDesk) stats.desks_own_grain++;
      // The RUN's grain is the weaker of what it actually wrote. It was
      // initialised "tenant" and never assigned — the run summary asserted
      // tenant grain while every desk in it got desk grain, which is the exact
      // defect this change fixes one level down. "desk" only once every written
      // profile is desk-grained; one fallback makes the run mixed.
      stats.grain = stats.desks_own_grain === stats.desks_written ? "desk" : "tenant";
      // PER DESK, not per tenant — these moved inside this loop when the
      // picture became per-desk, and their meaning changed with it. Named here
      // because a counter that silently changes what it counts is how a metric
      // stops being comparable across deploys. No consumer reads either today.
      stats.lanes_total += view.lanes.length;
      stats.cells_watched += view.watchedCells.length;
    }

    stats.vocabulary_terms += Object.keys(vocabulary).length;

    if (tenantPicture.lanes.length === 0) {
      stats.warnings.push(
        `tenant ${tenantId}: no lanes met the ${MIN_LANE_N}-observation floor — ` +
        `profile written empty rather than inventing a pattern from one order`,
      );
    }
  }

  await appendAuditLog(db, "worker:client-profile", { stats, window_days: WINDOW_DAYS });
  return stats;
}
