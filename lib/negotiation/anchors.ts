/**
 * The two anchors a quote is judged against: our engine run, and the cell.
 *
 * Deliberately does NOT re-run the voyage engine. §3.2 says stage outcomes are
 * persisted, citable and reusable across inquiries — the estimate computed when
 * this cargo was priced is the same estimate the negotiation argues from, and
 * re-running it here would (a) cost latency the hot path does not have and
 * (b) risk the desk being shown a breakeven that differs from the one on the
 * estimate card for no reason they can see.
 *
 * When there is no engine run for the deal, this says so. That is a blocking
 * gap, not a prompt to invent a breakeven.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { marketAnchorFrom, unavailableMarket, type EngineAnchor, type MarketAnchor } from "./verify";

export interface AnchorLookup {
  tenant_id: string;
  negotiation_id?: string | null;
  /** Cell to read the market from; null skips the market half explicitly. */
  market_cell_id?: number | null;
  /** Unit the quote is in, so anchors are comparable without conversion. */
  unit: string;
  /** The quote's basis key, so the matching cell snapshot can be selected. */
  basis_key?: string | null;
  /** Desk's target return, used when the estimate stored a target-based breakeven. */
  estimate_id?: string | null;
}

export interface AnchorResult {
  engine: EngineAnchor | null;
  market: MarketAnchor;
  /** Why the engine anchor is missing, when it is. */
  engine_gap: string | null;
}

/**
 * Pull the most recent engine run for this deal, plus the cell snapshot.
 *
 * Both reads are tenant-filtered. The worker client bypasses RLS, so a missing
 * filter here is a cross-tenant read of another desk's economics — which in a
 * negotiation context is about as damaging as this product gets.
 */
export async function loadAnchors(db: SupabaseClient, q: AnchorLookup): Promise<AnchorResult> {
  const engineResult = await loadEngineAnchor(db, q);

  let market: MarketAnchor;
  if (q.market_cell_id == null) {
    market = unavailableMarket(q.unit, "no market cell linked to this negotiation");
  } else {
    const { data, error } = await db
      .from("market_index_snapshots")
      .select("level, spread, n_observations, n_contributors, computed_at, is_published, basis_key")
      .eq("market_cell_id", q.market_cell_id)
      .eq("is_published", true)
      // Prefer a snapshot on the SAME basis as the quote. A pooled (null-basis)
      // snapshot is still returned when that is all there is, and verify.ts
      // refuses it explicitly rather than comparing across bases.
      .order("computed_at", { ascending: false })
      .limit(4);
    const rows = (data ?? []) as Record<string, unknown>[];
    const onBasis = q.basis_key ? rows.find((r) => r.basis_key === q.basis_key) : undefined;
    const chosen = onBasis ?? rows[0];
    market = error
      ? unavailableMarket(q.unit, `market snapshot unavailable: ${error.message}`)
      : marketAnchorFrom(
          chosen
            ? {
                level: chosen.level as number | null,
                spread: chosen.spread as number | null,
                n_observations: (chosen.n_observations as number) ?? 0,
                n_contributors: (chosen.n_contributors as number) ?? 0,
                computed_at: chosen.computed_at as string,
                basis_key: (chosen.basis_key as string | null) ?? null,
              }
            : null,
          q.unit,
        );
  }

  return { engine: engineResult.anchor, market, engine_gap: engineResult.gap };
}

