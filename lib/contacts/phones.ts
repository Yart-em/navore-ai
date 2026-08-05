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
  try {
    const p = parsePhoneNumberWithError(t, { defaultCountry: (defaultCountry?.toUpperCase() ?? "US") as never, extract: false }, METADATA);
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

/**
 * Dedupe a list of raw phone strings on their E.164 keys. Returns the parsed
 * unique numbers plus the count of raw strings that were unparseable — the
 * two numbers the SOW's measurement teaches (raw-text dedupe over-counts and
 * parse drops junk; both are reported).
 */
export function dedupePhones(raws: string[], defaultCountry?: string | null): {
  unique: ParsedPhone[];
  unparseable: number;
  whatsapp_capable: number;
  switchboards: number;
} {
  const byE164 = new Map<string, ParsedPhone>();
  let unparseable = 0;
  for (const raw of raws) {
    const p = parsePhone(raw, defaultCountry);
    if (!p) { unparseable++; continue; }
    if (!byE164.has(p.e164)) byE164.set(p.e164, p);
  }
  const unique = [...byE164.values()];
  return {
    unique,
    unparseable,
    whatsapp_capable: unique.filter((p) => p.whatsapp_capable).length,
    switchboards: unique.filter((p) => p.is_switchboard).length,
  };
}
