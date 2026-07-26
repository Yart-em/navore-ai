/**
 * Holiday calendars for exact-calendar laytime (SOW F11 v2).
 *
 * CP terms exclude "holidays" alongside weekends on SHEX-family bases — but a
 * movable feast approximated is a wrong date, which is worse than no date.
 * So: FIXED national holidays are curated per country (versioned), movable
 * feasts (Easter, Ramadan, CNY) are NEVER approximated — they enter via
 * `custom_holidays` on the terms, entered by the desk.
 */

export const HOLIDAY_TABLE_VERSION = "holidays-2026.1";

/** Fixed-date national holidays per ISO alpha-2 country, "MM-DD" (yearless). */
const FIXED: Record<string, string[]> = {
  GB: ["01-01", "12-25", "12-26"],
  DE: ["01-01", "05-01", "10-03", "12-25", "12-26"],
  IT: ["01-01", "04-25", "06-02", "08-15", "11-01", "12-08", "12-25", "12-26"],
  TR: ["01-01", "04-23", "05-01", "05-19", "07-15", "08-30", "10-29"],
  US: ["01-01", "07-04", "11-11", "12-25"],
  SG: ["01-01", "05-01", "08-09", "12-25"],
  CN: ["01-01", "05-01", "05-02", "05-03", "10-01", "10-02", "10-03"],
  ZA: ["01-01", "03-21", "04-27", "05-01", "06-16", "08-09", "09-24", "12-16", "12-25", "12-26"],
  NL: ["01-01", "04-27", "05-05", "12-25", "12-26"],
  GR: ["01-01", "01-06", "03-25", "05-01", "08-15", "10-28", "12-25", "12-26"],
  UA: ["01-01", "03-08", "05-01", "08-24", "10-14", "12-25"],
  AE: ["01-01", "12-02", "12-03"],
  IN: ["01-01", "01-26", "08-15", "10-02", "12-25"],
  AR: ["01-01", "05-01", "05-25", "07-09", "12-25"],
  BR: ["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "12-25"],
  ES: ["01-01", "05-01", "08-15", "10-12", "11-01", "12-06", "12-08", "12-25"],
  FR: ["01-01", "05-01", "05-08", "07-14", "08-15", "11-01", "11-11", "12-25"],
  JP: ["01-01", "02-11", "02-23", "05-03", "05-04", "05-05", "08-11", "11-03", "11-23"],
  KR: ["01-01", "03-01", "05-05", "06-06", "08-15", "10-03", "10-09", "12-25"],
};

const DAY = 86400_000;

function ymd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Is `dayMs` (a UTC day start) a holiday under the given terms? */
export function isHoliday(dayMs: number, country?: string, custom?: string[]): boolean {
  return isHolidayDate(ymd(dayMs), country, custom);
}

/** X7.1: holiday check on a LOCAL calendar date ("2026-07-26") — the port-local
 *  day walk hands dates, not UTC instants. */
export function isHolidayDate(isoDate: string, country?: string, custom?: string[]): boolean {
  if (custom?.includes(isoDate)) return true;
  const mmdd = isoDate.slice(5);
  return country != null && (FIXED[country.toUpperCase()] ?? []).includes(mmdd);
}

/** Bases that exclude holidays alongside their weekend rule. */
export function basisExcludesHolidays(basis: string): boolean {
  return basis === "shex" || basis === "shex_eiu" || basis === "shex_uu" || basis === "shexfs" || basis === "satpm";
}

export interface HolidayNote {
  version: string;
  movable_feasts: "user-entered via custom_holidays — never approximated";
}

export const HOLIDAY_NOTE: HolidayNote = {
  version: HOLIDAY_TABLE_VERSION,
  movable_feasts: "user-entered via custom_holidays — never approximated",
};
