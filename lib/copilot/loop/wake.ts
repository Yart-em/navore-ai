/**
 * X51.2 — DURABLE WAITING: the wake dispatcher.
 *
 * `waiting` used to be a turn-local state: the seat said "a commissioned
 * instrument is still running", the turn ended, and whatever it was waiting
 * for was in practice skipped — the 12-month history walk, the BetterContact
 * batch, the sweep that self-chains for minutes. Nothing re-entered.
 *
 * A parked loop now carries its wake condition in the row:
 *   · TIMER  — `wake_at`. The cron scans for due rows. Use for "re-check the
 *              history walk in 40 min".
 *   · EVENT  — `wake_event` (+ optional `wake_ref`). A worker that finishes
 *              its work POSTs the event and every loop waiting on it wakes.
 *              This is X50.2's mechanism doing its real job: the events that
 *              used to only demote hourly crons now also un-park reasoning.
 *
 * A woken loop re-enters with the SAME context (state.resumeState rebuilds it
 * from `loop_steps` + `stage_outcomes`) and the planner is told, in words,
 * what it had parked for — because a wake is a timer or an event, never a
 * result, and the seat must check rather than assume.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fireWorker } from "@/lib/ops/dispatch";
import { saveProgress } from "@/lib/copilot/loop/state";

/** Event names the loop and the workers agree on. Free-form is allowed —
 *  these are the ones the codebase FIRES, so they are the ones that work. */
export const WAKE_EVENTS = {
  /** the order's circle finished tiling (ais-sweep completion) */
  sweep_complete: "sweep_complete",
  /** a counterparty-resolve pass completed for the tenant */
  counterparty_resolved: "counterparty_resolved",
  /** vessel-find completed a pass (imo resolution for named hulls) */
  vessels_found: "vessels_found",
  /** the enrichment worker drained a batch */
  contacts_enriched: "contacts_enriched",
  /** the lane finished a matching run for an order */
  board_ready: "board_ready",
  /** the desk raised a ceiling on a budget-parked loop */
  desk_raise: "desk_raise",
} as const;

export interface WakeCandidate {
  id: string;
  tenant_id: string;
  parked_reason: string | null;
  wake_at: string | null;
  wake_event: string | null;
  wake_ref: string | null;
}

/** Timer wakes: parked loops whose clock has come round. */
export async function dueTimerWakes(db: SupabaseClient, now = new Date(), limit = 20): Promise<WakeCandidate[]> {
  const { data, error } = await db
    .from("resolution_loops")
    .select("id, tenant_id, parked_reason, wake_at, wake_event, wake_ref")
    .eq("status", "parked")
    .not("wake_at", "is", null)
    .lte("wake_at", now.toISOString())
    .order("wake_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`dueTimerWakes: ${error.message}`);
  return (data ?? []) as WakeCandidate[];
}

/* ── X55.4: the chain-watch's job, moved ───────────────────────────────────
 * Chain-watch existed because the X44 relay could lose a hop: a phase whose
 * dispatch died left the chain dead with 202s in the log. The loop's own
 * equivalent is a loop in `running` with no live hop — a platform kill
 * mid-hop (or a failed re-fire that could not even park) leaves exactly
 * that. `resolution_loops.updated_at` is stamped when a hop ENDS, so a
 * running row older than this threshold has outlived any hop it could still
 * be inside (LOOP_HOP_MS plus dispatch slack) and is resurrected: flipped
 * through the same wake path and re-fired. This is the sweep that makes
 * "the loop never loses a lane the way the chain lost hops" true. */
export const STALE_RUNNING_MS = 20 * 60_000;

/** Pure row test, so the resurrection rule is exercisable without a db. */
export function staleRunningDue(r: { status: string; updated_at: string | null }, now: Date): boolean {
  if (r.status !== "running") return false;
  const at = r.updated_at ? Date.parse(r.updated_at) : NaN;
  if (!Number.isFinite(at)) return false;
  return now.getTime() - at > STALE_RUNNING_MS;
}

export async function staleRunningLoops(db: SupabaseClient, now = new Date(), limit = 10): Promise<WakeCandidate[]> {
  const { data, error } = await db
    .from("resolution_loops")
    .select("id, tenant_id, parked_reason, wake_at, wake_event, wake_ref, status, updated_at")
    .eq("status", "running")
    .lt("updated_at", new Date(now.getTime() - STALE_RUNNING_MS).toISOString())
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`staleRunningLoops: ${error.message}`);
  return ((data ?? []) as (WakeCandidate & { status: string; updated_at: string | null })[])
    .filter((r) => staleRunningDue(r, now))
    .map((r) => ({ id: r.id, tenant_id: r.tenant_id, parked_reason: r.parked_reason, wake_at: r.wake_at, wake_event: r.wake_event, wake_ref: r.wake_ref }));
}

/**
 * Event wakes: every parked loop waiting on this event.
 *
 * `ref` narrows to one subject (an order id, an imo, a batch id). A loop that
 * parked on the bare event with NO ref wakes on any firing of it — that is
 * deliberate: a loop waiting on "counterparty_resolved" generally means "the
 * next pass", not "the pass for this exact row".
 */
