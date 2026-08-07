/**
 * X42.27(b) — the port verifier. The model normalises a port mention into a
 * CLAIM ({text, name, country, unlocode, lat, lon}); this deterministic band
 * verifies it against the FULL UNECE gazetteer in `ports` (the 100k-row
 * load): a code that EXISTS, with model coordinates within the sanity band
 * of the gazetteer's, verifies — and the gazetteer's geo wins. A mismatch
 * keeps the text and flags loudly. The honest-null doctrine survives:
 * genuinely ambiguous text stays text, never a guessed code.
 *
 * "The model fixes the vocabulary; the gazetteer fixes hallucination;
 * neither is trusted alone."
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";

export interface PortClaim {
  text: string;
  name?: string | null;
  country?: string | null;
  unlocode?: string | null;
  lat?: number | null;
  lon?: number | null;
}

export type PortVerdict =
  | { status: "verified"; code: string; name: string; lat: number | null; lon: number | null; basis: string }
  | { status: "text_only"; reason: string };

/** The coordinate sanity band (SOW: ≈60 nm). */
export const PORT_GEO_SANITY_NM = 60;

/** Postgres point text "(lon,lat)" → numbers. */
function parsePoint(geo: unknown): { lat: number; lon: number } | null {
  if (typeof geo !== "string") return null;
  const m = geo.match(/^\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)$/);
  if (!m) return null;
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

/** Country claim → ISO-2 (accepts a code verbatim, else the name map). */
function countryIso(country: string | null | undefined): string | null {
  if (!country) return null;
  const t = country.trim();
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  const lower = t.toLowerCase();
  // minimal name→ISO for the desk's world (geo-match carries the full map;
  // duplicated lookups drift — import that one when the two need to merge)
  const MAP: Record<string, string> = {
    morocco: "MA", bangladesh: "BD", ukraine: "UA", romania: "RO", russia: "RU", turkey: "TR",
    egypt: "EG", spain: "ES", france: "FR", italy: "IT", greece: "GR", netherlands: "NL",
    belgium: "BE", germany: "DE", poland: "PL", brazil: "BR", argentina: "AR", uruguay: "UY",
    singapore: "SG", china: "CN", india: "IN", japan: "JP", korea: "KR", "south korea": "KR",
    usa: "US", "united states": "US", canada: "CA", australia: "AU", uk: "GB", "united kingdom": "GB",
    norway: "NO", sweden: "SE", denmark: "DK", finland: "FI", bulgaria: "BG", georgia: "GE",
    cyprus: "CY", malta: "MT", portugal: "PT", croatia: "HR", albania: "AL", montenegro: "ME",
    djibouti: "DJ", kenya: "KE", tanzania: "TZ", mozambique: "MZ", "south africa": "ZA",
    nigeria: "NG", ghana: "GH", senegal: "SN", angola: "AO", namibia: "NA", oman: "OM",
    uae: "AE", qatar: "QA", "saudi arabia": "SA", jordan: "JO", israel: "IL", lebanon: "LB",
  };
  return MAP[lower] ?? null;
}

interface GazetteerHit { unlocode: string; name: string; lat: number | null; lon: number | null }

async function byCode(db: SupabaseClient, code: string): Promise<GazetteerHit | null> {
  // exact PK lookup — the code is stored uppercase; a fabricated code misses
  const { data, error } = await db.from("ports").select("unlocode, name, geo").eq("unlocode", code.trim().toUpperCase()).limit(2);
  if (error) throw new Error(`port verify read: ${error.message}`);
  const r = (data ?? [])[0];
  if (!r) return null;
  const g = parsePoint(r.geo);
  return { unlocode: r.unlocode as string, name: r.name as string, lat: g?.lat ?? null, lon: g?.lon ?? null };
}

function verifyAgainst(hit: GazetteerHit, claim: PortClaim): PortVerdict {
  if (claim.lat != null && claim.lon != null && hit.lat != null && hit.lon != null) {
    const nm = greatCircleNm([claim.lat, claim.lon], [hit.lat, hit.lon]);
    if (nm > PORT_GEO_SANITY_NM) {
      return {
        status: "text_only",
        reason: `model's coords for "${claim.text}" sit ${Math.round(nm)} nm off the gazetteer's ${hit.unlocode} (${hit.name}) — beyond the ${PORT_GEO_SANITY_NM} nm sanity band; kept text, never a wrong port`,
      };
    }
  }
  return {
    status: "verified",
    code: hit.unlocode,
    name: hit.name,
    lat: hit.lat,
    lon: hit.lon,
    basis: hit.lat != null ? "code exists; gazetteer geo (model coords within the sanity band when given)" : "code exists; gazetteer row carries no geo",
  };
}

export async function verifyPortClaim(db: SupabaseClient, claim: PortClaim): Promise<PortVerdict> {
  // 1. a claimed UN/LOCODE must EXIST — a fabricated code is rejected loudly
  if (claim.unlocode) {
    const hit = await byCode(db, claim.unlocode);
    if (!hit) return { status: "text_only", reason: `unlocode "${claim.unlocode}" is not in the UNECE gazetteer — the model's code is rejected, the text "${claim.text}" kept` };
    return verifyAgainst(hit, claim);
  }
  // 2. name (+country) — exact gazetteer name match
  const name = (claim.name ?? claim.text).trim();
  if (!name) return { status: "text_only", reason: "empty port text" };
  const iso = countryIso(claim.country);
  let q = db.from("ports").select("unlocode, name, geo").ilike("name", name).limit(6);
  if (iso) q = q.eq("country", iso);
  const { data, error } = await q;
  if (error) throw new Error(`port verify read: ${error.message}`);
  const hits = (data ?? []).map((r) => {
    const g = parsePoint(r.geo);
    return { unlocode: r.unlocode as string, name: r.name as string, lat: g?.lat ?? null, lon: g?.lon ?? null };
  });
  if (hits.length === 0) {
    return { status: "text_only", reason: `"${name}"${iso ? ` (${iso})` : ""} is not in the gazetteer — kept as text (honest-null doctrine)` };
  }
  if (hits.length === 1) return verifyAgainst(hits[0], claim);
  // multiple: the model's coords disambiguate when they are close to exactly one
  if (claim.lat != null && claim.lon != null) {
    const near = hits.filter((h) => h.lat != null && h.lon != null && greatCircleNm([claim.lat!, claim.lon!], [h.lat!, h.lon!]) <= PORT_GEO_SANITY_NM);
    if (near.length === 1) return verifyAgainst(near[0], { ...claim });
  }
  return { status: "text_only", reason: `"${name}" matches ${hits.length} gazetteer rows${iso ? ` in ${iso}` : ""} — ambiguous, kept as text, never a guess` };
}
