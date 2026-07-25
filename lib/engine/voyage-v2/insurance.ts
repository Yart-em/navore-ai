/**
 * War-risk pricing (SOW F8): the security stack priced against ACTUAL
 * sea-miles in JWC areas — AP % of hull value per 7-day transit, crew war
 * bonus by days-in-zone. Never a flat guess on risky lanes: on a Red Sea
 * transit the premium rivals the bunker bill, so it gets its own itemized
 * lines like every other cost block.
 */

export interface ApRow {
  zone: string;
  ap_pct: number; // additional premium, % of hull value per 7-day transit
  quote_date?: string;
  source_ref?: string;
}

export interface WarRiskLine {
  zone: string;
  zone_nm: number;
  days_in_zone: number;
  ap_pct: number;
  premium_usd: number;
  crew_war_usd: number;
}

export interface WarRiskResult {
  lines: WarRiskLine[];
  warAp_usd: number;
  crew_war_usd: number;
  total_usd: number;
  note: string;
}

/** Zones in the routing artifact that map to JWC-listed areas. */
export const JWC_ZONES = new Set(["red_sea", "gulf_of_aden", "indian_ocean_hra", "persian_gulf", "gulf_of_guinea", "black_sea"]);

/**
 * Price the stack from zone sea-miles.
 *   days_in_zone = zone_nm / (speed × 24)
 *   premium      = hull × ap_pct/100 × days/7
 *   crew war     = days_in_zone × crew_war_per_day (ITF-style doubled basic
 *                  wage — the line desks forget)
 */
export function priceWarRisk(
  zoneMiles: Record<string, number>,
  hullUsd: number,
  apTable: ApRow[],
  opts: { speedKn?: number; crewWarPerDay?: number } = {},
): WarRiskResult {
  const speed = opts.speedKn ?? 12.5;
  const crewPerDay = opts.crewWarPerDay ?? 150;
  const lines: WarRiskLine[] = [];
  for (const [zone, nm] of Object.entries(zoneMiles)) {
    if (!JWC_ZONES.has(zone) || nm <= 0) continue;
    const ap = apTable.find((r) => r.zone === zone);
    if (!ap) continue; // no quote for the zone — no invented premium
    const days = nm / (speed * 24);
    const premium = (hullUsd * (ap.ap_pct / 100) * days) / 7;
    const crew = days * crewPerDay;
    lines.push({
      zone,
      zone_nm: Math.round(nm * 10) / 10,
      days_in_zone: Math.round(days * 100) / 100,
      ap_pct: ap.ap_pct,
      premium_usd: Math.round(premium),
      crew_war_usd: Math.round(crew),
    });
  }
  lines.sort((a, b) => b.premium_usd - a.premium_usd);
  const warAp = lines.reduce((a, l) => a + l.premium_usd, 0);
  const crew = lines.reduce((a, l) => a + l.crew_war_usd, 0);
  return {
    lines,
    warAp_usd: warAp,
    crew_war_usd: crew,
    total_usd: warAp + crew,
    note: lines.length
      ? `AP % of hull per 7-day transit on actual JWC sea-miles (${lines.map((l) => l.zone).join(", ")})`
      : "no JWC-listed sea-miles on the route",
  };
}
