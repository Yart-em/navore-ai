/**
 * X40.12aa — phones: normalise to E.164 and classify before counting or
 * dialling. Raw strings from web resolution are unusable as found (157 raw
 * strings → 109 "unique" by text; 92 valid unique by parse, 16 mobiles).
 *
 * The mandatory step before any phone is counted, stored or dialled:
 *   - normalise to E.164 — the ONLY key a phone may be deduped or stored on;
 *   - classify by number type — MOBILE and FIXED_LINE_OR_MOBILE are
 *     WhatsApp-capable; FIXED_LINE is a switchboard and is not a messaging
 *     route; VOIP and TOLL_FREE are neither;
 *   - keep the carrier/region — a cheap corroboration signal on plausibility.
 *
 * The library is libphonenumber-js (the SOW's named library, "it cost one
 * library"), the company's country as the parse region.
 *
 * X48.1 — parsePhoneCandidates is the loose-parse front end on the same
 * strict core: signature blocks are dirty by nature ("/"-joined pairs,
 * trailing "??", no-plus country-code-first forms), and a parser demanding
 * clean input on dirty input is a drop machine. AND the null-country "US"
 * fallback is dead: a local-form number with no region evidence is counted
 * region_unknown, never minted as a confident wrong US E.164.
 */
// The explicit core+metadata form: the /max convenience wrapper breaks under
// CJS interop (the metadata arrives wrapped as {default} and the parser
// rejects it — measured under tsx-CJS). This form is identical in both worlds.
import * as coreNs from "libphonenumber-js/core";
import * as metadataNs from "libphonenumber-js/metadata.max.json";

const parsePhoneNumberWithError = ((coreNs as unknown as { default?: unknown }).default ?? coreNs) as unknown as (typeof import("libphonenumber-js/core"))["parsePhoneNumberWithError"];
const METADATA = (((metadataNs as unknown as { default?: unknown }).default ?? metadataNs) as unknown as import("libphonenumber-js/core").MetadataJson);

export interface ParsedPhone {
  /** the E.164 form — the only key a phone may be deduped or stored on */
  e164: string;
  /** MOBILE | FIXED_LINE | FIXED_LINE_OR_MOBILE | VOIP | TOLL_FREE | … */
  type: string | null;
  whatsapp_capable: boolean;
  is_switchboard: boolean;
  carrier: string | null;
  country: string | null;
}

/**
 * Parse one raw phone string. Returns null when unparseable — a number that
 * fails the library is not a number, and it is never stored as-found.
 */
export function parsePhone(raw: string, defaultCountry?: string | null): ParsedPhone | null {
  const t = raw.trim();
  if (!t) return null;
  const cc = defaultCountry?.toUpperCase() ?? null;
  try {
    const p = parsePhoneNumberWithError(
      t,
      // X48.1: a null country is NO default — international forms only. The
      // old "US" fallback minted confident wrong E.164s (a Greek local line
      // parses as a VALID San Antonio number) — silent corruption, worse than
      // a drop. Region evidence comes from the caller or the string itself.
      (cc ? { defaultCountry: cc as never, extract: false } : { extract: false }),
      METADATA,
    );
    if (!p.isValid()) return null;
    const type = p.getType() ?? null;
    return {
      e164: p.number,
      type,
      whatsapp_capable: type === "MOBILE" || type === "FIXED_LINE_OR_MOBILE",
      is_switchboard: type === "FIXED_LINE",
      carrier: null, // libphonenumber-js core does not ship carrier data; country rides
      country: p.country ?? null,
    };
  } catch {
    return null;
  }
}

export interface PhoneCandidatesResult {
  /** the parsed candidates, E.164-unique within the raw string */
  candidates: ParsedPhone[];
  /** national-form tokens dropped for want of ANY region evidence — never
   *  guessed as US (the X48.1 doctrine: silent corruption outranks drops) */
  region_unknown: number;
  /** tokens where BOTH the national and the no-plus international reading
   *  parsed to DIFFERENT numbers — the national reading was kept, the
   *  ambiguity named, never silently resolved */
  ambiguous: number;
  /** the VERBATIM (unstripped) text of tokens no reading could parse — the
   *  laycan-verbatim doctrine: callers persist them, a better parser re-pulls */
  unparsed: string[];
}

/** One raw line can hold several numbers: "/" and ";" join switchboards,
 *  "or"/"&" and commas join alternates. */
