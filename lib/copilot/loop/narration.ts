/**
 * X51.4 — THE NARRATION LINE.
 *
 * "Every loop step's planner output carries a REQUIRED `narration` field —
 * one broker-grade line — streamed to the desk thread as the run feed.
 * Re-runs and errors narrate too. This replaces the mechanical turn_marker as
 * the user-visible surface; markers stay for ops."
 *
 * So the marker keeps its ops shape (status/hop/deadline — the stale-marker
 * window the client already polls) and gains a `feed`: the rolling tail of
 * narration lines, newest last, with the step number and kind each line came
 * from. A desk watching a resolution sees broker sentences, not "hop 7/24".
 *
 * The feed NEVER throws into the loop. A run whose narration write fails is a
 * run the desk cannot watch; a run that dies because its narration write
 * failed is a run the desk cannot have. The failure is recorded on the step
 * row (which is the durable transcript) and the loop continues.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LoopStepKind } from "@/lib/copilot/loop/types";

/** How many lines ride the marker. The full feed is always in `loop_steps`. */
export const FEED_TAIL = 12;

export interface FeedLine {
  step: number;
  kind: LoopStepKind;
  line: string;
  at: string;
}

export interface LoopMarker {
  status: "running" | "parked" | "done" | "failed";
  loop_id: string;
  step: number;
  /** the newest line, for a one-line client */
  narration: string;
  feed: FeedLine[];
  updated_at: string;
  /**
   * The existing client's contract, kept deliberately (ThreadView polls while
   * `status === "running"` and `started_at` is inside 300 s, and renders
   * `label`). Re-stamping `started_at` on EVERY line is the right semantics
   * for a loop rather than a turn: the feed stays live while the run is
   * narrating, and goes quiet five minutes after the last line — which is
   * what a stalled run looks like and should look like.
   */
  started_at: string;
  label: string;
  finished_at?: string;
  /** ops keeps its own fields — the marker is still the ops surface */
  hop?: number;
  deadline_at?: string;
}

/**
 * Build the narrator for one loop. Returns null when the loop has no thread
 * (an MCP- or registration-dispatched run): the transcript still persists to
 * `loop_steps`, there is simply no chat surface to stream to.
 */
export function makeNarrator(
  db: SupabaseClient,
  loop: { id: string; tenant_id: string; thread_id: string | null },
  opts?: { hop?: number; deadline_at?: string; now?: () => Date },
): ((line: string, kind: LoopStepKind, stepN?: number) => Promise<void>) | undefined {
  if (!loop.thread_id) return undefined;
  const now = opts?.now ?? (() => new Date());
  let step = 0;
  const tail: FeedLine[] = [];
  // The step number comes from the ENGINE when it has one: a per-narrator
  // counter restarts at every hop, and a feed that counts "1, 2, 3" three
  // times over one run reads as three runs to the desk watching it.
  return async (line: string, kind: LoopStepKind, stepN?: number): Promise<void> => {
    step = stepN ?? step + 1;
    tail.push({ step, kind, line, at: now().toISOString() });
    while (tail.length > FEED_TAIL) tail.shift();
    const at = now().toISOString();
    const marker: LoopMarker = {
      status: kind === "park" || kind === "budget" ? "parked" : "running",
      loop_id: loop.id,
      step,
      narration: line,
      label: line.slice(0, 200),
      started_at: at,
      feed: [...tail],
      updated_at: at,
      ...(opts?.hop != null ? { hop: opts.hop } : {}),
      ...(opts?.deadline_at ? { deadline_at: opts.deadline_at } : {}),
    };
    const { error } = await db
      .from("chat_threads")
      .update({ turn_marker: marker as unknown as Record<string, unknown> })
      .eq("id", loop.thread_id)
      .eq("tenant_id", loop.tenant_id);
    if (error) console.warn(`loop narration marker write failed: ${error.message}`);
  };
}

/** Mark the feed terminal — the client stops polling on a status it can read. */
export async function closeFeed(
  db: SupabaseClient,
  loop: { id: string; tenant_id: string; thread_id: string | null },
  final: { status: LoopMarker["status"]; narration: string },
): Promise<void> {
  if (!loop.thread_id) return;
  const { data } = await db
    .from("chat_threads")
    .select("turn_marker")
    .eq("id", loop.thread_id)
    .eq("tenant_id", loop.tenant_id)
    .maybeSingle();
  const prev = ((data?.turn_marker ?? {}) as Partial<LoopMarker>) ?? {};
  const feed = Array.isArray(prev.feed) ? prev.feed : [];
  const at = new Date().toISOString();
  const marker: LoopMarker = {
    ...(prev as LoopMarker),
    status: final.status,
    loop_id: loop.id,
    step: prev.step ?? feed.length,
    narration: final.narration,
    label: final.narration.slice(0, 200),
    started_at: prev.started_at ?? at,
    finished_at: at,
    feed: [...feed, { step: (prev.step ?? feed.length) + 1, kind: "compose" as const, line: final.narration, at }].slice(-FEED_TAIL),
    updated_at: at,
  };
  const { error } = await db
    .from("chat_threads")
    .update({ turn_marker: marker as unknown as Record<string, unknown> })
    .eq("id", loop.thread_id)
    .eq("tenant_id", loop.tenant_id);
  if (error) console.warn(`loop feed close failed: ${error.message}`);
}

/** The desk-facing read: the whole run in broker sentences, oldest first. */
export async function loopFeed(
  db: SupabaseClient,
  loopId: string,
  limit = 200,
): Promise<{ step: number; kind: string; line: string; at: string; error: string | null }[]> {
  const { data, error } = await db
    .from("loop_steps")
    .select("step_n, kind, narration, error, created_at")
    .eq("loop_id", loopId)
    .order("step_n", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`loopFeed: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    step: Number(r.step_n ?? 0),
    kind: String(r.kind ?? ""),
    line: String(r.narration ?? ""),
    at: String(r.created_at ?? ""),
    error: (r.error as string | null) ?? null,
  }));
}
