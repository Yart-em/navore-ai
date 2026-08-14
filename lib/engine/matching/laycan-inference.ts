/**
 * X42.33(o) — SPOT/PROMPT → laycan inference, DOCTRINE-DRIVEN and LABELLED.
 * The Mundra run silently turned "SPOT" into a 07–17 Aug window (today+10).
 * The mapping now lives in the laycan_doctrine table (desk-tunable), and
 * every inferred window carries its rule on the order and in the band notes
 * — a stated laycan and an inferred one never look alike.
 *
 * The doctrine is read ONCE per process-minute, not once per order: the
 * fresh-order materializer calls this in a per-event loop, and a per-call
 * round trip over a 16k re-read is exactly the connection load that
 * saturated the pool on 2026-08-07.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { PORT_RANGES } from "./ranges";

export interface InferredLaycan {
  from: string; // ISO date
  to: string;   // ISO date
  rule: string; // the doctrine row's term
  note: string; // the label — always names the inference
}

/** X49.3 — the cancelling the sea gate tests against when the order's
 *  laycan resolves to nothing testable. Stamped, never stated-looking. */
export interface SynthesizedCancelling {
  from: string; // ISO date — the synthesized window's open
  to: string;   // ISO date — THE CANCELLING (window end)
  rule: string; // the doctrine term that produced it ("spot", "spot_black_sea", …)
  note: string; // the label — always names the synthesis and its basis
}

interface DoctrineRule {
  term: string;
  mode: "offset_days" | "day_of_month";
  days_from: number;
  days_to: number;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Days in a UTC month — the clamp that keeps "end SEP" inside September. */
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The doctrine changes at desk pace, not at message pace. */
const DOCTRINE_TTL_MS = 60_000;
let doctrineCache: { at: number; rules: Map<string, DoctrineRule> } | null = null;

/** Test seam — the pins drive the doctrine without a round trip. */
export function __resetLaycanDoctrineCache() {
  doctrineCache = null;
}

async function loadDoctrine(db: SupabaseClient): Promise<Map<string, DoctrineRule>> {
  const now = Date.now();
  if (doctrineCache && now - doctrineCache.at < DOCTRINE_TTL_MS) return doctrineCache.rules;
  const { data, error } = await db.from("laycan_doctrine").select("term, mode, days_from, days_to");
  if (error) throw new Error(`laycan_doctrine read: ${error.message}`);
  const rules = new Map<string, DoctrineRule>();
  for (const r of data ?? []) {
    const row = r as { term: string; mode?: string | null; days_from: number; days_to: number };
    rules.set(String(row.term).toLowerCase(), {
      term: row.term,
      // a row written before the mode column defaults to the offset reading,
      // which is what 'spot'/'prompt' always meant
      mode: row.mode === "day_of_month" ? "day_of_month" : "offset_days",
      days_from: row.days_from,
      days_to: row.days_to,
    });
  }
  doctrineCache = { at: now, rules };
  return rules;
}

/**
 * Infer a laycan window from free terms text via the doctrine table.
 * Returns null when nothing matches (the order stays laycan-less, named).
 * The note ALWAYS says INFERRED, the rule, and the source text.
 */
export async function inferLaycanFromTerms(
  db: SupabaseClient,
  text: string | null | undefined,
  now: Date = new Date(),
): Promise<InferredLaycan | null> {
  const t = (text ?? "").toLowerCase();
  if (!t.trim()) return null;
  const rules = await loadDoctrine(db);
  if (!rules.size) return null; // an empty doctrine table infers NOTHING — never a fallback constant

  const dayMs = 86_400_000;
  const mk = (from: Date, daysFrom: number, daysTo: number): { from: string; to: string } => ({
    from: iso(new Date(from.getTime() + daysFrom * dayMs)),
    to: iso(new Date(from.getTime() + daysTo * dayMs)),
  });

  // month-anchored rules first ("early/mid/end <month>") — they outrank SPOT
  const monthM = /\b(early|mid|end)[\s-]*(?:of[\s-]*)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:\s*(\d{4}))?/i.exec(t);
  if (monthM) {
    const which = monthM[1].toLowerCase();
    const rule = rules.get(`${which}_month`);
    if (rule) {
      const month = MONTHS[monthM[2].slice(0, 3).toLowerCase()];
      let year = monthM[3] ? Number(monthM[3]) : now.getUTCFullYear();
      if (!monthM[3] && (month < now.getUTCMonth() + 1)) year += 1; // a past month rolls forward
      let fromD: Date, toD: Date;
      if (rule.mode === "day_of_month") {
        // CLAMP to the month's real length — 'end_month' is 21–31 in doctrine
        // but September ends on the 30th, and spilling into October would
        // silently widen the window past what the broker said
        const last = daysInMonth(year, month);
        fromD = new Date(Date.UTC(year, month - 1, Math.min(rule.days_from, last)));
        toD = new Date(Date.UTC(year, month - 1, Math.min(rule.days_to, last)));
      } else {
        // an offset-mode rule anchors on the month's first day, not on today
        const anchor = new Date(Date.UTC(year, month - 1, 1));
        const w = mk(anchor, rule.days_from, rule.days_to);
        fromD = new Date(`${w.from}T00:00:00Z`);
        toD = new Date(`${w.to}T00:00:00Z`);
      }
      return {
        from: iso(fromD), to: iso(toD), rule: `${which}_month`,
        note: `laycan ${iso(fromD)}–${iso(toD)} INFERRED from "${monthM[0]}", rule ${which}_month (laycan_doctrine, desk-tunable) — not a stated window (X42.33o)`,
      };
    }
  }

