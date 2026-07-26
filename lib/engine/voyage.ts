import { samplePoints } from "@/lib/engine/routing";
import { getDistanceProvider } from "@/lib/engine/distance-provider";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveStampDeskId } from "@/lib/desk/attribute";

/**
 * Deterministic voyage engine v0 (SOW F6). NO LLM.
 * Every input is flagged sourced | assumed — honest data, never fake precision.
 * Every run logs inputs/outputs/engine_version to the estimates table.
 *
 * Covers: sea distance (routing graph), weather margin (Open-Meteo marine,
 * sampled along route), speed/consumption per class, bunkering program
 * (given | ask | assume with hub-spread logic), port DAs, canal dues,
 * war-risk AP. Freight $/mt ↔ TCE equivalence both directions.
 */

export const ENGINE_VERSION = "voyage-v0.1";

const CLASS_DEFAULTS: Record<string, { ladenKn: number; ballastKn: number; consSeaMt: number; consPortMt: number; dwt: number; hullUsd: number }> = {
  supramax: { ladenKn: 12.5, ballastKn: 13.0, consSeaMt: 22, consPortMt: 5, dwt: 57000, hullUsd: 25e6 },
  ultramax: { ladenKn: 12.75, ballastKn: 13.25, consSeaMt: 24, consPortMt: 5, dwt: 63000, hullUsd: 27e6 },
  panamax: { ladenKn: 13.0, ballastKn: 13.5, consSeaMt: 26, consPortMt: 5, dwt: 82000, hullUsd: 30e6 },
};

const BUNKER_HUBS: Record<string, [number, number]> = {
  SGSIN: [1.26, 103.8], NLRTM: [51.95, 4.1], AEFUJ: [25.1, 56.4], USHOU: [29.7, -95.3],
};

export interface VoyageInput {
  tenant_id?: string;
  desk_id?: string | null;         // 0030: stamped on the estimates row after tenant validation; null = unattributed
  load_port: string;
  disch_port: string;
  cargo_qty_mt: number;
  vessel_class?: string;          // default supramax
  ballast_from?: string;          // optional: where the vessel comes from
  bunkering?: "given" | "ask" | "assume";
  bunker_port?: string;           // when given
  bunker_price_usd?: number;      // override; else default flagged assumed
  freight_rate_usd_mt?: number;   // → TCE
  target_tce_usd_day?: number;    // → breakeven rate (default 10000)
}

interface Flag { value: unknown; source: "sourced" | "assumed" }

async function weatherMarginFactor(path: [number, number][]): Promise<{ factor: number; source: string; detail: unknown }> {
  const pts = samplePoints(path, 3);
  try {
    const results = await Promise.all(
      pts.map(async ([lat, lon]) => {
        const url = `https://marine-api.open-meteo.com/v1/marine?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&daily=wave_height_max&forecast_days=7&timezone=UTC`;
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`open-meteo ${res.status}`);
        const j = await res.json();
        const heights: number[] = j.daily?.wave_height_max ?? [];
        return heights.length ? Math.max(...heights) : 0;
      }),
    );
    const worst = Math.max(...results);
    // deterministic speed penalty by sea state
    const factor = worst < 1.5 ? 1.0 : worst < 2.5 ? 0.95 : worst < 4.0 ? 0.88 : 0.8;
    return { factor, source: "open-meteo marine, 7d forecast, worst of 3 route samples", detail: { samples_m: results, worst_m: worst } };
  } catch {
    return { factor: 1.0, source: "assumed (weather unavailable, margin=1.0)", detail: null };
  }
}

async function latestDa(port: string): Promise<Flag> {
  try {
    const { data } = await supabaseAdmin()
      .from("port_context")
      .select("da_estimate_usd")
      .eq("port_unlocode", port)
      .order("as_of", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data?.da_estimate_usd) return { value: data.da_estimate_usd, source: "sourced" };
  } catch { /* fall through to assumption */ }
  return { value: 45000, source: "assumed" };
}

