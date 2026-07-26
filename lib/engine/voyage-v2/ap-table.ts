import { supabaseAdmin } from "@/lib/supabase-admin";
import type { ApRow } from "./insurance";

/**
 * The F8 prelude shared by every estimate surface (JSON, PDF, card): the
 * latest insurance_context quote per JWC zone, so a desk's own broker quotes
 * supersede the baseline the moment they land. Two routes running the same
 * estimate MUST price war risk identically — the earlier PDF/JSON divergence
 * (bounty finding) came from only one of them passing this table.
 */

export interface InsurancePrelude {
  hull_usd: number;
  ap_table: ApRow[];
}

/** Hull-value approximation by dwt band, flagged assumed (F8). */
export function hullFromDwt(dwt: number): number {
  if (dwt < 40000) return 18e6;
  if (dwt < 70000) return 26e6;
  return 32e6;
}

export async function fetchInsurancePrelude(dwt: number): Promise<InsurancePrelude> {
  const hull_usd = hullFromDwt(dwt);
  try {
    const { data } = await supabaseAdmin()
      .from("insurance_context")
      .select("jwc_area, war_risk_ap_pct, quote_date, source_ref")
      .order("quote_date", { ascending: false })
      .limit(50);
    const seen = new Set<string>();
    const ap_table: ApRow[] = [];
    for (const row of data ?? []) {
      const zone = row.jwc_area as string;
      if (seen.has(zone)) continue;
      seen.add(zone);
      ap_table.push({ zone, ap_pct: row.war_risk_ap_pct as number, quote_date: row.quote_date as string, source_ref: row.source_ref as string });
    }
    return { hull_usd, ap_table };
  } catch {
    // DB down → engine runs without auto war-risk (manual x.* lines still apply)
    return { hull_usd, ap_table: [] };
  }
}
