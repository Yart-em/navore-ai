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

export interface InferredLaycan {
  from: string; // ISO date
  to: string;   // ISO date
  rule: string; // the doctrine row's term
  note: string; // the label — always names the inference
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
