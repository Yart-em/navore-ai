/**
 * X42.21(b) — the named-assumption discharge table. The honest port refusal
 * ("Bangladesh" is not a port) must not equal refusing to work: when the
 * order's discharge is a COUNTRY with one obvious principal bulk port, the
 * lane runs on that port with the assumption flagged on every row, and the
 * desk question stays the run's headline ask.
 *
 * Doctrine rules: ONE principal bulk port per country (a country with two
 * plausible answers has NO entry — the question goes to the desk instead),
 * and every entry must resolve through the routing artifact at call time
 * (a stale entry degrades to null + named, never a phantom port).
 */

import { matchPortCode } from "./candidates";

/** country key → the port TEXT the artifact resolves (codes are validated
 *  at call time, never assumed). */
const PRINCIPAL: Record<string, string> = {
  bangladesh: "Chittagong",
  egypt: "Alexandria",
  morocco: "Casablanca",
  algeria: "Algiers",
  tunisia: "Tunis",
  libya: "Tripoli",
  jordan: "Aqaba",
  lebanon: "Beirut",
  israel: "Haifa",
  kenya: "Mombasa",
  tanzania: "Dar es Salaam",
  mozambique: "Maputo",
  ghana: "Tema",
  "ivory coast": "Abidjan",
  "cote d'ivoire": "Abidjan",
  senegal: "Dakar",
  nigeria: "Lagos",
  cameroon: "Douala",
  angola: "Luanda",
  djibouti: "Djibouti",
  "sierra leone": "Freetown",
  togo: "Lome",
  benin: "Cotonou",
  mauritania: "Nouakchott",
  namibia: "Walvis Bay",
};

/** "disch Bangladesh" / "Bangladesh" / "bdesh" → {code, country, portText}
 *  or null when the text names no single-principal country (or the artifact
 *  can't route there). Longest country key first, word-bounded. */
export function principalDischPort(text: string | null | undefined): { code: string; country: string } | null {
  if (!text) return null;
  const t = ` ${text.toLowerCase().replace(/[^a-z' ]+/g, " ")} `;
  for (const country of Object.keys(PRINCIPAL).sort((a, b) => b.length - a.length)) {
    if (!t.includes(` ${country} `) && !t.includes(` ${country}`) && !t.includes(`${country} `)) continue;
    const code = matchPortCode(PRINCIPAL[country]);
    if (!code) return null; // the artifact can't route there — null, named by the caller
    return { code, country };
  }
  return null;
}
