import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { decomposeImpact, partialPool, DEFAULT_POOL, type RateObservation, type Seat, type SignalDelta, type VoyageProfile } from "@/lib/engine/signals/model";
import { feedsToDeltas, cellTrendFeeds, insuranceTrendFeeds, cargoTonnageFeeds } from "@/lib/signals/feeds";
import { oilFeedsLive } from "@/lib/signals/market-feeds";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  cargo_qty_mt: z.number().positive(),
  fuel_mt: z.number().nonnegative(),
  days: z.number().positive(),
  cell_id: z.string(),
  seat: z.enum(["charterer", "owner"]).default("charterer"),
  deltas: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        delta: z.number(),
        unit: z.enum(["usd_per_mt_fuel", "pct_cell_rate", "usd_per_day", "usd_flat", "usd_per_mt_cargo"]),
        source: z.string(),
        sigma: z.number().optional(),
      }),
    )
    .optional(),
});

/**
 * POST /api/signals/impact — impact decomposition for a voyage (SOW F7 output).
 * The deterministic half of the stance: each signal → Δ$/mt on THIS voyage,
 * direction relative to the seat, source, net drift with error band, and the
 * basis note the UI must be able to quote verbatim ("basin-level model,
 * limited cell history" or "insufficient history — direction only").
 * The copilot narrates from this; it never re-derives it.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  const b = parsed.data;
  const voyage: VoyageProfile = { cargo_qty_mt: b.cargo_qty_mt, fuel_mt: b.fuel_mt, days: b.days, cell_id: b.cell_id };

  try {
    const db = supabaseAdmin();
    // the fitted level: signals_models first (the monthly fit), else pool the
    // ledger's fixtures on the fly with the same function and the same honesty
    const { data: model } = await db.from("signals_models").select("*").eq("market_cell_id", Number(b.cell_id)).maybeSingle();
    let estimate;
    if (model) {
      estimate = {
        cell_id: b.cell_id,
        basin_id: "",
        level: model.level_usd_mt as number | null,
        sigma: model.sigma as number | null,
        n_cell: model.n_fixtures as number,
        n_basin: 0,
        basis: model.basis as "cell" | "basin" | "none",
        note: model.note as string,
      };
    } else {
      const { data: fixtures } = await db.from("fixtures").select("rate, terms, fixed_on").not("fixed_on", "is", null).limit(500);
      const observations: RateObservation[] = [];
      for (const f of fixtures ?? []) {
        const r = (f as { rate?: { value?: number | null; unit?: string | null } }).rate;
        if (r?.unit === "usd_per_mt" && typeof r.value === "number") {
          observations.push({ cell_id: b.cell_id, basin_id: "", rate: r.value, at: (f as { fixed_on: string }).fixed_on, weight: 1 });
        }
      }
      estimate = partialPool(b.cell_id, observations, DEFAULT_POOL);
    }

    // deltas: caller-supplied, or the live feeds (cell trend + global feeds)
    const deltas: SignalDelta[] = b.deltas ?? feedsToDeltas([...(await cellTrendFeeds()), ...(await cargoTonnageFeeds())]);
    const insuranceFeeds = await insuranceTrendFeeds();
    const hitRateFeed = await db.from("signals_feeds").select("payload").eq("feed", "model_hit_rate").eq("scope", "signals-v0").order("as_of", { ascending: false }).limit(1).maybeSingle();

    const decomposition = decomposeImpact(voyage, estimate, deltas, b.seat as Seat);
    // oil futures are time-sensitive: fetched LIVE per request, never from a snapshot
    const oil = await oilFeedsLive();
    return NextResponse.json({
      voyage,
      seat: b.seat,
      estimate,
      decomposition,
      oil_futures: { live: oil.live, cached_at: oil.cached_at, feeds: oil.feeds, errors: oil.errors },
      insurance_trend: insuranceFeeds,
      model_hit_rate: (hitRateFeed?.data?.payload as Record<string, unknown>) ?? null,
      honesty: "below the fitted-n floor the lines carry direction only — no fabricated Δ$/mt",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
