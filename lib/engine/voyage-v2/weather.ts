import { samplePoints } from "@/lib/engine/routing";
import type { ResolvedLeg } from "./route";

/**
 * Per-leg weather factors from Open-Meteo marine (SOW F6 S1: polyline is for
 * weather sampling). Free public API, sampled along the routed path — the
 * deterministic penalty maps worst-of-samples sea state to a margin:
 *   < 1.5 m → 0%  · < 2.5 m → +5%  · < 4.0 m → +12%  · ≥ 4.0 m → +20%
 * v0's single factor became per-leg here; the mapping is v0's, documented.
 */

export interface LegWeather {
  wf: number;
  worst_wave_m: number;
  samples_m: number[];
  source: string;
}

export function waveToWf(worst: number): number {
  if (worst < 1.5) return 0;
  if (worst < 2.5) return 5;
  if (worst < 4.0) return 12;
  return 20;
}

async function worstWaveAt(lat: number, lon: number): Promise<number> {
  const url = `https://marine-api.open-meteo.com/v1/marine?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&daily=wave_height_max&forecast_days=7&timezone=UTC`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`open-meteo ${res.status}`);
  const j = (await res.json()) as { daily?: { wave_height_max?: (number | null)[] } };
  const heights = (j.daily?.wave_height_max ?? []).filter((h): h is number => h != null);
  return heights.length ? Math.max(...heights) : 0;
}

/** Derive wf for one leg from its polyline (3 samples, worst-of). */
export async function deriveLegWeather(polyline: [number, number][]): Promise<LegWeather> {
  const pts = samplePoints(polyline, 3);
  const samples = await Promise.all(pts.map(([lat, lon]) => worstWaveAt(lat, lon).catch(() => 0)));
  const worst = Math.max(...samples, 0);
  return {
    wf: waveToWf(worst),
    worst_wave_m: Math.round(worst * 100) / 100,
    samples_m: samples.map((s) => Math.round(s * 100) / 100),
    source: "open-meteo marine, 7d forecast, worst of 3 route samples",
  };
}

/** Derive wf for every routed leg; user-entered legs keep their entered wf. */
export async function deriveWeatherFactors(legs: ResolvedLeg[]): Promise<Map<number, LegWeather>> {
  const out = new Map<number, LegWeather>();
  await Promise.all(
    legs.map(async (leg, i) => {
      if (leg.polyline && leg.polyline.length >= 2) {
        out.set(i + 1, await deriveLegWeather(leg.polyline)); // rows are 1-indexed (row 0 is the origin)
      }
    }),
  );
  return out;
}