const CANDIDATE_SPLIT = /\s*(?:[/;,]|\bor\b|&)\s*/i;

/** Edge junk is not the number: trailing labels — (mob), (dir), (WhatsApp) —
 *  and the signer's own punctuation (??, .) ride after the digits. Strip
 *  both, outermost-first, until stable. */
function cleanToken(token: string): string {
  let t = token;
  for (;;) {
    const s = t.replace(/\s*\([^()]*\)\s*$/, "").replace(/[?!.\s]+$/, "");
    if (s === t) return s.trim();
    t = s;
  }
}

/**
 * X48.1 — the loose-parse front end on the strict core. One raw signature
 * line may hold several numbers; split it, strip each token's edge junk, and
 * strict-parse each on the SAME libphonenumber core:
 *
 *   - company country is the first default; a bare national token that fails
 *     under it inherits the region of the FIRST successfully parsed sibling
 *     on the same line (numbers sharing a line share a desk) — inheritance
 *     beats a NULL company country;
 *   - a no-plus country-code-first token ("90 216 446 71 05") reads as
 *     international ONLY when the national reading failed; when BOTH parse
 *     the national reading is kept and the ambiguity counted, never
 *     silently overridden;
 *   - with no region evidence at all, international forms only — a bare
 *     national token is counted region_unknown and dropped, never US.
 */
export function parsePhoneCandidates(raw: string, defaultCountry?: string | null): PhoneCandidatesResult {
  const result: PhoneCandidatesResult = { candidates: [], region_unknown: 0, ambiguous: 0, unparsed: [] };
  const t0 = raw.trim();
  if (!t0) return result;
  const cc = defaultCountry?.toUpperCase() ?? null;
  const seen = new Set<string>();
  let inheritedRegion: string | null = null;
  for (const token of t0.split(CANDIDATE_SPLIT)) {
    const verbatim = token.trim();
    const t = cleanToken(verbatim);
    if (!t) continue;
    let chosen: ParsedPhone | null = null;
    if (t.startsWith("+")) {
      // an explicit international form carries its own region — the strict
      // core parses it as-is, or it is not a number
      chosen = parsePhone(t, null);
    } else {
      // national form: the company country first, then the first sibling's
      // region; the no-plus international reading only when national failed
      let national: ParsedPhone | null = parsePhone(t, cc);
      if (!national && inheritedRegion && inheritedRegion !== cc) national = parsePhone(t, inheritedRegion);
      const intl = parsePhone(`+${t}`, null);
      if (national) {
        chosen = national;
        if (intl && intl.e164 !== national.e164) result.ambiguous++;
      } else if (intl) {
        chosen = intl;
      } else {
        if (!cc && !inheritedRegion) result.region_unknown++;
        result.unparsed.push(verbatim);
        continue;
      }
    }
    if (!chosen) { result.unparsed.push(verbatim); continue; }
    if (!inheritedRegion && chosen.country) inheritedRegion = chosen.country;
    if (seen.has(chosen.e164)) continue;
    seen.add(chosen.e164);
    result.candidates.push(chosen);
  }
  return result;
}

/**
 * Dedupe a list of raw phone strings on their E.164 keys — one raw may yield
 * several numbers (X48.1). Returns the parsed unique numbers, the count of
 * tokens that were unparseable, and the front end's named outcomes — the
 * measurement the SOW teaches (raw-text dedupe over-counts and parse drops
 * junk; all are reported).
 */
export function dedupePhones(raws: string[], defaultCountry?: string | null): {
  unique: ParsedPhone[];
  unparseable: number;
  region_unknown: number;
  ambiguous: number;
  whatsapp_capable: number;
  switchboards: number;
} {
  const byE164 = new Map<string, ParsedPhone>();
  let unparseable = 0;
  let region_unknown = 0;
  let ambiguous = 0;
  for (const raw of raws) {
    const r = parsePhoneCandidates(raw, defaultCountry);
    unparseable += r.unparsed.length;
    region_unknown += r.region_unknown;
    ambiguous += r.ambiguous;
    for (const p of r.candidates) {
      if (!byE164.has(p.e164)) byE164.set(p.e164, p);
    }
  }
  const unique = [...byE164.values()];
  return {
    unique,
    unparseable,
    region_unknown,
    ambiguous,
    whatsapp_capable: unique.filter((p) => p.whatsapp_capable).length,
    switchboards: unique.filter((p) => p.is_switchboard).length,
  };
}
