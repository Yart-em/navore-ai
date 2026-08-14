/**
 * X42.33(n) — ONE shared place resolver. The 17.5k-row UNECE gazetteer is
 * seeded (X42.27b) but the lane kept resolving against the artifact's 178
 * names — ESVLC (Valencia), NGLOS (Lagos), IDSUB (Surabaya), real codes,
 * quarantined as "unresolved" on every run. The order here is the doctrine:
 *
 *   1. artifact CODE exact (the router's baked graph — routable by construction)
 *   2. artifact NAME (the 178-port alias index, truncation rules included)
 *   3. gazetteer CODE exact (ports.unlocode over 17.5k)
 *   4. gazetteer NAME exact (ambiguity → null, named — never an
 *      order-dependent guess, the matchPortCode rule carried over)
 *
 * Whitespace is normalized at the door — "BD CGP" lost Chittagong to a SPACE
 * (X42.34 note): code checks run on the whitespace-stripped form.
 *
 * The result separates IDENTITY from ROUTABILITY: a gazetteer hit carries
 * {lat, lon} — the router's coordinate-snap (PortRef {lat, lon, code?})
 * routes it even though the baked graph never heard its code. Identity
 * failures and routing failures are different notes, both loud.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { matchPortCode, isRoutingPortCode } from "@/lib/engine/matching/candidates";
import { COUNTRY_ISO } from "@/lib/engine/matching/geo-match";

export interface PlaceResolution {
  /** the identity answer — a UN/LOCODE when the place is known */
  code: string | null;
  lat: number | null;
  lon: number | null;
  /** provenance, always named */
  via: "artifact_code" | "artifact_name" | "gazetteer_code" | "gazetteer_name" | null;
  /** routable: an artifact code (baked graph) OR gazetteer coords the
   *  router's coordinate-snap accepts */
  routable: boolean;
  note: string | null;
  /** Artem's re-ask doctrine (2026-08-11): an ambiguous answer carries the
   *  CANDIDATES — the planner re-asks the desk WITH the list, never guesses
   *  and never silently proceeds on a null. */
  candidates?: { code: string; name: string | null }[];
}

const NONE = (note: string, candidates?: { code: string; name: string | null }[]): PlaceResolution =>
  ({ code: null, lat: null, lon: null, via: null, routable: false, note, ...(candidates?.length ? { candidates } : {}) });

/** The whitespace-tolerant code candidate: "BD CGP" → "BDCGP". */
export function codeCandidate(text: string): string {
  return text.trim().toUpperCase().replace(/\s+/g, "");
}

