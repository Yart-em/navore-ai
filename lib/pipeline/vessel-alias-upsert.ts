/**
 * X42.11(a) — alias upsert is PART of the extraction contract. Every vessel
 * fact extraction (open_tonnage, quote, fixture report, sale listing — the
 * classes whose subject IS a vessel; cargo facts carry no vessel subject in
 * the current contract) MUST upsert a vessel_aliases row, so the X35
 * name→IMO lane always has work: an inbox-derived vessel enters matching
 * nameless only while its alias waits for resolution — never because no
 * alias exists (copilot measured 20/82 "unknown" candidates with SEVEN
 * alias rows of input, 2026-08-06).
 *
 * Mechanics:
 *  - the alias key is resolve.ts's normalizeName — byte-identical to the
 *    facet's `name:` subject_key, so name-keyed facets and aliases meet.
 *  - vessel_aliases is GLOBAL (the shared registry plane, no tenant
 *    column), and unique(alias, imo) treats NULL imo as distinct — so the
 *    dedup is read-then-write on (alias, imo IS NULL), never an upsert
 *    against the constraint.
 *  - stated_dwt is written at extraction (0087) and never overwritten once
 *    set; a fact that states the dwt later backfills a NULL hint.
 *  - junk guards: no subject, <3 normalized chars, or no letter at all —
 *    extraction noise never becomes the X35 lane's queue.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeName } from "@/lib/pipeline/normalize-name";

/** Fact classes whose subject is a vessel (cargo facts carry no vessel subject). */
export const VESSEL_FACT_TYPES = new Set(["open_tonnage", "quote", "fixture_report", "sale_listing"]);

/**
 * X42.32(a) — a vessel name is not a phrase. The v0.4 era upserted shredded
 * cargo subjects as vessel names; one ghost alias literally named
 * "harmless bulk cargo" outlived the evidence wipe and ATE a real order via
 * the X42.7 offer-skip (1,520 junk aliases were purged as ops — this guard
 * stops them at the door). Reject:
 *  - any alias containing a cargo-document token (a name with "cargo" or
 *    "tonnage" in it is a shredded fact, not a hull);
 *  - a bare commodity word as the WHOLE alias ("wheat" is never a vessel —
 *    a multi-word name containing one still can be: "STEEL QUEEN" stays);
 *  - prefixes stay: m/t, mv, mt, ss normalize to tokens and are NOT junk.
 */
const JUNK_TOKENS = new Set([
  "cargo", "cargoes", "order", "orders", "quantity", "tonnage", "deadweight",
  "dwt", "stem", "stems", "laycan", "shipment", "freight", "commodity",
  "harmless", "tonnes", "loading", "discharge", "discharging",
]);
const BARE_COMMODITIES = new Set([
  "wheat", "barley", "corn", "maize", "clinker", "cement", "coal", "coke",
  "fertilizer", "fertilizers", "urea", "sugar", "rice", "scrap", "bauxite",
  "alumina", "grain", "grains", "soya", "soybean", "soybeans", "rapeseed",
  "salt", "gypsum", "limestone", "aggregates", "sand", "steel", "logs",
  "timber", "pellets", "ore", "iron ore",
]);

/** The alias key for a fact's vessel subject, or null when it's extraction noise. */
export function aliasForVesselSubject(subject: unknown): string | null {
  if (typeof subject !== "string" || !subject.trim()) return null;
  const alias = normalizeName(subject);
  if (alias.length < 3 || !/[a-z]/.test(alias)) return null;
  // X42.32(a): the name-shape gate — junk never enters the identity plane again
  if (BARE_COMMODITIES.has(alias)) return null;
  if (alias.split(" ").some((t) => JUNK_TOKENS.has(t))) return null;
  return alias;
}

/**
 * Upsert one alias (read-then-write; see the module header for why the
 * unique constraint cannot do it). Returns "created" | "dwt_backfilled" |
 * "exists". Errors THROW — a failed alias write is named by the caller
 * (evidence already landed; the alias is the X35 lane's only feed).
 */
export async function upsertVesselAlias(
  db: SupabaseClient,
  alias: string,
  statedDwt: number | null,
): Promise<"created" | "dwt_backfilled" | "exists"> {
  // X42.28(c): the column is INTEGER — an extracted decimal ("17154.6")
  // crashed every insert ('invalid input syntax for type integer'), and the
  // crash starved the X42.22 disambiguation. Round at the door.
  if (statedDwt != null && Number.isFinite(statedDwt)) statedDwt = Math.round(statedDwt);
  const { data: existing, error: readErr } = await db
    .from("vessel_aliases")
    .select("id, stated_dwt")
    .eq("alias", alias)
    .is("imo", null)
    .limit(1)
    .maybeSingle();
  if (readErr) throw new Error(`alias read: ${readErr.message}`);
  if (existing) {
    if (statedDwt != null && statedDwt > 0 && (existing.stated_dwt as number | null) == null) {
      const { error: upErr } = await db
        .from("vessel_aliases")
        .update({ stated_dwt: statedDwt })
        .eq("id", existing.id as string)
        .is("stated_dwt", null); // a first stated hint stands — never overwrite
      if (upErr) throw new Error(`alias dwt backfill: ${upErr.message}`);
      return "dwt_backfilled";
    }
    return "exists";
  }
  const { error: insErr } = await db.from("vessel_aliases").insert({
    alias,
    imo: null,
    confidence: 0.5,
    source: "extraction",
    stated_dwt: statedDwt != null && statedDwt > 0 ? statedDwt : null,
  });
  if (insErr) throw new Error(`alias insert: ${insErr.message}`);
  return "created";
}
