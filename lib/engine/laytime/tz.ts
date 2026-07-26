import { LaytimeError } from "./types";

/**
 * Port-local timezone helpers (X7.1) — Intl-based, DST-aware, no tz library.
 * Shared by the engine (calendar walls) and the SoF lane (localizing printed
 * wall-clock events into instants, X6.4+X7.1).
 */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function tzParts(ms: number, tz: string): { isoDate: string; dow: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
    }).formatToParts(ms);
  } catch {
    throw new LaytimeError(`unknown IANA timezone "${tz}" — pass a valid zone (e.g. "Asia/Singapore") or "UTC"`);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { isoDate: `${get("year")}-${get("month")}-${get("day")}`, dow: WEEKDAYS.indexOf(get("weekday")) };
}

/** tz offset (local − UTC) at an instant, via Intl parts — DST-aware by construction. */
export function tzOffsetMs(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(ms);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - ms;
}

/** An ISO datetime carries an explicit offset (Z or ±hh:mm) — or it does not. */
export function hasExplicitOffset(at: string): boolean {
  return /([zZ]|[+-]\d{2}:?\d{2})\s*$/.test(at.trim());
}

/**
 * A printed wall-clock time ("2026-07-17T20:00:00", no offset) interpreted in
 * a named zone → the UTC instant. Fixed-point on the offset (the wall clock
 * itself lands inside a DST gap at most twice a year per zone; the refinement
 * lands on the first valid interpretation and says so by convergence).
 */
export function interpretInZone(wallClock: string, tz: string): number {
  const m = wallClock.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) throw new LaytimeError(`unparseable wall-clock timestamp "${wallClock}" — cannot localize without a shape`);
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  let instant = guess - tzOffsetMs(guess, tz);
  for (let i = 0; i < 3; i++) {
    const refined = guess - tzOffsetMs(instant, tz);
    if (Math.abs(refined - instant) < 60_000) break;
    instant = refined;
  }
  return instant;
}
