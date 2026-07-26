/**
 * F12 presentation logic — PURE, so it can be unit-tested without a DOM.
 *
 * The house rule this file exists to enforce: the gray ramp IS the freshness
 * signal, and a number is never shown without its age, its source count, or an
 * honest "—". Nothing here invents a value when the input is missing.
 */

export type Channel = "email" | "whatsapp" | "telegram" | string;

/** Ramp step 0 (freshest) … 5 (stale). Maps to .fresh-N in globals.css. */
export function freshnessStep(iso: string | null | undefined, now: Date = new Date()): number {
  if (!iso) return 5;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 5;
  const hours = (now.getTime() - t) / 3_600_000;
  if (hours < 0) return 0;      // clock skew: treat as fresh rather than stale
  if (hours < 12) return 0;
  if (hours < 24) return 1;
  if (hours < 48) return 2;
  if (hours < 96) return 3;
  if (hours < 168) return 4;
  return 5;
}

/** "3m" / "4h" / "6d" / "—". Compact by design: the board is scanned, not read. */
export function shortAge(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const mins = Math.floor((now.getTime() - t) / 60_000);
  if (mins < 0) return "now";
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  const mo = Math.floor(d / 30);
  return mo < 12 ? `${mo}mo` : `${Math.floor(mo / 12)}y`;
}

/** Thousands separator, fixed decimals, never NaN on the screen. */
export function fmtNum(n: unknown, dec = 0): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

/** 0..1 → "83%" ; anything else → "—" (never "NaN%"). */
export function fmtPct(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  return `${Math.round(Math.min(Math.max(n, 0), 1) * 100)}%`;
}

/**
 * Corroboration reads as thin below 2 independent logical sources — the same
 * "single source, unconfirmed" honesty the watcher enforces.
 */
export const isThin = (nLogicalSources: unknown): boolean =>
  typeof nLogicalSources !== "number" || !Number.isFinite(nLogicalSources) || nLogicalSources < 2;

export const CHANNEL_LABEL: Record<string, string> = {
  email: "Email", whatsapp: "WhatsApp", telegram: "Telegram",
};
export const channelLabel = (c: Channel): string => CHANNEL_LABEL[c] ?? c;

// ---------------------------------------------------------------------------
// Unified inbox — PRESENTATION ONLY.
//
// Grouping lives in `lib/inbox/unified.ts` (`groupThreads`, shipped by another
// session in d5380a2) and is consumed via GET /api/data/inbox. This file
// deliberately does NOT re-implement it: two groupers would drift, and a UI
// that groups differently from the API is the same "scores a fiction" defect
// class we already found once in the eval adapter.
// ---------------------------------------------------------------------------

/** Mirrors `CommsThread` from lib/inbox/unified.ts — the API's wire shape. */
export interface CommsThread {
  thread_key: string;
  channels: string[];
  last_at: string;
  n_messages: number;
  unread: number;
  own_origin_last: boolean;
}

/** Grapheme clusters where Intl.Segmenter exists, code points otherwise. */
function segmentGraphemes(s: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(x: string): Iterable<{ segment: string }> } }).Segmenter;
  if (!Seg) return Array.from(s);
  return [...new Seg(undefined, { granularity: "grapheme" }).segment(s)].map((g) => g.segment);
}

/**
 * A provider thread_ref is an opaque id and reads as noise to a broker, so the
 * list shows a humane label without inventing information: a recognisable ref
 * is shown as-is, an obvious provider id is truncated and marked.
 */
export function threadTitle(t: Pick<CommsThread, "thread_key">): string {
  const k = (t.thread_key ?? "").trim();
  if (!k) return "Untitled thread";
  // Grapheme clusters, not code points: Array.from() splits a ZWJ sequence or a
  // flag into its parts, so a family emoji truncates into strangers.
  const units = segmentGraphemes(k);
  if (units.length <= 48) return k;
  return `${units.slice(0, 45).join("")}…`;
}

/** One-tap taxonomy labels offered on Unassigned messages (feeds golden sets). */
export const TAXONOMY_LABELS = [
  "position_list", "cargo_circular", "quote", "firm_offer",
  "fixture_report", "ops_question", "chatter", "spam",
] as const;
