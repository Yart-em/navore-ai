import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { FxError, fetchFxRate } from "@/lib/engine/voyage-v2/fx";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { VoyageRouteError } from "@/lib/engine/voyage-v2/route";
import { RoutingError } from "@/lib/engine/routing";
import { fetchInsurancePrelude } from "@/lib/engine/voyage-v2/ap-table";
import { resolveStampDeskId } from "@/lib/desk/attribute";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/engine/estimate — voyage-v2 deterministic estimator (SOW F6,
 * Voyage-Estimator-Spec). Secret-gated until auth is wired (same convention
 * as /api/engine/voyage). Body: EstimateInput (zod-validated at the boundary).
 * War risk: priced from the insurance_context AP table against actual JWC
 * sea-miles (F8); user-entered x.warAp/x.crewWar always win.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = EstimateInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid EstimateInput", issues: parsed.error.issues.slice(0, 10) },
      { status: 400 },
    );
  }

  try {
    const input = parsed.data;
    // F6 S1 weather sampling (opt-in): legs the user left at wf=0 get a
    // per-leg factor from Open-Meteo along the routed polyline (v0 parity);
    // user-entered wf always wins.
    if ((body as { weather?: boolean } | null)?.weather) {
      const { resolveLegs } = await import("@/lib/engine/voyage-v2/route");
      const { deriveWeatherFactors } = await import("@/lib/engine/voyage-v2/weather");
      const resolved = resolveLegs(input);
      const wx = await deriveWeatherFactors(resolved.route.legs);
      const sampled: Record<number, number> = {};
      for (const [rowIdx, w] of wx) {
        if (input.rows[rowIdx] && input.rows[rowIdx].wf === 0) {
          input.rows[rowIdx].wf = w.wf;
          sampled[rowIdx] = w.wf;
        }
      }
      input.flags = {
        ...(input.flags ?? {}),
        weather: {
          value: `per-leg wf from Open-Meteo marine (worst of 3 samples/leg): ${JSON.stringify(sampled)}`,
          source: "sourced",
        },
      };
    }
    const insurance = await fetchInsurancePrelude(input.v.dwt);
    // X46.4 (opt-in): live hub prices from the bulugo table, the SAME read
    // path the matching env and run_estimate ride. User-entered b.pFo/pMgo
    // always win without the flag — the desk's own numbers are never
    // overridden by the feed.
    if ((body as { live_bunker?: boolean } | null)?.live_bunker) {
      const { bunkerQuote } = await import("@/lib/engine/bunker");
      const bunkDb = (await import("@/lib/supabase-admin")).supabaseAdmin();
      const loadCode = input.rows.find((r) => r.purpose === "load")?.unlocode ?? null;
      const dischCode = input.rows.find((r) => r.purpose === "disch")?.unlocode ?? null;
      const fo = await bunkerQuote(bunkDb, { load: loadCode, disch: dischCode, grade: "vlsfo" });
      const mgo = await bunkerQuote(bunkDb, { load: loadCode, disch: dischCode, grade: "mgo" });
      input.b = { pFo: fo.usd, pMgo: mgo.usd };
      input.flags = {
        ...(input.flags ?? {}),
        bunker_price: { value: `${fo.basis}; ${mgo.basis}`, source: "sourced" },
      };
    }
    // F6 FX: non-USD inputs convert with a dated, sourced rate (never assumed)
    const ccy = input.fx_ccy ?? "USD";
    const fx = ccy !== "USD" ? await fetchFxRate(ccy, "USD") : undefined;
    const result = estimate(input, { insurance, fx });
    // F6 calibration loop: every run logs full inputs/outputs/version — the
    // realized-vs-estimate bias is computed from these rows.
    const tenantId = (body as { tenant_id?: string } | null)?.tenant_id;
    const db = (await import("@/lib/supabase-admin")).supabaseAdmin();
    if (tenantId) {
      try {
        // Desk attribution (0032): optional, tenant-validated; null = unattributed, never guessed.
        const deskId = await resolveStampDeskId(db, tenantId, (body as { desk_id?: string } | null)?.desk_id);
        await db.from("estimates").insert({
          tenant_id: tenantId,
          desk_id: deskId,
          engine_version: `${result.engine_version}+${result.graph_version ?? "nograph"}`,
          inputs: parsed.data,
          outputs: result,
        });
      } catch {
        /* persistence is logged, never load-bearing for the estimate itself */
      }
    }
    // F6 rolling bias: applied automatically AND disclosed — the lane's own
    // history scales the headlines, originals intact alongside.
    try {
      const rows = result.input.rows;
      const loadCode = rows.find((r) => r.purpose === "load")?.unlocode;
      const dischCode = rows.find((r) => r.purpose === "disch")?.unlocode;
      if (loadCode && dischCode) {
        const { resolveRegion } = await import("@/lib/market-cells");
        const lr = resolveRegion(loadCode);
        const dr = resolveRegion(dischCode);
        if (lr && dr) {
          const lane = `${lr}→${dr}`;
          const { data: bias } = await db
            .from("calibration_bias")
            .select("bias_pct, n, computed_at")
            .eq("trade_type", lane)
            .eq("window_days", 90)
            .maybeSingle();
          if (bias) {
            const k = 1 + (bias.bias_pct as number) / 100;
            const best = result.modes[result.modes.best];
            (result as Record<string, unknown>).calibration = {
              lane,
              bias_pct: bias.bias_pct,
              n: bias.n,
              applied: true,
              computed_at: bias.computed_at,
              note: `realized fixtures on ${lane} run ${(bias.bias_pct as number) > 0 ? "+" : ""}${bias.bias_pct}% vs engine breakeven (n=${bias.n}) — the calibrated headlines are scaled accordingly, originals alongside`,
              calibrated: {
                tce: Math.round(best.tce * k),
                result: Math.round(best.result * k),
                beFreight: best.beFreight != null ? Math.round(best.beFreight * k * 100) / 100 : null,
              },
            };
          }
        }
      }
    } catch {
      /* bias is additive — absence never blocks an estimate */
    }
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof VoyageRouteError || e instanceof RoutingError || e instanceof FxError) {
      // spec §5.5: a leg we cannot price is a loud, typed failure — never a guess
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
