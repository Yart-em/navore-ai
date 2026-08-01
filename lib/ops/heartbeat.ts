import { supabaseAdmin } from "@/lib/supabase-admin";
import { captureException } from "@/lib/telemetry";

/**
 * X11.2 — worker heartbeats. Every cron worker persists one `worker_runs` row
 * per invocation: the `stats` object it already builds, plus the typed columns
 * the anomaly detectors key on. This module is the ONLY writer of that table.
 *
 * Design rules:
 *  - The heartbeat must never change the worker's observable behaviour. A run
 *    that succeeded returns its stats; a run that threw still throws. A
 *    heartbeat that itself fails (DB down, env missing in dev) is logged
 *    loudly and swallowed — telemetry must not convert good work into a 500.
 *  - A crashed run still gets a row (`ok: false`, the error in `errors`) —
 *    otherwise a worker that dies every cycle looks identical to a healthy
 *    one that merely had no work, and `worker_silent` would never fire for
 *    the noisiest failure class there is.
 *  - The pure row-builder is exported for tests; the shell is I/O only.
 */

/** Typed projection of a worker's stats object onto the detector columns.
 *  null = genuinely not applicable (e.g. a worker with no claim queue) —
 *  never 0, which would read as "ran dry" to the worker_dry detector. */
export interface HeartbeatMap {
  claimed?: number | null;
  processed?: number | null;
  failed?: number | null;
  errors?: string[];
  cursorBefore?: string | null;
  cursorAfter?: string | null;
}

export interface HeartbeatRow {
  worker: string;
  started_at: string;
  finished_at: string;
  ok: boolean;
  rows_claimed: number | null;
  rows_processed: number | null;
  rows_failed: number | null;
  errors: string[];
  cursor_before: string | null;
  cursor_after: string | null;
  stats: unknown;
}

const MAX_ERRORS = 20;
const MAX_ERROR_CHARS = 500;

/** Total by contract: ANY thrown value becomes a string, including circular
 *  objects and BigInt carriers (JSON.stringify throws on both — an errorText
 *  that itself throws would lose the heartbeat for the crash it records). */
const errorText = (e: unknown): string => {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    try { return String(e); } catch { return "<unstringifiable value>"; }
  }
};

/** Bound the error tail: an unbounded jsonb array is a pathological-worker
 *  footgun, and the first 20 messages are always the useful ones. */
function boundErrors(raw: string[]): string[] {
  const clipped = raw.slice(0, MAX_ERRORS).map((s) => (s.length > MAX_ERROR_CHARS ? s.slice(0, MAX_ERROR_CHARS) + "…" : s));
  if (raw.length > MAX_ERRORS) clipped.push(`…and ${raw.length - MAX_ERRORS} more`);
  return clipped;
}

/** The persisted stats blob gets the same bound as the typed errors column:
 *  a poisoned batch can push THOUSANDS of entries into stats.errors, and the
 *  pathological worker is precisely the one whose row must still insert.
 *  verify #4: array-shaped stats (the *All lanes returning one stats object
 *  PER TENANT) carried each tenant's errors unbounded — the same footgun one
 *  level down. Bound each element's errors, identically. */
function boundStatsBlob<T>(stats: T | null): unknown {
  if (!stats || typeof stats !== "object") return stats ?? null;
  if (Array.isArray(stats)) {
    return stats.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const errs = (entry as Record<string, unknown>).errors;
      if (!Array.isArray(errs) || errs.length <= MAX_ERRORS) return entry;
      const strings = errs.filter((s): s is string => typeof s === "string");
      return { ...(entry as Record<string, unknown>), errors: boundErrors(strings) };
    });
  }
  const errs = (stats as Record<string, unknown>).errors;
  if (!Array.isArray(errs) || errs.length <= MAX_ERRORS) return stats;
  const strings = errs.filter((s): s is string => typeof s === "string");
  return { ...(stats as Record<string, unknown>), errors: boundErrors(strings) };
}

/**
 * Build the row deterministically from the run's outcome. `map` translates the
 * worker's own stats shape; a throwing map degrades to nulls + a loud error
 * entry rather than losing the heartbeat entirely.
 *
 * `threw` is explicit — never inferred from the thrown VALUE. `throw null` is
 * legal JavaScript, and a nullish throw inferred as "no error" records a
 * crashed run as a perfect one (the route then answers 200) — the exact
 * total-silence failure this table exists to kill.
 */