export async function resolvePlace(
  db: SupabaseClient,
  text: string | null | undefined,
): Promise<PlaceResolution> {
  const raw = (text ?? "").trim();
  if (!raw) return NONE("empty place text");

  // 1+2. the artifact — code exact (whitespace-stripped) then the name index
  const asCode = codeCandidate(raw);
  if (isRoutingPortCode(asCode)) {
    return { code: asCode, lat: null, lon: null, via: "artifact_code", routable: true, note: null };
  }
  const byName = matchPortCode(raw);
  if (byName) {
    return { code: byName, lat: null, lon: null, via: byName === asCode ? "artifact_code" : "artifact_name", routable: true, note: null };
  }

  // 2b. the desk's CURATED ALIASES (port_aliases, 0107) — broker shorthand
  // is vocabulary, and a curated row outranks every computed match. This
  // REPLACES the old artifact trading-set tiebreak (killed 2026-08-11:
  // routing is vendor-by-coordinates; no baked machinery arbitrates names).
  // The read DEGRADES when the table is missing (a pending migration must
  // never kill a lane run — the computed matchings below still refuse
  // ambiguity loudly): one named note, then the normal ladder.
  let aliasNote: string | null = null;
  {
    const normAlias = raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^port of /, "");
    const { data: alias, error: aErr } = await db
      .from("port_aliases").select("unlocode, note").eq("alias", normAlias).maybeSingle();
    if (aErr) {
      aliasNote = `port_aliases unreadable (${aErr.message.slice(0, 80)}) — the alias ladder is OFF, computed matching only; apply the pending migration (0107)`;
    } else if (alias) {
      const code = String((alias as { unlocode: string }).unlocode);
      const { data: prow } = await db.from("ports").select("name, geo").eq("unlocode", code).maybeSingle();
      const coords = parseGeo((prow as { geo?: string } | null)?.geo ?? null);
      return {
        code, lat: coords?.lat ?? null, lon: coords?.lon ?? null,
        via: "gazetteer_code",
        routable: coords != null || isRoutingPortCode(code),
        note: `"${raw}" → ${code}${(prow as { name?: string } | null)?.name ? ` (${(prow as { name?: string }).name})` : ""} via the desk's alias table (curated shorthand, port_aliases)${(alias as { note?: string }).note ? ` — ${(alias as { note?: string }).note}` : ""}`,
      };
    }
  }

  // 3. gazetteer CODE exact
  const { data: byCode, error: cErr } = await db
    .from("ports").select("unlocode, name, geo").eq("unlocode", asCode).limit(2);
  if (cErr) throw new Error(`resolvePlace gazetteer code read: ${cErr.message}`);
  if ((byCode ?? []).length > 0) {
    const row = byCode![0] as { unlocode: string; name: string | null; geo: string | null };
    const coords = parseGeo(row.geo);
    return {
      code: row.unlocode, lat: coords?.lat ?? null, lon: coords?.lon ?? null,
      via: "gazetteer_code",
      routable: coords != null,
      note: coords
        ? `"${raw}" → ${row.unlocode} (${row.name ?? "unnamed"}) via the gazetteer — routable by coordinate-snap, the baked graph never heard it (X42.33n)`
        : `"${raw}" → ${row.unlocode} via the gazetteer but the row carries NO coordinates — identity known, unroutable (identity vs routing failure, named)`,
    };
  }

  // 4. gazetteer NAME exact — ambiguity refuses loudly
  const normName = raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^port of /, "");
  const { data: byName2, error: nErr } = await db
    .from("ports").select("unlocode, name, geo").ilike("name", normName).limit(5);
  if (nErr) throw new Error(`resolvePlace gazetteer name read: ${nErr.message}`);
  const exact = (byName2 ?? []).filter((r) => String((r as { name?: string }).name ?? "").trim().toLowerCase() === normName);
  if (exact.length === 1) {
    const row = exact[0] as { unlocode: string; name: string | null; geo: string | null };
    const coords = parseGeo(row.geo);
    return {
      code: row.unlocode, lat: coords?.lat ?? null, lon: coords?.lon ?? null,
      via: "gazetteer_name",
      routable: coords != null,
      note: coords
        ? `"${raw}" → ${row.unlocode} (${row.name}) by gazetteer NAME — routable by coordinate-snap (X42.33n)`
        : `"${raw}" → ${row.unlocode} by gazetteer name but NO coordinates on the row — identity known, unroutable (named)`,
    };
  }
  if (exact.length > 1) {
    return NONE(
      `"${raw}" matches ${exact.length} gazetteer names (${exact.map((r) => (r as { unlocode: string }).unlocode).join(", ")}) — ambiguous, never an order-dependent guess`,
      exact.map((r) => ({ code: (r as { unlocode: string }).unlocode, name: (r as { name?: string | null }).name ?? null })),
    );
  }

  // 5. "PORT, COUNTRY" — how brokers actually write a port.
  //
  // The whole string normalizes to "bizerte tunisia" and matches nothing,
  // so every order written the ordinary way ("Bizerte, Tunisia", "Rosario,
  // Argentina") lost its port and, with it, its reachability circle. The
  // trailing segment is not noise to be stripped and forgotten either — it
  // is a DISAMBIGUATOR: it turns a name that is ambiguous across countries
  // into a single answer, which is strictly better than refusing.
  if (raw.includes(",")) {
    const head = raw.split(",")[0];
    const tail = raw.slice(raw.indexOf(",") + 1).trim().toLowerCase();
    const headNorm = head.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^port of /, "");
    if (headNorm && headNorm !== normName) {
      const { data: byHead, error: hErr } = await db
        .from("ports").select("unlocode, name, geo, country").ilike("name", headNorm).limit(20);
      if (hErr) throw new Error(`resolvePlace gazetteer head read: ${hErr.message}`);
      let hits = (byHead ?? []).filter((r) => String((r as { name?: string }).name ?? "").trim().toLowerCase() === headNorm);
      // the tail narrows by country when it names one (ISO-2 or country name)
      const iso = COUNTRY_ISO[tail] ?? (/^[a-z]{2}$/.test(tail) ? tail.toUpperCase() : null);
      if (iso && hits.length > 1) {
        const narrowed = hits.filter((r) => String((r as { country?: string }).country ?? "").toUpperCase() === iso.toUpperCase());
        if (narrowed.length > 0) hits = narrowed;
      }
      if (hits.length === 1) {
        const row = hits[0] as { unlocode: string; name: string | null; geo: string | null; country: string | null };
        // a stated country that CONTRADICTS the row is a refusal, not a fix:
        // "Valencia, Venezuela" must not resolve to the Spanish Valencia
        if (iso && row.country && row.country.toUpperCase() !== iso.toUpperCase()) {
          return NONE(`"${raw}" names ${head.trim()} in ${tail}, but the gazetteer's ${row.unlocode} (${row.name}) sits in ${row.country} — the country CONTRADICTS the name, refused rather than silently relocated`);
        }
        const coords = parseGeo(row.geo);
        return {
          code: row.unlocode, lat: coords?.lat ?? null, lon: coords?.lon ?? null,
          via: "gazetteer_name",
          routable: coords != null,
          note: `"${raw}" → ${row.unlocode} (${row.name}) by gazetteer name on the port segment, ${iso ? `country ${iso} confirming` : "country segment carried"} — brokers write "Port, Country" and that is not an unknown place (X43 live QA)`,
        };
      }
      if (hits.length > 1) {
        return NONE(
          `"${raw}" matches ${hits.length} gazetteer names for "${head.trim()}"${iso ? ` even within ${iso}` : ""} — ambiguous, never an order-dependent guess`,
          hits.slice(0, 8).map((r) => ({ code: (r as { unlocode: string }).unlocode, name: (r as { name?: string | null }).name ?? null })),
        );
      }
    }
  }
  // 6. broker-shorthand PREFIX — "Novo" for Novorossiysk is a vocabulary,
  // not a guess: a ≥4-char token that is a prefix of EXACTLY ONE gazetteer
  // name resolves, with the expansion named. More than one is ambiguity
  // (named); zero is a genuine unknown.
  if (normName.length >= 4) {
    const { data: pref, error: pErr } = await db
      .from("ports").select("unlocode, name, geo").ilike("name", `${normName}%`).limit(10);
    if (pErr) throw new Error(`resolvePlace gazetteer prefix read: ${pErr.message}`);
    const uniq = new Map<string, { unlocode: string; name: string | null; geo: string | null }>();
    for (const r of pref ?? []) {
      const nm = String((r as { name?: string }).name ?? "").trim().toLowerCase();
      if (nm.startsWith(normName)) uniq.set((r as { unlocode: string }).unlocode, r as never);
    }
    if (uniq.size === 1) {
      const row = [...uniq.values()][0];
      const coords = parseGeo(row.geo);
      return {
        code: row.unlocode, lat: coords?.lat ?? null, lon: coords?.lon ?? null,
        via: "gazetteer_name",
        routable: coords != null,
        note: `"${raw}" → ${row.unlocode} (${row.name}) by broker-shorthand prefix — the expansion is named, routable by coordinate-snap (X42.33n)`,
      };
    }
    if (uniq.size > 1) {
      // no computed tiebreak — the artifact trading-set arbitration is dead
      // (2026-08-11: routing is vendor-by-coordinates). A shorthand the desk
      // means often enough belongs in port_aliases, curated; computed
      // guesses refuse, named.
      return NONE(
        [`"${raw}" prefixes ${uniq.size} gazetteer ports (${[...uniq.keys()].slice(0, 5).join(", ")}) — ambiguous shorthand; curate it in port_aliases, never a computed guess`, aliasNote].filter(Boolean).join(" · "),
        [...uniq.values()].slice(0, 8).map((r) => ({ code: r.unlocode, name: r.name ?? null })),
      );
    }
  }
  // 7. fuzzy NAME candidates — Artem's re-ask doctrine (2026-08-11), the
  // rung whose ABSENCE stranded "Bandar Imam Khomeini" (2026-08-14, order
  // bb7f187d): the exact/comma/prefix rungs all fail on transliteration
  // ("Bandar-e Emam Khomeyni", "Imam Khomeini Pt"), and a bare "genuinely
  // unknown" with NO candidates leaves the desk nothing to re-ask with.
  // This rung never resolves — it SURFACES the near-miss names as
  // candidates, ranked, so the re-ask is one word long.
  const fuzzy = await fuzzyNameCandidates(db, normName);
  if (fuzzy.candidates.length > 0) {
    return NONE(
      [`"${raw}" matches no port exactly, but ${fuzzy.candidates.length} near-miss name(s) exist — re-ask with a UN/LOCODE, never a computed guess (transliteration-tolerant match)`, fuzzy.note, aliasNote].filter(Boolean).join(" · "),
      fuzzy.candidates,
    );
  }
  return NONE([`"${raw}" is neither an artifact port nor a gazetteer place — genuinely unknown, stated`, fuzzy.note, aliasNote].filter(Boolean).join(" · "));
}

