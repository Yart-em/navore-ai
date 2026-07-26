/**
 * Deterministic laytime computation. No LLM, no clock — events carry their
 * own timestamps; the same input always produces the same result.
 *
 * Time model: laytime runs from `nor_valid_from` (or NOR + turn time,
 * whichever the terms define; earlier commencement pulls it forward) to
 * `completed`. Elapsed hours are then reduced by:
 *   1. excluded calendar periods per the rate basis (weekends/holidays) —
 *      unless once_on_demurrage and the vessel is already on demurrage;
 *   2. interruption windows (weather only when terms.wwd).
 * Demurrage = max(0, used − allowed) × rate; despatch mirrors it.
 *
 * X7.1: calendar walls are computed in PORT LOCAL time (terms.port_tz, IANA).
 * The v1 UTC walk carried ±8–12h of boundary error on an Asia weekend
 * (~$8k/weekend at $25k/day); bases with walls REJECT a missing zone.
 * X7.2: shex_uu counts excluded days that the SoF shows work in; without any
 * work evidence in the document it throws the unsupported-clause error.
 */

import { LaytimeError } from "./types";
import { basisExcludesHolidays, isHolidayDate } from "./holidays";
import type { Interruption, LaytimeInput, LaytimeResult, RateBasis, SoFEvent } from "./types";

const HOUR = 3600_000;

function parseTs(at: string, what: string): number {
  const t = Date.parse(at);
  if (Number.isNaN(t)) throw new LaytimeError(`invalid ${what} timestamp "${at}" — unsupported, route to human review`);
  return t;
}

