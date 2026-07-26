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
 * a named zone → the UTC instant. STRICT, like its explicit-offset sibling:
 * trailing garbage rejects, impossible dates reject, a wall clock inside a
 * DST gap rejects ("never guessed" holds the whole door, not half of it).
 */
export function interpretInZone(wallClock: string, tz: string): number {
  const m = wallClock.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  if (!m) {
    throw new LaytimeError(`unparseable wall-clock timestamp "${wallClock}" — cannot localize without a shape (trailing garbage is not a zone)`);
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) {
    throw new LaytimeError(`impossible wall-clock date/time "${wallClock}" — never guessed`);
  }
  const guess = Date.UTC(y, mo - 1, d, h, mi, Number(m[6] ?? 0));
  const rt = new Date(guess);
  if (rt.getUTCFullYear() !== y || rt.getUTCMonth() !== mo - 1 || rt.getUTCDate() !== d || rt.getUTCHours() !== h) {
    throw new LaytimeError(`impossible wall-clock date/time "${wallClock}" — never guessed`);
  }
  let instant = guess - tzOffsetMs(guess, tz);
  for (let i = 0; i < 3; i++) {
    const refined = guess - tzOffsetMs(instant, tz);
    if (Math.abs(refined - instant) < 60_000) break;
    instant = refined;
  }
  // a wall clock inside a DST gap does not converge — say so loudly instead of
  // silently returning an instant that formats back as the PREVIOUS day
  const back = new Date(instant).toLocaleString("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const want = `${m[1]}-${m[2]}-${m[3]}, ${m[4]}:${m[5]}`;
  if (!back.startsWith(want)) {
    throw new LaytimeError(`wall clock "${wallClock}" does not exist in ${tz} (DST gap) — route to human review, never guessed`);
  }
  return instant;
}