/** Stop tokens carry no identity — "Port of X" is X. */
const NAME_STOP_TOKENS = new Set(["port", "of", "the", "pt", "harbor", "harbour", "terminal", "city"]);

/** A token's consonant skeleton as an ilike pattern: vowels and repeats are
 *  transliteration noise ("khomeini"/"khomeyni" both reduce to k-h-m-n), so
 *  the DB pool is fetched on skeletons and scored in JS. */
export function skeletonPattern(token: string): string {
  const cons = token.replace(/[aeiouy]+/g, " ").replace(/(.)\1+/g, "$1").replace(/\s+/g, "");
  return `%${cons.split("").join("%")}%`;
}

/** Trigram Dice coefficient on normalized names — deterministic, no schema
 *  dependency (pg_trgm would want a migration; this works on every book). */
export function trigramDice(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const g = new Set<string>();
    const p = ` ${s} `;
    for (let i = 0; i + 3 <= p.length; i++) g.add(p.slice(i, i + 3));
    return g;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared++;
  return (2 * shared) / (ga.size + gb.size);
}

const FUZZY_POOL_CAP = 400;
const FUZZY_MIN_SCORE = 0.28;
const FUZZY_MAX_RESULTS = 8;

/** Near-miss gazetteer names for a normalized query, ranked by trigram Dice.
 *  The pool is skeleton-prefiltered SQL-side (two probe tokens), scored in
 *  JS, and NEVER auto-resolves — candidates for the re-ask, not a guess. */