/* ─────────────── X7.1: port-local calendar helpers (Intl, no tz library) ─────────────── */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function tzParts(ms: number, tz: string): { isoDate: string; dow: number } {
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
function tzOffsetMs(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(ms);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - ms;
}

interface LocalDaySegment {
  fromMs: number;
  toMs: number;
  /** The LOCAL MIDNIGHT that begins this segment's day (UTC instant) — walls
   *  like SATPM's noon anchor here, never on the window-clipped fromMs. */
  dayStartMs: number;
  isoDate: string;
  dow: number;
}

/** The [fromMs, toMs) window cut into PORT-LOCAL day segments (DST-refined boundaries). */
function localDaySegments(fromMs: number, toMs: number, tz: string): LocalDaySegment[] {
  const out: LocalDaySegment[] = [];
  let cur = fromMs;
  let guard = 0;
  while (cur < toMs && guard++ < 4000) {
    const p = tzParts(cur, tz);
    const [y, m, d] = p.isoDate.split("-").map(Number);
    // local midnight for THIS day, refined against DST (fixed-point on the offset)
    let dayStart = Date.UTC(y, m - 1, d) - tzOffsetMs(cur, tz);
    for (let i = 0; i < 3; i++) {
      const refined = Date.UTC(y, m - 1, d) - tzOffsetMs(dayStart, tz);
      if (Math.abs(refined - dayStart) < 60_000) break;
      dayStart = refined;
    }
    // next local midnight, same refinement
    let boundary = Date.UTC(y, m - 1, d + 1) - tzOffsetMs(cur, tz);
    for (let i = 0; i < 3; i++) {
      const refined = Date.UTC(y, m - 1, d + 1) - tzOffsetMs(boundary, tz);
      if (Math.abs(refined - boundary) < 60_000) break;
      boundary = refined;
    }
    if (boundary <= cur) throw new LaytimeError(`port-local calendar walk failed in "${tz}" — refusing to guess`);
    const segEnd = Math.min(boundary, toMs);
    out.push({ fromMs: cur, toMs: segEnd, dayStartMs: dayStart, isoDate: p.isoDate, dow: p.dow });
    cur = segEnd;
  }
  return out;
}

/** Period-local work evidence (X7.2): the SoF shows cargo work at these instants —
 *  an excluded day containing one COUNTS under shex_uu. */
const PERIOD_EVIDENCE_TYPES = new Set(["commenced", "completed", "hoses_connected", "hoses_disconnected", "draft_survey"]);

/** Document-level gate (X7.2): without at least one INTERVAL marker the SoF
 *  cannot show intra-window work at all — computing the UU answer would be a
 *  guess, so it throws. A lone `completed` is the window's end, not evidence
 *  of weekend work (its period-local value still applies when present). */
const DOC_GATE_TYPES = new Set(["commenced", "hoses_connected", "hoses_disconnected", "draft_survey"]);

/**
 * Hours between a and b (b > a) that fall in the basis's EXCLUDED periods —
 * in PORT LOCAL time (X7.1). Bases with walls REJECT a missing port_tz (a
 * zone-less timestamp is never guessed); shinc/fhinc exclude nothing and
 * need none.
 */
function excludedHours(
  fromMs: number,
  toMs: number,
  basis: RateBasis,
  terms?: { port_country?: string; custom_holidays?: string[]; port_tz?: string },
  workEvidenceMs?: number[],
): number {
  if (basis === "shinc" || basis === "fhinc") return 0;
  const tz = terms?.port_tz;
  if (!tz) {
    throw new LaytimeError(
      `port-local calendar required for ${basis} — pass terms.port_tz (IANA, e.g. from the SoF's tz_name) ` +
      `or the explicit "UTC" legacy lane; a zone-less timestamp is rejected, never guessed (X7.1)`,
    );
  }
  const shexFamily = basis === "shex" || basis === "shex_eiu" || basis === "shex_uu";
  const withHolidays = basisExcludesHolidays(basis) && (terms?.port_country != null || (terms?.custom_holidays?.length ?? 0) > 0);
  let excluded = 0;
  for (const day of localDaySegments(fromMs, toMs, tz)) {
    const holiday = withHolidays && isHolidayDate(day.isoDate, terms?.port_country, terms?.custom_holidays);
    if (shexFamily && (day.dow === 6 || day.dow === 0 || holiday)) {
      let counts = true;
      // X7.2: under shex_uu an excluded day COUNTS when the SoF shows work in it.
      if (basis === "shex_uu" && workEvidenceMs?.some((t) => t >= day.fromMs && t < day.toMs)) counts = false;
      if (counts) excluded += day.toMs - day.fromMs;
    } else if (basis === "shexfs" && (day.dow === 5 || day.dow === 6 || holiday)) {
      excluded += day.toMs - day.fromMs;
    } else if (basis === "satpm" && (day.dow === 6 || day.dow === 0 || holiday)) {
      // excluded from Saturday 12:00 through Monday 00:00 — LOCAL noon anchored
      // on the local midnight, never on the window-clipped segment start (X7.1)
      const fromH = day.dow === 6 ? 12 : 0;
      const exStart = Math.max(day.fromMs, day.dayStartMs + fromH * HOUR);
      if (exStart < day.toMs) excluded += day.toMs - exStart;
    }
  }
  return excluded / HOUR;
}

function overlap(aFrom: number, aTo: number, bFrom: number, bTo: number): number {
  return Math.max(0, Math.min(aTo, bTo) - Math.max(aFrom, bFrom));
}

export function computeLaytime(input: LaytimeInput): LaytimeResult {
  const { terms } = input;
  const audit: string[] = [];
  if (!(input.cargo_qty_mt > 0)) throw new LaytimeError("cargo quantity must be positive");
  if (!(terms.rate_mt_day > 0)) throw new LaytimeError("handling rate must be positive — unsupported clause, route to human review");

  // --- events: sort, pair interruptions, locate the work window
  const events = [...input.events].sort((a, b) => parseTs(a.at, "event") - parseTs(b.at, "event"));
  const commenced = events.find((e) => e.type === "commenced");
  const completed = events.find((e) => e.type === "completed");
  if (!completed) throw new LaytimeError("no completion event on the SoF — laytime is still running, route to human review");

  // --- X7.2: work evidence for the UU grammar. Period-local: an excluded day
  // containing evidence counts. Document gate: without any INTERVAL marker a
  // UU charter is uncomputable — the EIU answer would be a guess (the bug).
  const workEvidenceMs = events
    .filter((e) => PERIOD_EVIDENCE_TYPES.has(e.type))
    .map((e) => parseTs(e.at, "work evidence"));
  if (terms.basis === "shex_uu" && !events.some((e) => DOC_GATE_TYPES.has(e.type))) {
    throw new LaytimeError(
      "shex_uu requires work evidence (commenced or per-period work events from the SoF) — " +
      "without it the unless-used rule cannot be applied and the EIU answer would be a guess (X7.2)",
    );
  }

  // --- laytime start: the SoF's nor_tendered event wins; terms are the
  // fallback for quick calcs without a full SoF. NOR + turn time, not before
  // nor_valid_from; work commenced earlier pulls the start forward.
  const norEvent = events.find((e) => e.type === "nor_tendered");
  const norTendered = parseTs(norEvent ? norEvent.at : terms.nor_tendered_at, "NOR tender");
  const norValid = terms.nor_valid_from ? parseTs(terms.nor_valid_from, "NOR valid-from") : norTendered;
  let start = Math.max(norTendered, norValid) + terms.turn_time_hours * HOUR;
  if (commenced && parseTs(commenced.at, "commencement") < start) {
    start = parseTs(commenced.at, "commencement");
    audit.push(`laytime starts at commencement ${new Date(start).toISOString()} (work before NOR + ${terms.turn_time_hours}h turn time)`);
  } else {
    audit.push(`laytime starts ${new Date(start).toISOString()} (NOR valid ${new Date(norValid).toISOString()} + ${terms.turn_time_hours}h turn time)`);
  }
  const end = parseTs(completed.at, "completion");
  if (end <= start) throw new LaytimeError("completion precedes laytime start — event order contradicts the SoF, route to human review");

  // --- allowed time
  const allowedHours = (input.cargo_qty_mt / terms.rate_mt_day) * 24;
  audit.push(`allowed ${allowedHours.toFixed(2)} h = ${input.cargo_qty_mt} mt ÷ ${terms.rate_mt_day} mt/day`);

  // --- interruptions (paired start/end)
  const interruptions: Interruption[] = [];
  let open: SoFEvent | null = null;
  for (const e of events) {
    if (e.type === "interruption_start") {
      if (open) throw new LaytimeError("nested interruption on the SoF — route to human review");
      open = e;
    } else if (e.type === "interruption_end") {
      if (!open) throw new LaytimeError("interruption_end without a start — route to human review");
      const kind = /weather|rain|swell|storm|wind/i.test(open.note ?? "") ? "weather" : "other";
      interruptions.push({ from: open.at, to: e.at, note: open.note, kind });
      open = null;
    }
  }
  if (open) throw new LaytimeError("unclosed interruption on the SoF — route to human review");

  // --- used time (deductions determine WHEN demurrage starts)
  const elapsedH = (end - start) / HOUR;
  const excludedH = excludedHours(start, end, terms.basis, terms, workEvidenceMs);
  let interruptionH = 0;
  const deducted: { from: number; to: number }[] = [];
  for (const w of interruptions) {
    if (w.kind === "weather" && !terms.wwd) {
      audit.push(`interruption ${w.from}→${w.to} (${w.note ?? "weather"}) NOT deducted — terms are not WWD`);
      continue;
    }
    const h = overlap(start, end, parseTs(w.from, "interruption"), parseTs(w.to, "interruption")) / HOUR;
    interruptionH += h;
    deducted.push({ from: parseTs(w.from, "interruption"), to: parseTs(w.to, "interruption") });
    audit.push(`deduct ${h.toFixed(2)} h — ${w.kind} interruption${w.note ? ` (${w.note})` : ""}`);
  }
  const usedH = elapsedH - excludedH - interruptionH;
  if (excludedH > 0) audit.push(`deduct ${excludedH.toFixed(2)} h — ${terms.basis} calendar exclusions (port local time)`);
  audit.push(`used ${usedH.toFixed(2)} h = elapsed ${elapsedH.toFixed(2)} − exclusions ${excludedH.toFixed(2)} − interruptions ${interruptionH.toFixed(2)}`);

  // --- balance, demurrage, despatch
  const balanceH = allowedHours - usedH;
  let demH = 0;
  if (balanceH < 0) {
    if (terms.once_on_demurrage) {
      // Once on demurrage, always on demurrage: from the moment the allowed
      // counting time is exhausted, EVERY hour counts — no further basis
      // exclusions or interruption deductions.
      const counting = (t1: number): number => {
        let h = (t1 - start) / HOUR - excludedHours(start, t1, terms.basis, terms, workEvidenceMs);
        for (const d of deducted) h -= overlap(start, t1, d.from, d.to) / HOUR;
        return h;
      };
      let lo = start;
      let hi = end;
      for (let i = 0; i < 50; i++) {
        const mid = (lo + hi) / 2;
        if (counting(mid) < allowedHours) lo = mid;
        else hi = mid;
      }
      const demStart = (lo + hi) / 2;
      demH = (end - demStart) / HOUR;
      audit.push(`once-on-demurrage: demurrage runs from ${new Date(demStart).toISOString()} with no further deductions (${demH.toFixed(2)} h)`);
    } else {
      demH = -balanceH;
    }
  }
  const desH = Math.max(0, balanceH);
  const demUsd = terms.demurrage_per_day != null ? (demH / 24) * terms.demurrage_per_day : null;
  const desUsd = terms.despatch_per_day != null ? (desH / 24) * terms.despatch_per_day : null;
  if (demUsd != null && demH > 0) audit.push(`demurrage ${demH.toFixed(2)} h × $${terms.demurrage_per_day}/day = $${demUsd.toFixed(2)}`);
  if (desUsd != null && desH > 0) audit.push(`despatch ${desH.toFixed(2)} h × $${terms.despatch_per_day}/day = $${desUsd.toFixed(2)}`);

  // X6.2: per-berth windows when the SoF carries berth_seq. Visibility into
  // the split — the headline math above is unchanged; reversible accounting
  // across ports is X7.3.
  const berthedSeqs = events.filter((e) => e.type === "berthed" && e.berth_seq != null);
  let perBerth: { seq: number | null; berth_at: string; window_hours: number }[] | undefined;
  if (berthedSeqs.length > 0) {
    perBerth = berthedSeqs.map((b) => {
      const berthAt = parseTs(b.at, "berthing");
      const later = events
        .filter((e) => e.berth_seq != null && e.berth_seq !== b.berth_seq && parseTs(e.at, "event") > berthAt && (e.type === "berthed" || e.type === "completed"))
        .map((e) => parseTs(e.at, "event"));
      const windowEnd = later.length ? Math.min(...later) : end;
      const windowHours = Math.max(0, windowEnd - berthAt) / HOUR;
      audit.push(`berth ${b.berth_seq}: window ${windowHours.toFixed(2)} h from ${new Date(berthAt).toISOString()}`);
      return { seq: b.berth_seq ?? null, berth_at: b.at, window_hours: round2(windowHours) };
    });
  }

  return {
    allowed_hours: round2(allowedHours),
    used_hours: round2(usedH),
    balance_hours: round2(balanceH),
    laytime_from: new Date(start).toISOString(),
    laytime_to: new Date(end).toISOString(),
    excluded_hours: round2(excludedH),
    interruption_hours: round2(interruptionH),
    demurrage_hours: round2(demH),
    despatch_hours: round2(desH),
    demurrage_usd: demUsd != null ? round2(demUsd) : null,
    despatch_usd: desUsd != null ? round2(desUsd) : null,
    audit,
    ...(perBerth ? { per_berth: perBerth } : {}),
  };
}

/**
 * X7.3 reversible laytime: one POOLED account across load + discharge ports.
 * Allowed and used pool across both calls; demurrage/despatch settle on the
 * combined balance — under a reversible CP the owner cannot claim load-port
 * demurrage the discharge port's despatch would have paid back.
 */
export function computeReversibleLaytime(
  load: LaytimeInput,
  disch: LaytimeInput,
): LaytimeResult {
  const l = computeLaytime(load);
  const d = computeLaytime(disch);
  const allowed = l.allowed_hours + d.allowed_hours;
  const used = l.used_hours + d.used_hours;
  const balance = allowed - used;
  const demH = Math.max(0, -balance);
  const desH = Math.max(0, balance);
  // demurrage rate: each port's own rate applies to its share of the overrun —
  // prorated by where the used hours landed (never a blended guess).
  const demUsdL = load.terms.demurrage_per_day != null && demH > 0 && used > 0
    ? (demH / 24) * load.terms.demurrage_per_day * (l.used_hours / used) : null;
  const demUsdD = disch.terms.demurrage_per_day != null && demH > 0 && used > 0
    ? (demH / 24) * disch.terms.demurrage_per_day * (d.used_hours / used) : null;
  const demUsd = demUsdL != null || demUsdD != null ? (demUsdL ?? 0) + (demUsdD ?? 0) : null;
  const desRates = [load.terms.despatch_per_day, disch.terms.despatch_per_day].filter((r): r is number => r != null);
  const desUsd = desH > 0 && desRates.length
    ? (desH / 24) * (desRates.reduce((a, b) => a + b, 0) / desRates.length)
    : null;
  return {
    allowed_hours: round2(allowed),
    used_hours: round2(used),
    balance_hours: round2(balance),
    laytime_from: l.laytime_from,
    laytime_to: d.laytime_to,
    excluded_hours: round2(l.excluded_hours + d.excluded_hours),
    interruption_hours: round2(l.interruption_hours + d.interruption_hours),
    demurrage_hours: round2(demH),
    despatch_hours: round2(desH),
    demurrage_usd: demUsd != null ? round2(demUsd) : null,
    despatch_usd: desUsd != null ? round2(desUsd) : null,
    audit: [
      `REVERSIBLE account (X7.3): allowed and used pooled across both ports; demurrage prorated by where used hours landed`,
      ...l.audit.map((x) => `load: ${x}`),
      ...d.audit.map((x) => `disch: ${x}`),
    ],
    ...(l.per_berth || d.per_berth ? { per_berth: [...(l.per_berth ?? []), ...(d.per_berth ?? [])] } : {}),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
