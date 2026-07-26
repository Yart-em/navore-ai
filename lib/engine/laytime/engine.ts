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
 * Deductions are a UNION: an hour inside both an excluded period and an
 * interruption deducts ONCE (the v1 double-deduct invented despatch).
 * Demurrage = max(0, used − allowed) × rate; despatch mirrors it.
 *
 * X7.1: calendar walls are computed in PORT LOCAL time (terms.port_tz, IANA).
 * Bases with walls REJECT a missing zone. And a zone-less timestamp is NEVER
 * parsed server-locally: explicit offset wins; otherwise it is interpreted in
 * the port's zone when one is given, else rejected — byte-identical input
 * produces byte-identical money on any machine (it did not: $0 vs $12,500).
 * X7.2: shex_uu counts excluded days the SoF shows work in; without any
 * interval marker it throws the unsupported-clause error.
 */

import { LaytimeError } from "./types";
import { basisExcludesHolidays, isHolidayDate } from "./holidays";
import { tzParts, tzOffsetMs, hasExplicitOffset, interpretInZone } from "./tz";
import type { Interruption, LaytimeInput, LaytimeResult, RateBasis, SoFEvent } from "./types";

const HOUR = 3600_000;

/**
 * The ONE timestamp rule: explicit offset → as printed; zone-less →
 * interpreted in the port's zone when given; otherwise REJECTED. Server-local
 * guessing (ECMAScript's Date.parse default) made money depend on the machine.
 */
