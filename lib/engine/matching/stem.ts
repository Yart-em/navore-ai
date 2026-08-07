/**
 * X42.33(a/m) — the stem/tolerance derivation and the SF ladder, shared by
 * register_order (MCP), the fresh-orders writer, and the tonnage lane.
 *
 * (a)(i): a ranged stem ("55–60,000 mt") converts ONCE at write time:
 *   stem_qty = (min + max) / 2, tolerance = (max − min) / (min + max) —
 *   the conversion is always NAMED on the row/response ("55–60,000 →
 *   57,500 ±4.35%"), never a silent reshape.
 *
 * (m)(i): the stowage-factor ladder — a stated SF wins verbatim; else the
 *   commodity_sf doctrine table (desk-editable) with the assumption named;
 *   else the regime stays unconfirmed (today's honest behavior).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** (a)(i) the range → stem+tolerance conversion. tolerance = (max−min)/(min+max),
 *  so min = stem×(1−tol) and max = stem×(1+tol) hold exactly. */
export function deriveStemTolerance(qtyMin: number, qtyMax: number): { stem: number; tolerance: number; note: string } | null {
  if (!(qtyMin > 0) || !(qtyMax > 0) || qtyMax <= qtyMin) return null;
  const stem = Math.round((qtyMin + qtyMax) / 2);
  const tolerance = (qtyMax - qtyMin) / (qtyMin + qtyMax);
  const note = `${Math.round(qtyMin).toLocaleString()}–${Math.round(qtyMax).toLocaleString()} → ${stem.toLocaleString()} ±${(tolerance * 100).toFixed(2)}% (range converted to stem + tolerance, X42.33a)`;
  return { stem, tolerance, note };
}

/**
 * (a)(i) the option direction from free terms text: "MOLOO" / "+5% in OO" →
 * owners; "MOLCHOPT" / "CHOPT" → charterers; anything else → null
 * (UNCONFIRMED, stated — the band spans the window either way).
 */
export function parseOptionDirection(text: string | null | undefined): "owners" | "charterers" | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (/molchopt|\bchopt\b|charterers?\s*option|in\s+c\.?o\.?\b/.test(t)) return "charterers";
  if (/moloo|\boo\b|owners?\s*option|in\s+o\.?o\.?\b/.test(t)) return "owners";
  return null;
}

/** cft/mt → m³/mt (values > 3 read as cft at the band's own convention). */
export const CFT_PER_M3 = 35.3147;
export function sfToM3mt(sfCft: number): number {
  return sfCft / CFT_PER_M3;
}

export interface SfLadderResult {
  /** m³/mt, ready for deadweightBand's stowage_factor. */
  sfM3mt: number | null;
  source: "stated" | "commodity_average" | "none";
  note: string | null;
}

/**
 * (m)(i) the ladder: stated SF (already on the order) wins verbatim; else the
 * commodity_sf doctrine table matched against the cargo text (whole-word,
 * longest commodity name first so "soybean meal" beats "soybeans"); else
 * unconfirmed. The note always names the source.
 */
export async function resolveStowageFactor(
  db: SupabaseClient,
  order: { stowage_factor?: number | null; cargo_text?: string | null },
): Promise<SfLadderResult> {
  if (order.stowage_factor != null && Number.isFinite(order.stowage_factor) && order.stowage_factor > 0) {
    const sf = order.stowage_factor;
    const m3 = sf <= 3 ? sf : sfToM3mt(sf);
    return { sfM3mt: m3, source: "stated", note: `SF ${sf}${sf > 3 ? " cft" : " m³/mt"} stated on the order — used verbatim (X42.33m-i)` };
  }
  const text = (order.cargo_text ?? "").toLowerCase();
  if (!text.trim()) return { sfM3mt: null, source: "none", note: null };
  const { data, error } = await db.from("commodity_sf").select("commodity, sf_cft");
  if (error) throw new Error(`commodity_sf read: ${error.message}`);
  const rows = (data ?? []) as { commodity: string; sf_cft: number }[];
  rows.sort((a, b) => b.commodity.length - a.commodity.length);
  for (const r of rows) {
    const re = new RegExp(`\\b${r.commodity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    if (re.test(text)) {
      return {
        sfM3mt: sfToM3mt(Number(r.sf_cft)),
        source: "commodity_average",
        note: `SF assumed ${Number(r.sf_cft)} cft — commodity average for ${r.commodity}, wog (doctrine table, desk-editable; X42.33m-i)`,
      };
    }
  }
  return { sfM3mt: null, source: "none", note: null };
}
