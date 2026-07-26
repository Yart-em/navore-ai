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
 */

import { LaytimeError } from "./types";
import { basisExcludesHolidays, isHoliday } from "./holidays";
import type { Interruption, LaytimeInput, LaytimeResult, RateBasis, SoFEvent } from "./types";

const HOUR = 3600_000;

function parseTs(at: string, what: string): number {
  const t = Date.parse(at);
  if (Number.isNaN(t)) throw new LaytimeError(`invalid ${what} timestamp "${at}" — unsupported, route to human review`);
  return t;
}

/** Hours between a and b (b > a) that fall in the basis's EXCLUDED periods. */
function excludedHours(
  fromMs: number,
  toMs: number,
  basis: RateBasis,
  terms?: { port_country?: string; custom_holidays?: string[] },
): number {
  if (basis === "shinc" || basis === "fhinc") return 0;
  let excluded = 0;
  const withHolidays = basisExcludesHolidays(basis) && (terms?.port_country != null || (terms?.custom_holidays?.length ?? 0) > 0);
  // walk day by day (UTC): Saturday=6, Sunday=0, Friday=5
  for (let t = fromMs; t < toMs; ) {
    const dayStart = new Date(t);
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayStartMs = dayStart.getTime();
    const nextDay = dayStartMs + 24 * HOUR;
    const segEnd = Math.min(nextDay, toMs);
    const dow = dayStart.getUTCDay();
    const holiday = withHolidays && isHoliday(dayStartMs, terms?.port_country, terms?.custom_holidays);
    if (basis === "shex" && (dow === 6 || dow === 0 || holiday)) {
      excluded += segEnd - t;
    } else if (basis === "shexfs" && (dow === 5 || dow === 6 || holiday)) {
      excluded += segEnd - t;
    } else if (basis === "satpm" && (dow === 6 || dow === 0 || holiday)) {
      // excluded from Saturday 12:00 through Monday 00:00
      const fromH = dow === 6 ? 12 : 0;
      const exStart = Math.max(t, dayStartMs + fromH * HOUR);
      if (exStart < segEnd) excluded += segEnd - exStart;
    }
    t = segEnd;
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
  const excludedH = excludedHours(start, end, terms.basis, terms);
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
  if (excludedH > 0) audit.push(`deduct ${excludedH.toFixed(2)} h — ${terms.basis} calendar exclusions`);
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
        let h = (t1 - start) / HOUR - excludedHours(start, t1, terms.basis, terms);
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

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