export async function eventWakes(
  db: SupabaseClient,
  event: string,
  ref?: string | null,
  limit = 20,
): Promise<WakeCandidate[]> {
  let q = db
    .from("resolution_loops")
    .select("id, tenant_id, parked_reason, wake_at, wake_event, wake_ref")
    .eq("status", "parked")
    .eq("wake_event", event)
    .limit(limit);
  // The ref goes into a PostgREST filter EXPRESSION, where a comma or a paren
  // is grammar rather than data — an unsanitised ref would not just fail, it
  // would silently change which loops the filter selects. Refs are ids by
  // construction (order uuid, imo, batch id), so anything outside that
  // alphabet is refused rather than escaped.
  if (ref && /^[A-Za-z0-9:_-]{1,200}$/.test(ref)) q = q.or(`wake_ref.is.null,wake_ref.eq.${ref}`);
  else if (ref) q = q.is("wake_ref", null);
  const { data, error } = await q;
  if (error) throw new Error(`eventWakes: ${error.message}`);
  return (data ?? []) as WakeCandidate[];
}

export interface WakeResult {
  loop_id: string;
  dispatched: boolean;
  detail: string;
}

/**
 * Wake one loop: flip it to running (so a second dispatcher pass does not
 * double-fire it) and hand it to the loop worker.
 *
 * Order matters. The status flip happens FIRST: a dispatch that fails leaves
 * a `running` loop with no hop, which the stalled-running sweep resurrects
 * (X55.4 — the chain-watch job, moved here), whereas a fire-then-flip leaves
 * a window in which two hops race the same loop — and the step constraint
 * would then be the only thing between the desk and duplicated vendor spend.
 */
export async function wakeLoop(
  db: SupabaseClient,
  env: { origin: string; secret: string },
  candidate: WakeCandidate,
): Promise<WakeResult> {
  await saveProgress(db, candidate.id, {
    status: "running",
    wake_at: null,
    wake_event: null,
    wake_ref: null,
  });
  const fired = await fireWorker(env.origin, env.secret, "/api/workers/loop-run", { loop_id: candidate.id });
  if (!fired.dispatched) {
    // put it back so the next tick retries rather than losing the run
    await saveProgress(db, candidate.id, {
      status: "parked",
      wake_at: new Date(Date.now() + 60_000).toISOString(),
      parked_reason: `${candidate.parked_reason ?? "parked"} · wake dispatch failed (${fired.detail}) — retrying in a minute`,
    });
  }
  return { loop_id: candidate.id, dispatched: fired.dispatched, detail: fired.detail };
}

export interface WakeSweepStats {
  scanned: number;
  woken: number;
  failed: number;
  /** X55.4: stalled RUNNING loops resurrected in this pass (the chain-watch job, moved) */
  stalled: number;
  results: WakeResult[];
  errors: string[];
}

/** One dispatcher pass: timers now, an event if one was posted, and the
 *  stalled-running resurrection (X55.4 — a `running` loop with no live hop
 *  is the loop's version of the chain's lost dispatch). */
export async function runWakeSweep(
  db: SupabaseClient,
  env: { origin: string; secret: string },
  opts?: { event?: string | null; ref?: string | null; now?: Date },
): Promise<WakeSweepStats> {
  const errors: string[] = [];
  const results: WakeResult[] = [];
  let scanned = 0;
  let stalled = 0;

  const candidates: WakeCandidate[] = [];
  try {
    candidates.push(...(await dueTimerWakes(db, opts?.now ?? new Date())));
  } catch (e) {
    errors.push(`timer scan: ${(e as Error).message}`);
  }
  if (opts?.event) {
    try {
      const evented = await eventWakes(db, opts.event, opts.ref ?? null);
      for (const c of evented) if (!candidates.some((x) => x.id === c.id)) candidates.push(c);
    } catch (e) {
      errors.push(`event scan (${opts.event}): ${(e as Error).message}`);
    }
  }
  scanned = candidates.length;

  for (const c of candidates) {
    try {
      results.push(await wakeLoop(db, env, c));
    } catch (e) {
      errors.push(`wake ${c.id}: ${(e as Error).message}`);
    }
  }

  // X55.4: the stalled-running resurrection. wakeLoop's flip is a no-op on
  // an already-running row and the re-fire is what the row is missing; the
  // step constraint (0119) stops a doubly-fired hop that was actually alive.
  let stalledCandidates: WakeCandidate[] = [];
  try {
    stalledCandidates = await staleRunningLoops(db, opts?.now ?? new Date());
  } catch (e) {
    errors.push(`stalled scan: ${(e as Error).message}`);
  }
  for (const c of stalledCandidates) {
    if (candidates.some((x) => x.id === c.id)) continue; // already woken above
    try {
      const r = await wakeLoop(db, env, {
        ...c,
        parked_reason: `stalled-running resurrection (X55.4): no hop ended for >${Math.round(STALE_RUNNING_MS / 60_000)} min — re-fired`,
      });
      results.push(r);
      if (r.dispatched) stalled++;
    } catch (e) {
      errors.push(`stalled wake ${c.id}: ${(e as Error).message}`);
    }
  }

  return {
    scanned,
    woken: results.filter((r) => r.dispatched).length,
    failed: results.filter((r) => !r.dispatched).length,
    stalled,
    results,
    errors,
  };
}

/**
 * The one-liner a worker calls when it finishes work a loop might be waiting
 * on (X50.2 applied to reasoning). Never throws into the caller: a worker
 * must not fail because nothing was waiting for it.
 */
export async function fireLoopWake(event: string, ref?: string | null): Promise<{ dispatched: boolean; detail: string }> {
  const origin = process.env.APP_ORIGIN;
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!origin || !secret) return { dispatched: false, detail: "APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured — no loop wake fired" };
  try {
    return await fireWorker(origin, secret, "/api/workers/loop-wake", { event, ...(ref ? { ref } : {}) });
  } catch (e) {
    return { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}