export async function fuzzyNameCandidates(
  db: SupabaseClient,
  normName: string,
): Promise<{ candidates: { code: string; name: string | null }[]; note: string | null }> {
  let note: string | null = null;
  const tokens = normName.split(" ").filter((t) => t.length >= 4 && !NAME_STOP_TOKENS.has(t));
  if (tokens.length === 0) return { candidates: [], note: null };
  const probes = [...new Set(tokens.sort((a, b) => b.length - a.length).slice(0, 2).map(skeletonPattern))];
  const pool = new Map<string, { unlocode: string; name: string | null }>();
  for (const pat of probes) {
    const { data, error } = await db
      .from("ports").select("unlocode, name").ilike("name", pat).limit(FUZZY_POOL_CAP);
    if (error) throw new Error(`resolvePlace fuzzy pool read: ${error.message}`);
    if ((data ?? []).length >= FUZZY_POOL_CAP) note = "the near-miss pool truncated at 400 — the list may be incomplete";
    for (const r of data ?? []) pool.set((r as { unlocode: string }).unlocode, r as never);
  }
  const candidates = [...pool.values()]
    .map((r) => ({ code: r.unlocode, name: r.name, score: trigramDice(normName, String(r.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()) }))
    // Dice alone lets a shared generic token through ("Bandar Abbas" vs
    // "Bandar Imam Khomeini" scores on "bandar" alone) — a candidate must
    // ALSO carry the query's most distinctive token's skeleton (k-h-m-n).
    .filter((r) => r.score >= FUZZY_MIN_SCORE && skeletonMatches(String(r.name ?? ""), probes[0]))
    .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code))
    .slice(0, FUZZY_MAX_RESULTS)
    .map(({ code, name }) => ({ code, name }));
  return { candidates, note };
}

/** Does a candidate name carry the probe skeleton's consonants in order? */
export function skeletonMatches(name: string, skeletonIlike: string): boolean {
  const cons = skeletonIlike.replace(/%/g, "");
  const s = name.toLowerCase();
  let at = 0;
  for (const ch of cons) {
    const i = s.indexOf(ch, at);
    if (i < 0) return false;
    at = i + 1;
  }
  return true;
}

/** ports.geo is the PostGIS point string "(lon,lat)". Exported for X46.3's
 *  dest-resolve — the model-code verifier reads the same column the same way. */
export function parseGeo(geo: unknown): { lat: number; lon: number } | null {
  const m = typeof geo === "string" ? geo.match(/^\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)$/) : null;
  return m ? { lon: Number(m[1]), lat: Number(m[2]) } : null;
}