export function buildHeartbeatRow<T>(
  worker: string,
  startedAt: Date,
  finishedAt: Date,
  stats: T | null,
  threw: boolean,
  thrown: unknown,
  map: (stats: T) => HeartbeatMap,
): HeartbeatRow {
  let m: HeartbeatMap = {};
  if (stats) {
    try {
      m = map(stats) ?? {};
    } catch (e) {
      m = { errors: [`heartbeat map threw: ${errorText(e)}`] };
    }
  }
  const errors = [...(Array.isArray(m.errors) ? m.errors.filter((s): s is string => typeof s === "string") : [])];
  if (threw) errors.unshift(`run threw: ${errorText(thrown)}`);
  const num = (v: number | null | undefined): number | null =>
    typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
  return {
    worker,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    ok: !threw,
    rows_claimed: num(m.claimed),
    rows_processed: num(m.processed),
    rows_failed: num(m.failed),
    errors: boundErrors(errors),
    cursor_before: typeof m.cursorBefore === "string" ? m.cursorBefore : null,
    cursor_after: typeof m.cursorAfter === "string" ? m.cursorAfter : null,
    stats: boundStatsBlob(stats),
  };
}

/**
 * Wrap a worker run: time it, persist its heartbeat, then return or rethrow
 * exactly what the run produced. Callers stay one line:
 *   const stats = await withHeartbeat("watch", () => runWatchBatch(), watchMap);
 */
export async function withHeartbeat<T extends object>(
  worker: string,
  run: () => Promise<T>,
  map: (stats: T) => HeartbeatMap,
): Promise<T> {
  const startedAt = new Date();
  let stats: T | null = null;
  let threw = false;
  let thrown: unknown;
  try {
    stats = await run();
  } catch (e) {
    threw = true;
    thrown = e;
  }
  // The builder is pure, but it reads the worker's stats object — a poisoned
  // getter on `errors` would throw here, OUTSIDE the insert try, converting
  // good work into a 500 and losing the row. A builder failure degrades to a
  // minimal row that still records the run (and the builder's own failure).
  let row: HeartbeatRow;
  try {
    row = buildHeartbeatRow(worker, startedAt, new Date(), stats, threw, thrown, map);
  } catch (e) {
    row = {
      worker,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      ok: !threw,
      rows_claimed: null, rows_processed: null, rows_failed: null,
      errors: boundErrors([...(threw ? [`run threw: ${errorText(thrown)}`] : []), `heartbeat builder threw: ${errorText(e)}`]),
      cursor_before: null, cursor_after: null, stats: null,
    };
  }
  let insertFailure: string | null = null;
  try {
    const { error } = await supabaseAdmin().from("worker_runs").insert(row);
    if (error) insertFailure = error.message;
  } catch (e) {
    // Includes "Supabase is not configured" in local dev — the run's own
    // result still returns below; only the telemetry is missing.
    insertFailure = errorText(e);
  }
  if (insertFailure) console.error(`[heartbeat:${worker}] worker_runs insert failed: ${insertFailure}`);

  // X11.5: a crashed run reaches Sentry from this ONE place — every wrapped
  // worker is covered with zero route edits, and the route's 500 path stays
  // a response, not a second report. Insert failure goes too: a heartbeat
  // that can't persist is exactly the silence X11.2 exists to kill. Awaited,
  // not floated: the route responds as soon as we return, and an un-awaited
  // fetch on serverless is a best-effort, not a delivery.
  if (threw) await captureException(thrown, { route: `workers/${worker}` });
  if (insertFailure) await captureException(new Error(`worker_runs insert failed: ${insertFailure}`), { route: `workers/${worker}` });
  // map AND builder failures both — a heartbeat that can't understand its own
  // stats is exactly the failure class that must not sit only in a row.
  const telemetryError = row.errors.find((e) => e.startsWith("heartbeat map threw") || e.startsWith("heartbeat builder threw"));
  if (telemetryError) await captureException(new Error(telemetryError), { route: `workers/${worker}` });

  if (threw) throw thrown;
  return stats as T;
}