  for (const [pattern, term] of [[/\bspot\b/, "spot"], [/\bprompt\b|\bppt\b/, "prompt"]] as const) {
    if (!pattern.test(t)) continue;
    const rule = rules.get(term);
    if (!rule) continue;
    // an offset rule reads from today; a day_of_month rule for SPOT would be
    // a desk editing mistake — treat it as the current month's band
    const w = rule.mode === "day_of_month"
      ? (() => {
          const last = daysInMonth(now.getUTCFullYear(), now.getUTCMonth() + 1);
          return {
            from: iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), Math.min(rule.days_from, last)))),
            to: iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), Math.min(rule.days_to, last)))),
          };
        })()
      : mk(now, rule.days_from, rule.days_to);
    const shape = rule.mode === "day_of_month"
      ? `rule ${term} (day ${rule.days_from}–${rule.days_to} of the month)`
      : `rule today+${rule.days_to}`;
    return {
      ...w,
      rule: term,
      note: `laycan ${w.from}–${w.to} INFERRED from ${term.toUpperCase()}, ${shape} (laycan_doctrine, desk-tunable) — not a stated window (X42.33o)`,
    };
  }
  return null;
}

/* ───────────── X49.3 — the synthesized cancelling ─────────────
 * "Laycan: spot, bss vessel's dates" left the gate testing ETA against
 * NOTHING — every hull passed, including one 8 days out (TIRYANDAFIL,
 * 2026-08-13). When an order's laycan resolves to nothing testable, a
 * spot/prompt stem SYNTHESIZES its cancelling: now + the trade-custom
 * window, from the SAME laycan_doctrine table (desk-tunable; the X42.33o
 * doctrine — a synthesized window never looks like a stated one).
 *
 * Per basin/size: the term is a free-text key, so the desk scopes a row by
 * suffix — `spot_black_sea` (a load port inside the Black Sea range box),
 * `spot_handysize` (the band's mid class) — no schema change. Lookup order:
 * basin-scoped, then class-scoped, then the generic trade-custom row.
 */

/** The load point's basin key from the X2.6 range grammar's boxes — the
 *  same boxes the desk already curates ("black_sea", "east_med", …). */
export function basinKeyForPoint(lat: number, lon: number): string | null {
  for (const r of PORT_RANGES) {
    if (r.boxes.some((b) => lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax)) return r.key;
  }
  return null;
}

/**
 * Synthesize the cancelling for a laycan-less spot/prompt order. Returns
 * null when the text carries no spot/prompt term or the doctrine has no
 * row for it — the caller then counts the gate INERT (gates_inert), never
 * a silent pass.
 */
export async function synthesizeCancelling(
  db: SupabaseClient,
  opts: { text: string | null | undefined; basin?: string | null; size_class?: string | null; now?: Date },
): Promise<SynthesizedCancelling | null> {
  const t = (opts.text ?? "").toLowerCase();
  if (!t.trim()) return null;
  const rules = await loadDoctrine(db);
  if (!rules.size) return null; // an empty doctrine synthesizes NOTHING — never a fallback constant (the X42.33o doctrine)
  const now = opts.now ?? new Date();

  let term: "spot" | "prompt" | null = null;
  if (/\bspot\b/.test(t)) term = "spot";
  else if (/\bprompt\b|\bppt\b/.test(t)) term = "prompt";
  if (term == null) return null;

  const scoped = [opts.basin, opts.size_class]
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((s) => `${term}_${s.trim().toLowerCase()}`);
  let rule: DoctrineRule | null = null;
  for (const key of [...scoped, term]) {
    const r = rules.get(key);
    if (r) { rule = r; break; }
  }
  if (!rule) return null;

  const dayMs = 86_400_000;
  const w = rule.mode === "day_of_month"
    ? (() => {
        // a day_of_month spot/prompt row is a desk editing mistake — read it
        // as the current month's band (the X42.33o convention)
        const last = daysInMonth(now.getUTCFullYear(), now.getUTCMonth() + 1);
        return {
          from: iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), Math.min(rule.days_from, last)))),
          to: iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), Math.min(rule.days_to, last)))),
        };
      })()
    : {
        from: iso(new Date(now.getTime() + rule.days_from * dayMs)),
        to: iso(new Date(now.getTime() + rule.days_to * dayMs)),
      };
  const scopeNote = rule.term !== term ? ` (scoped row "${rule.term}" — basin/size-tunable)` : "";
  return {
    from: w.from,
    to: w.to,
    rule: rule.term,
    note:
      `laycan ${w.from}–${w.to} SYNTHESIZED from ${term.toUpperCase()}${scopeNote}, rule today+${rule.days_to} ` +
      `(laycan_doctrine, desk-tunable per basin/size via scoped terms) — basis prompt dates for the stem; ` +
      `a synthesized window never looks like a stated one (X49.3/X42.33o)`,
  };
}
