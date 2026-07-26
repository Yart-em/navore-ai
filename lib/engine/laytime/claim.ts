import { computeLaytime } from "./engine";
import type { CPTerms, LaytimeResult, SoFEvent } from "./types";
import type { SoFEventWithRegion } from "@/lib/pipeline/sof";

/** bbox of a source image region, [x0, y0, x1, y1] normalized 0..1 (zod-checked at parse time). */
export type Region = number[];

/**
 * The SoF event shape the claim consumes (event + its image region). Alias of
 * the parser's widened vocabulary (X6.1): typed events the engine cannot
 * compute are shown in the claim and called out in the audit — never silently
 * absent, never silently deducted.
 */
export type SoFEventRegion = SoFEventWithRegion;

/** The types laytime-v1 computes on (the rest ride along, loudly). docs_onboard
 *  is deliberately NOT here: the engine never reads it, so it belongs with the
 *  types that get the "shown, not deducted" audit callout. */
const ENGINE_COMPUTABLE_TYPES = new Set<string>([
  "nor_tendered", "berthed", "commenced", "completed",
  "interruption_start", "interruption_end",
]);

/**
 * Demurrage claim assembly (SOW F11 endgame): SoF → laytime → a claim where
 * EVERY line links back to evidence — the SoF event's image region and, for
 * weather deductions, the marine weather record for those days. A claim a
 * desk can send without an afternoon of screenshots.
 */

export interface WeatherRecord {
  date: string;
  wave_height_max_m: number | null;
  source: string;
}

export interface ClaimLine {
  text: string;
  /** Image region(s) of the SoF events backing this line, when they exist. */
  source_regions?: (Region | null)[];
}

export interface DemurrageClaim {
  engine: string;
  vessel: string | null;
  port: string | null;
  cargo_qty_mt: number;
  terms_summary: string;
  laytime: LaytimeResult;
  lines: ClaimLine[];
  weather_records: { interruption: string; records: WeatherRecord[] }[];
  demurrage_usd: number | null;
  despatch_usd: number | null;
}

const EVENT_REGION_KEYS = ["nor_tendered", "berthed", "commenced", "interruption_start", "interruption_end", "completed"] as const;

/** Map the laytime audit lines back to the SoF events that ground them. */
function linkLines(audit: string[], events: SoFEventRegion[]): ClaimLine[] {
  const byType = new Map<string, SoFEventRegion[]>();
  for (const e of events) {
    const list = byType.get(e.type) ?? [];
    list.push(e);
    byType.set(e.type, list);
  }
  return audit.map((text) => {
    const regions: (Region | null)[] = [];
    for (const key of EVENT_REGION_KEYS) {
      if (text.includes(key.replace(/_/g, " ")) || text.includes(key)) {
        for (const e of byType.get(key) ?? []) regions.push(e.region);
      }
    }
    // NOR/commencement/completion anchors by timestamp match inside the line
    for (const e of events) {
      if (e.at && text.includes(e.at.slice(0, 10))) regions.push(e.region);
    }
    return regions.length ? { text, source_regions: regions } : { text };
  });
}

export function assembleClaim(
  terms: CPTerms,
  cargoQtyMt: number,
  events: SoFEventRegion[],
  meta: { vessel?: string | null; port?: string | null } = {},
  weather: { interruption: string; records: WeatherRecord[] }[] = [],
): DemurrageClaim {
  const laytime = computeLaytime({
    terms,
    cargo_qty_mt: cargoQtyMt,
    events: events as SoFEvent[],
  });
  // X6.1: typed events laytime-v1 cannot compute are shown in the claim AND
  // called out in the audit — visible, never silently deducted (their
  // consumption, e.g. rain under WWD, lands with the X7.2 work-evidence grammar).
  for (const e of events) {
    if (!ENGINE_COMPUTABLE_TYPES.has(e.type)) {
      laytime.audit.push(
        `${e.type} at ${e.at} — shown, not deducted (laytime-v1 cannot compute it; X6.1 typed vocabulary, consumption lands in X7.2)`,
      );
    }
  }
  const basisLabel: Record<string, string> = {
    shinc: "SHINC", shex: "SHEX", shexfs: "SHEX (Fri/Sat)", satpm: "SATPM SHEX", fhinc: "FHINC",
  };
  return {
    engine: "laytime-v1",
    vessel: meta.vessel ?? null,
    port: meta.port ?? null,
    cargo_qty_mt: cargoQtyMt,
    terms_summary: `${terms.form} · ${basisLabel[terms.basis] ?? terms.basis} · ${terms.rate_mt_day} mt/day · turn ${terms.turn_time_hours}h${terms.wwd ? " · WWD" : ""}${terms.once_on_demurrage ? " · once-on-demurrage" : ""}`,
    laytime,
    lines: linkLines(laytime.audit, events),
    weather_records: weather,
    demurrage_usd: laytime.demurrage_usd,
    despatch_usd: laytime.despatch_usd,
  };
}

/** Marine weather corroboration for a deduction window (Open-Meteo archive). */
export async function fetchWeatherRecords(
  lat: number,
  lon: number,
  fromDate: string,
  toDate: string,
): Promise<WeatherRecord[]> {
  const url =
    `https://marine-api.open-meteo.com/v1/marine?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}` +
    `&daily=wave_height_max&start_date=${fromDate}&end_date=${toDate}&timezone=UTC`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`open-meteo ${res.status}`);
    const j = (await res.json()) as { daily?: { time?: string[]; wave_height_max?: (number | null)[] } };
    const times = j.daily?.time ?? [];
    const heights = j.daily?.wave_height_max ?? [];
    return times.map((t, i) => ({ date: t, wave_height_max_m: heights[i] ?? null, source: "open-meteo marine archive" }));
  } catch {
    return []; // weather corroboration is additive — absence never blocks a claim
  }
}