function parseTs(at: string, what: string, portTz?: string): number {
  if (hasExplicitOffset(at)) {
    const t = Date.parse(at);
    if (Number.isNaN(t)) throw new LaytimeError(`invalid ${what} timestamp "${at}" — unsupported, route to human review`);
    return t;
  }
  if (portTz) return interpretInZone(at, portTz);
  throw new LaytimeError(
    `zone-less ${what} timestamp "${at}" and no terms.port_tz to interpret it in — ` +
    `timestamps without a zone are rejected, never guessed (X7.1)`,
  );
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
  while (cur < toMs) {
    if (guard++ >= 4000) {
      throw new LaytimeError(`window exceeds 4000 days in "${tz}" — refusing to silently truncate (audit-grade loud, not a guess)`);
    }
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
    // midnight-gap DST zones (e.g. America/Santiago spring-forward): local
    // midnight does not EXIST — snap to the first valid instant of the next
    // day instead of oscillating into a "calendar walk failed" throw.
    const nextDayIso = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    if (tzParts(boundary, tz).isoDate !== nextDayIso) {
      let snap = boundary;
      for (let i = 0; i < 16 && tzParts(snap, tz).isoDate !== nextDayIso; i++) snap += 15 * 60_000;
      if (tzParts(snap, tz).isoDate === nextDayIso) boundary = snap;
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

interface Interval {
  from: number;
  to: number;
}

/** Hours of [fromMs, toMs) that fall in the basis's EXCLUDED periods — as INTERVALS
 *  (the union deduction needs shapes, not just a count). Port local time (X7.1). */
function excludedIntervals(
  fromMs: number,
  toMs: number,
  basis: RateBasis,
  terms?: { port_country?: string; custom_holidays?: string[]; port_tz?: string },
  workEvidenceMs?: number[],
): Interval[] {
  if (basis === "shinc" || basis === "fhinc") return [];
  const tz = terms?.port_tz;
  if (!tz) {
    throw new LaytimeError(
      `port-local calendar required for ${basis} — pass terms.port_tz (IANA, e.g. from the SoF's tz_name) ` +
      `or the explicit "UTC" legacy lane; a zone-less timestamp is rejected, never guessed (X7.1)`,
    );
  }
  const shexFamily = basis === "shex" || basis === "shex_eiu" || basis === "shex_uu";
  const withHolidays = basisExcludesHolidays(basis) && (terms?.port_country != null || (terms?.custom_holidays?.length ?? 0) > 0);
  const out: Interval[] = [];
  for (const day of localDaySegments(fromMs, toMs, tz)) {
    const holiday = withHolidays && isHolidayDate(day.isoDate, terms?.port_country, terms?.custom_holidays);
    if (shexFamily && (day.dow === 6 || day.dow === 0 || holiday)) {
      let counts = true;
      // X7.2: under shex_uu an excluded day COUNTS when the SoF shows work in
      // it. Half-open days — a boundary instant belongs to the day it STARTS,
      // never both (round-2: exact-midnight completions flipped the whole
      // weekend); the window's final instant counts for the final day.
      if (
        basis === "shex_uu" &&
        workEvidenceMs?.some((t) => t >= day.fromMs && (t < day.toMs || (day.toMs === toMs && t === day.toMs)))
      ) {
        counts = false;
      }
      if (counts) out.push({ from: day.fromMs, to: day.toMs });
    } else if (basis === "shexfs" && (day.dow === 5 || day.dow === 6 || holiday)) {
      out.push({ from: day.fromMs, to: day.toMs });
    } else if (basis === "satpm" && (day.dow === 6 || day.dow === 0 || holiday)) {
      // excluded from Saturday 12:00 through Monday 00:00 — LOCAL noon anchored
      // on the local midnight, never on the window-clipped segment start (X7.1)
      const fromH = day.dow === 6 ? 12 : 0;
      const exStart = Math.max(day.fromMs, day.dayStartMs + fromH * HOUR);
      if (exStart < day.toMs) out.push({ from: exStart, to: day.toMs });
    }
  }
  return out;
}

function overlap(aFrom: number, aTo: number, bFrom: number, bTo: number): number {
  return Math.max(0, Math.min(aTo, bTo) - Math.max(aFrom, bFrom));
}

/** Hours covered by the UNION of interval sets (an hour in two sets counts once). */
function unionHours(a: Interval[], b: Interval[]): number {
  const all = [...a, ...b].sort((x, y) => x.from - y.from);
  let hours = 0;
  let curFrom = -1;
  let curTo = -1;
  for (const iv of all) {
    if (iv.from > curTo) {
      if (curFrom >= 0) hours += curTo - curFrom;
      curFrom = iv.from;
      curTo = iv.to;
    } else {
      curTo = Math.max(curTo, iv.to);
    }
  }
  if (curFrom >= 0) hours += curTo - curFrom;
  return hours / HOUR;
}

export function computeLaytime(input: LaytimeInput): LaytimeResult {
  const { terms } = input;
  const tz = terms.port_tz;
  const audit: string[] = [];
  if (!(input.cargo_qty_mt > 0)) throw new LaytimeError("cargo quantity must be positive");
  if (!(terms.rate_mt_day > 0)) throw new LaytimeError("handling rate must be positive — unsupported clause, route to human review");

  // --- events: sort, pair interruptions, locate the work window
  const events = [...input.events].sort((a, b) => parseTs(a.at, "event", tz) - parseTs(b.at, "event", tz));
  const commenced = events.find((e) => e.type === "commenced");
  const completed = events.find((e) => e.type === "completed");
  if (!completed) throw new LaytimeError("no completion event on the SoF — laytime is still running, route to human review");

  // --- X7.2: work evidence for the UU grammar. Period-local: an excluded day
  // containing evidence counts. Document gate: without any INTERVAL marker a
  // UU charter is uncomputable — the EIU answer would be a guess (the bug).
  const workEvidenceMs = events
    .filter((e) => PERIOD_EVIDENCE_TYPES.has(e.type))
    .map((e) => parseTs(e.at, "work evidence", tz));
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
  const norTendered = parseTs(norEvent ? norEvent.at : terms.nor_tendered_at, "NOR tender", tz);
  const norValid = terms.nor_valid_from ? parseTs(terms.nor_valid_from, "NOR valid-from", tz) : norTendered;
  let start = Math.max(norTendered, norValid) + terms.turn_time_hours * HOUR;
  if (commenced && parseTs(commenced.at, "commencement", tz) < start) {
    start = parseTs(commenced.at, "commencement", tz);
    audit.push(`laytime starts at commencement ${new Date(start).toISOString()} (work before NOR + ${terms.turn_time_hours}h turn time)`);
  } else {
    audit.push(`laytime starts ${new Date(start).toISOString()} (NOR valid ${new Date(norValid).toISOString()} + ${terms.turn_time_hours}h turn time)`);
  }
  const end = parseTs(completed.at, "completion", tz);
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

  // --- used time. Deductions are a UNION: an hour inside both an excluded
  // period and an interruption deducts ONCE — the v1 sum invented despatch
  // out of a rainy weekend (bug-bounty HIGH, proven with both audit lines).
  const elapsedH = (end - start) / HOUR;
  const excludedIv = excludedIntervals(start, end, terms.basis, terms, workEvidenceMs);
  const excludedH = excludedIv.reduce((a, iv) => a + (iv.to - iv.from), 0) / HOUR;
  const deductedIvs: Interval[] = [];
  for (const w of interruptions) {
    if (w.kind === "weather" && !terms.wwd) {
      audit.push(`interruption ${w.from}→${w.to} (${w.note ?? "weather"}) NOT deducted — terms are not WWD`);
      continue;
    }
    const iv = { from: parseTs(w.from, "interruption", tz), to: parseTs(w.to, "interruption", tz) };
    // An interruption entirely outside the window deducts NOTHING — clamping
    // to {from > to} and letting the union add a NEGATIVE span invented
    // demurrage behind a "deduct 0.00 h" audit line (round-2 HIGH).
    const clamped = { from: Math.max(iv.from, start), to: Math.min(iv.to, end) };
    if (clamped.to <= clamped.from) {
      audit.push(`interruption ${w.from}→${w.to} outside the laytime window — not deducted`);
      continue;
    }
    deductedIvs.push(clamped);
    audit.push(`deduct ${((clamped.to - clamped.from) / HOUR).toFixed(2)} h — ${w.kind} interruption${w.note ? ` (${w.note})` : ""}`);
  }
  const interruptionH = deductedIvs.reduce((a, iv) => a + (iv.to - iv.from), 0) / HOUR;
  const unionH = unionHours(excludedIv, deductedIvs);
  const usedH = elapsedH - unionH;
  if (excludedH > 0) audit.push(`deduct ${excludedH.toFixed(2)} h — ${terms.basis} calendar exclusions (port local time)`);
  if (unionH < excludedH + interruptionH - 0.001) {
    audit.push(`double-deduction guard: ${(excludedH + interruptionH - unionH).toFixed(2)} h sat inside both an excluded period and an interruption — counted once`);
  }
  audit.push(`used ${usedH.toFixed(2)} h = elapsed ${elapsedH.toFixed(2)} − exclusions∪interruptions ${unionH.toFixed(2)} (union, never summed)`);

  // --- balance, demurrage, despatch
  const balanceH = allowedHours - usedH;
  let demH = 0;
  if (balanceH < 0) {
    if (terms.once_on_demurrage) {
      // Once on demurrage, always on demurrage: from the moment the allowed
      // counting time is exhausted, EVERY hour counts — no further basis
      // exclusions or interruption deductions.
      const counting = (t1: number): number => {
        const exIv = excludedIntervals(start, t1, terms.basis, terms, workEvidenceMs);
        const dIv = deductedIvs.map((iv) => ({ from: iv.from, to: Math.min(iv.to, t1) })).filter((iv) => iv.to > iv.from);
        return (t1 - start) / HOUR - unionHours(exIv, dIv);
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
      const berthAt = parseTs(b.at, "berthing", tz);
      const later = events
        .filter((e) => e.berth_seq != null && e.berth_seq !== b.berth_seq && parseTs(e.at, "event", tz) > berthAt && (e.type === "berthed" || e.type === "completed"))
        .map((e) => parseTs(e.at, "event", tz));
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
 * Missing rates FAIL CLOSED like the single-port path: null money, never a
 * blended guess (bug-bounty MEDIUM).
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
  // prorated by where the used hours landed. A port WITHOUT its rate makes the
  // money null (a sum with a null part is not a number), never a silent blend.
  const rateL = load.terms.demurrage_per_day;
  const rateD = disch.terms.demurrage_per_day;
  let demUsd: number | null = null;
  if (demH > 0 && used > 0 && rateL != null && rateD != null) {
    demUsd = (demH / 24) * (rateL * (l.used_hours / used) + rateD * (d.used_hours / used));
  }
  const desRates = [load.terms.despatch_per_day, disch.terms.despatch_per_day].filter((r): r is number => r != null);
  const desUsd = desH > 0 && desRates.length === 2
    ? (desH / 24) * ((load.terms.despatch_per_day as number) + (disch.terms.despatch_per_day as number)) / 2
    : null;
  const audit: string[] = [
    `REVERSIBLE account (X7.3): allowed and used pooled across both ports; demurrage prorated by where used hours landed`,
  ];
  if (demH > 0 && (rateL == null || rateD == null)) {
    audit.push(`demurrage rate missing at ${rateL == null ? "load" : "discharge"} — money is null, not silently blended`);
  }
  if (desH > 0 && desRates.length < 2) {
    audit.push("despatch rate missing at one port — despatch money is null, not applied everywhere from one rate");
  }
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
      `REVERSIBLE account (X7.3): the pooled headline supersedes the per-port standalone numbers below (they are counterfactuals, not the claim)`,
      ...audit,
      ...l.audit.map((x) => `load: ${x}`),
      ...d.audit.map((x) => `disch: ${x}`),
    ],
    ...(l.per_berth || d.per_berth ? { per_berth: [...(l.per_berth ?? []), ...(d.per_berth ?? [])] } : {}),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