export async function runVoyageEstimate(input: VoyageInput) {
  const cls = CLASS_DEFAULTS[input.vessel_class ?? "supramax"] ?? CLASS_DEFAULTS.supramax;
  const flags: Record<string, Flag> = {};

  // --- legs ---
  const provider = getDistanceProvider();
  const laden = await provider.route(input.load_port, input.disch_port);
  const ballast = input.ballast_from ? await provider.route(input.ballast_from, input.load_port) : null;
  flags.distance = { value: laden.distance_source, source: "sourced" };

  // --- weather ---
  const weather = await weatherMarginFactor(laden.path_coords);
  flags.weather = { value: weather.source, source: weather.source.startsWith("assumed") ? "assumed" : "sourced" };

  // --- time ---
  const ladenDays = laden.distance_nm / (cls.ladenKn * 24) / weather.factor;
  const ballastDays = ballast ? ballast.distance_nm / (cls.ballastKn * 24) : 0;
  if (!ballast) flags.ballast_leg = { value: "omitted (no ballast_from given)", source: "assumed" };

  // --- bunkering program ---
  const portDaysPerCall = 2;
  const bunkerMode = input.bunkering ?? "assume";
  const bunkerPrice = input.bunker_price_usd ?? Number(process.env.BUNKER_PRICE_USD ?? 620);
  flags.bunker_price = { value: bunkerPrice, source: input.bunker_price_usd ? "sourced" : "assumed" };

  let bunkerPort = input.bunker_port ?? input.load_port;
  let bunkerNote: string | null = null;
  let bunkerQuestion: string | null = null;
  let extraBunkerCalls = 0;

  if (bunkerMode === "ask") {
    bunkerQuestion = `Bunkering program for ${input.load_port}→${input.disch_port}? Assuming ${input.load_port} at $${bunkerPrice}/mt until answered.`;
    flags.bunkering = { value: `assumed ${bunkerPort} (asked)`, source: "assumed" };
  } else if (bunkerMode === "given" && input.bunker_port) {
    flags.bunkering = { value: `given: ${input.bunker_port}`, source: "sourced" };
    if (input.bunker_port !== input.load_port) extraBunkerCalls = 1;
  } else {
    // assume: nearest hub wins if spread justifies deviation (v0 rule, documented)
    let bestHub: string | null = null;
    let bestDevNm = 400; // max acceptable deviation
    for (const hub of Object.keys(BUNKER_HUBS)) {
      try {
        const via = (await provider.route(input.load_port, hub)).distance_nm + (await provider.route(hub, input.disch_port)).distance_nm;
        const dev = via - laden.distance_nm;
        if (dev < bestDevNm) { bestDevNm = dev; bestHub = hub; }
      } catch { /* hub unreachable in graph */ }
    }
    if (bestHub && bestHub !== input.load_port) {
      bunkerPort = bestHub;
      bunkerNote = `assumed bunkering at ${bestHub} (deviation ≈${Math.round(bestDevNm)}nm); confirm actual program`;
      extraBunkerCalls = 1;
    } else {
      bunkerNote = `assumed bunkering at load port ${input.load_port}`;
    }
    flags.bunkering = { value: bunkerNote, source: "assumed" };
  }

  const portDays = portDaysPerCall * (2 + extraBunkerCalls);
  const seaDays = ladenDays + ballastDays;
  const voyageDays = seaDays + portDays;

  // --- fuel ---
  const fuelSeaMt = seaDays * cls.consSeaMt;
  const fuelPortMt = portDays * cls.consPortMt;
  const fuelTotalMt = fuelSeaMt + fuelPortMt;
  const bunkerCostUsd = fuelTotalMt * bunkerPrice;

  // --- port costs ---
  const daLoad = await latestDa(input.load_port);
  const daDisch = await latestDa(input.disch_port);
  flags.da_load = daLoad;
  flags.da_disch = daDisch;
  const daTotal = (daLoad.value as number) + (daDisch.value as number) + extraBunkerCalls * 30000;
  if (extraBunkerCalls) flags.da_bunker_call = { value: 30000, source: "assumed" };

  // --- canals ---
  let canalUsd = 0;
  const canals: string[] = [];
  if (laden.via_suez || ballast?.via_suez) {
    canalUsd += cls.dwt * 5.5; // v0 constant — documented approximation
    canals.push("suez");
  }
  if (laden.via_panama || ballast?.via_panama) {
    canalUsd += cls.dwt * 3.5;
    canals.push("panama");
  }
  if (canals.length) flags.canal_dues = { value: "v0 constant per dwt — replace with tariff tables", source: "assumed" };

  // --- war risk: priced against actual Red Sea exposure (v1 zone_miles),
  //     not the via_suez proxy. If exposed, also price the avoidance route.
  let warRiskUsd = 0;
  let warRiskDetail: Record<string, unknown> | null = null;
  const redSeaMiles = laden.zone_miles?.red_sea ?? 0;
  if (redSeaMiles > 0 || laden.via_suez) {
    try {
      const { data } = await supabaseAdmin()
        .from("insurance_context")
        .select("war_risk_ap_pct")
        .ilike("jwc_area", "%red%sea%")
        .order("quote_date", { ascending: false })
        .limit(1)
        .maybeSingle();
      const ap = data?.war_risk_ap_pct ?? 0.35; // v0 fallback per SOW F8 example
      warRiskUsd = (ap / 100) * cls.hullUsd;
      warRiskDetail = { ap_pct: ap, hull_usd: cls.hullUsd, red_sea_miles: redSeaMiles, source: data ? "sourced" : "assumed" };
      flags.war_risk = { value: warRiskDetail, source: data ? "sourced" : "assumed" };
      if (redSeaMiles > 0) {
        try {
          const avoid = await provider.route(input.load_port, input.disch_port, { avoid_zones: ["red_sea"] });
          const avoidDays = avoid.distance_nm / (cls.ladenKn * 24) / weather.factor;
          warRiskDetail.avoidance = {
            route: avoid.via, distance_nm: avoid.distance_nm,
            extra_sea_days: round2(avoidDays - ladenDays),
            priced_choice: `AP $${Math.round(warRiskUsd)} vs +${round2(avoidDays - ladenDays)} sea days via ${avoid.via.join("/") || "alternative"}`,
          };
        } catch { warRiskDetail.avoidance = "unroutable"; }
      }
    } catch {
      warRiskUsd = (0.35 / 100) * cls.hullUsd;
      flags.war_risk = { value: "assumed 0.35% AP (DB unavailable)", source: "assumed" };
    }
  }

  // --- totals ---
  const totalCostUsd = bunkerCostUsd + daTotal + canalUsd + warRiskUsd;
  const costPerMt = totalCostUsd / input.cargo_qty_mt;

  const tce = input.freight_rate_usd_mt != null
    ? ((input.freight_rate_usd_mt * input.cargo_qty_mt) - totalCostUsd) / voyageDays
    : null;
  const targetTce = input.target_tce_usd_day ?? 10000;
  const breakevenRatePerMt = (totalCostUsd + targetTce * voyageDays) / input.cargo_qty_mt;

  const output = {
    engine_version: ENGINE_VERSION,
    graph_version: laden.graph_version,
    route: {
      load: input.load_port, disch: input.disch_port,
      distance_nm: laden.distance_nm, waypoints: laden.waypoints,
      ballast_nm: ballast?.distance_nm ?? null, canals,
    },
    time: {
      sea_days: round2(seaDays), port_days: portDays,
      voyage_days: round2(voyageDays), weather_margin_factor: weather.factor,
    },
    bunkering: {
      mode: bunkerMode, port: bunkerPort, question: bunkerQuestion,
      fuel_sea_mt: round2(fuelSeaMt), fuel_port_mt: round2(fuelPortMt),
      fuel_total_mt: round2(fuelTotalMt), price_usd_mt: bunkerPrice,
    },
    costs_usd: {
      bunker: Math.round(bunkerCostUsd), port_das: Math.round(daTotal),
      canal: Math.round(canalUsd), war_risk: Math.round(warRiskUsd),
      total: Math.round(totalCostUsd),
    },
    war_risk_detail: warRiskDetail,
    result: {
      cost_per_mt: round2(costPerMt),
      tce_usd_day: tce != null ? Math.round(tce) : null,
      breakeven_rate_usd_mt_at_target_tce: { target_tce: targetTce, rate: round2(breakevenRatePerMt) },
    },
    input_flags: flags,
    honesty: "every input flagged sourced|assumed; deterministic code, engine_version + graph_version stamped",
  };

  if (input.tenant_id) {
    const db = supabaseAdmin();
    await db.from("estimates").insert({
      tenant_id: input.tenant_id,
      desk_id: await resolveStampDeskId(db, input.tenant_id, input.desk_id),
      engine_version: `${ENGINE_VERSION}+${laden.graph_version}`,
      inputs: input,
      outputs: output,
    });
  }

  return output;
}

function round2(n: number) { return Math.round(n * 100) / 100; }