async function loadEngineAnchor(
  db: SupabaseClient,
  q: AnchorLookup,
): Promise<{ anchor: EngineAnchor | null; gap: string | null }> {
  // The estimate MUST belong to this deal.
  //
  // This previously ordered by created_at and took the newest estimate the
  // tenant had — for any voyage. A desk that priced Santos→Rotterdam an hour
  // ago and is now negotiating a Black Sea cargo would have had its quote
  // judged against the Santos breakeven, and every downstream number (verdict,
  // counter, walk-away) would have been confidently wrong with nothing in the
  // output to show it. Refusing is the only safe behaviour: a negotiation
  // verdict without the right breakeven is not a weaker answer, it is a
  // different deal's answer.
  let estimateId = q.estimate_id ?? null;
  let dealScopeUnverified = false;

  // Resolve the deal's own estimate. Two links, most specific first:
  //   1. negotiations.estimate_id — set when a cargo was priced more than once
  //      and this deal argues from a particular run.
  //   2. the cargo order the negotiation is for.
  // A caller-supplied estimate_id is checked against the SAME deal below, so it
  // cannot point at an unrelated voyage.
  let dealCargoOrderId: string | null = null;
  if (q.negotiation_id) {
    const { data: neg } = await db
      .from("negotiations")
      .select("cargo_order_id, estimate_id")
      .eq("id", q.negotiation_id)
      .eq("tenant_id", q.tenant_id)
      .maybeSingle();
    dealCargoOrderId = (neg?.cargo_order_id as string | null) ?? null;
    if (!estimateId) estimateId = (neg?.estimate_id as string | null) ?? null;

    if (!estimateId && dealCargoOrderId) {
      const { data: byCargo } = await db
        .from("estimates")
        .select("id")
        .eq("tenant_id", q.tenant_id)
        .eq("cargo_order_id", dealCargoOrderId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      estimateId = (byCargo?.id as string | null) ?? null;
    }
  }

  if (!estimateId) {
    return {
      anchor: null,
      gap:
        "no engine run is linked to this deal — pass estimate_id, or price the voyage " +
        "against its cargo order first. The most recent unrelated estimate is NOT a " +
        "substitute: it would anchor this negotiation to a different voyage's economics.",
    };
  }

  const { data, error } = await db
    .from("estimates")
    .select("id, engine_version, inputs, outputs, cargo_order_id, created_at")
    .eq("tenant_id", q.tenant_id)
    .eq("id", estimateId)
    .maybeSingle();
  if (error) return { anchor: null, gap: `engine run lookup failed: ${error.message}` };
  if (!data) {
    return { anchor: null, gap: `engine run ${estimateId} not found for this tenant` };
  }

  // Tenant-scoped is not deal-scoped. A caller-supplied estimate_id was trusted
  // on the strength of the tenant check alone, which left the intra-tenant
  // version of the wrong-voyage anchor fully reachable — the client just had to
  // name it. FAIL CLOSED: an estimate that cannot be PROVEN to belong to this
  // deal is refused, including the (currently universal) case where the estimate
  // row predates cargo_order_id and carries none.
  if (dealCargoOrderId) {
    if (!data.cargo_order_id) {
      return {
        anchor: null,
        gap:
          `estimate ${data.id} carries no cargo_order_id, so it cannot be shown to belong ` +
          `to this negotiation. Re-run the estimate against the cargo order (0019 adds the ` +
          `column) rather than anchoring on an unverifiable voyage.`,
      };
    }
    if (data.cargo_order_id !== dealCargoOrderId) {
      return {
        anchor: null,
        gap:
          `estimate ${data.id} was priced for a different cargo order than this negotiation — ` +
          `its breakeven describes another voyage`,
      };
    }
  } else if (q.estimate_id) {
    // No negotiation to check against, so the deal link cannot be verified at
    // all. Usable, but the caller must be told the guard did not run.
    dealScopeUnverified = true;
  }

  const outputs = (data.outputs ?? {}) as Record<string, unknown>;
  const breakeven = readBreakeven(outputs);
  if (breakeven === null) {
    return { anchor: null, gap: `engine run ${data.id} carries no breakeven figure in its outputs` };
  }

  const flags = (outputs.input_flags ?? {}) as Record<string, { source?: string }>;
  // The breakeven is only "sourced" if the inputs behind it were. A breakeven
  // built on a defaulted bunker price is an assumption wearing a number's
  // clothes, and it is about to be quoted at a counterparty.
  const anyAssumed = Object.values(flags).some((f) => f?.source === "assumed");
  // NO FLAGS IS NOT CLEAN FLAGS. `Object.values({}).some(...)` is false, so an
  // engine run carrying no `input_flags` at all — an older run, a route that
  // never wrote them — was labelled `sourced`: the strongest provenance claim
  // this system makes, awarded for an absence of evidence. The SOW rule is that
  // every number is flagged sourced|assumed, and "we did not record it" is
  // assumed. Failing the other way quotes an unprovenanced figure at a
  // counterparty as if it were audited.
  const noProvenance = Object.keys(flags).length === 0;

  return {
    anchor: {
      breakeven: {
        value: breakeven.value,
        source: anyAssumed || noProvenance ? "assumed" : "sourced",
        note: anyAssumed
          ? "one or more engine inputs were assumed, not sourced"
          : noProvenance
            ? `engine run ${data.id} recorded no input provenance, so its breakeven cannot ` +
              `be called sourced — treated as assumed until the run carries input_flags`
            : undefined,
      },
      implied_tce: null,
      // The unit is the ENGINE'S, never the quote's.
      //
      // Labelling the anchor with `q.unit` was catastrophic and silent: a $/mt
      // breakeven of 24.5 was tagged usd_per_day, compared against a 14,500
      // $/day quote, and returned vs_breakeven = 14,475.5 with verdict
      // "workable" and a walk-away of 24.5 $/day. It also defeated verify.ts's
      // cross-unit guard, whose whole job is to catch exactly that — the guard
      // compares quote.unit to engine.unit, and both had been forced equal.
      unit: breakeven.unit,
      engine_version: String(data.engine_version ?? "unknown"),
      graph_version: (outputs.graph_version as string | null) ?? null,
    },
    gap: dealScopeUnverified
      ? `estimate ${data.id} was named directly with no negotiation to check it against — ` +
        `the deal-scope guard did not run`
      : null,
  };
}

/**
 * Find the breakeven in an engine output blob, WITH ITS UNIT.
 *
 * The unit is not optional metadata here — a $/mt freight breakeven and a $/day
 * TCE differ by three orders of magnitude, and the field name is the only thing
 * that says which one a given engine version wrote. The voyage engine's shape
 * has moved (v0 → v2) and is owned by another workstream, so this reads
 * defensively across the known shapes and returns null rather than reaching for
 * the first number it can find.
 */
function readBreakeven(outputs: Record<string, unknown>): { value: number; unit: string } | null {
  const result = (outputs.result ?? {}) as Record<string, unknown>;

  const be = result.breakeven_rate_usd_mt_at_target_tce as Record<string, unknown> | undefined;
  if (be && typeof be.rate === "number") return { value: be.rate, unit: "usd_per_mt" };

  const beUnit = typeof result.breakeven_unit === "string" ? result.breakeven_unit : null;
  if (typeof result.breakeven === "number" && beUnit) return { value: result.breakeven, unit: beUnit };
  if (typeof outputs.breakeven === "number" && typeof outputs.breakeven_unit === "string") {
    return { value: outputs.breakeven as number, unit: outputs.breakeven_unit as string };
  }

  if (typeof result.tce_usd_day === "number") {
    return { value: result.tce_usd_day, unit: "usd_per_day" };
  }
  // A bare `breakeven` with no unit is unusable: guessing which of $/mt or
  // $/day it is would reintroduce the same 1000x error from the other side.
  return null;
}
