import { NextRequest, NextResponse } from "next/server";
import { runTurn } from "@/lib/chat/turn";
import { MAX_MESSAGE_CHARS } from "@/lib/chat/compaction";
import { BudgetTooSmallError } from "@/lib/chat/turn";
import { authenticateRead } from "@/lib/read-auth";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
/**
 * 300s, matched to `CALL_TIMEOUT_MS` in lib/openrouter.ts.
 *
 * The model call is allowed 300s, and a function ceiling BELOW that would make
 * the client's own timeout unreachable: Vercel kills the function first, the
 * caller gets a platform 504, and this route's degradation path — "reply
 * unavailable, the assembled context and memory state are unaffected" — never
 * runs. Losing the answer is survivable; losing the compaction and state work
 * that already happened is not, and that is what a 504 costs.
 */
export const maxDuration = 300;

/** Max retrieval units accepted per turn; the assembler caps tokens, not count. */
const MAX_RETRIEVED = 50;

/**
 * Longest single retrieval unit.
 *
 * `message` is capped and refused rather than truncated, but `retrieved[].text`
 * was unbounded across fifty units — so the same request could carry orders of
 * magnitude more text through a field with no limit at all. Refused, not
 * trimmed, for the same reason the message is: a half-cut source is worse than
 * a missing one.
 */
const MAX_RETRIEVED_CHARS = 200_000;

/**
 * A floor for obviously-bad input only. THE REAL FLOOR IS DATA-DEPENDENT.
 *
 * Two constants were tried (1200, then 1600) and each was measured against one
 * profile shape, so the same request succeeded for a thin desk and 500'd for a
 * rich one — and non-ASCII costs ~1 token/char by design, which pushes a
 * worst-case digest past 2000 on its own. No hardcoded number can bound it. The
 * assembler already computes the true floor and refuses loudly; that refusal is
 * caught below and returned as the 400 it is, with the figure it computed.
 */
const MIN_BUDGET_TOKENS = 256;

function parseRetrieved(
  raw: unknown,
  oversized: string[],
): { id: string; kind: string; text: string; weight?: number }[] {
  if (!Array.isArray(raw)) return [];
  const out: { id: string; kind: string; text: string; weight?: number }[] = [];
  if (raw.length > MAX_RETRIEVED) {
    // Named, like the oversized ones. The comment below promised nothing is
    // silently dropped while this slice dropped the tail without a word.
    oversized.push(`${raw.length - MAX_RETRIEVED} unit(s) past the ${MAX_RETRIEVED}-unit limit`);
  }
  for (const item of raw.slice(0, MAX_RETRIEVED)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.kind !== "string" || typeof r.text !== "string") continue;
    if (r.text.length > MAX_RETRIEVED_CHARS) {
      oversized.push(`${r.id} (${r.text.length} chars)`);
      continue;
    }
    const weight = typeof r.weight === "number" && Number.isFinite(r.weight) ? r.weight : undefined;
    out.push({ id: r.id, kind: r.kind, text: r.text, weight });
  }
  return out;
}

/**
 * POST /api/chat/turn — accept a user turn and return the assistant's.
 *
 * ARCHITECTURE (2026-07-29, the closed-tab defect): this route is a THIN
 * PROXY over /api/workers/chat-turn, where the real work runs in an
 * invocation untethered from the asker's connection. Closing the tab mid-turn
 * used to kill the function — the ask was persisted, the reply never was.
 * Now: the worker finishes regardless, and the reply lands in the thread.
 * A connected desk sees the same response shape as before; a disconnected
 * one loses nothing. Without INGEST_WEBHOOK_SECRET (dev) it processes inline
 * with the disconnect risk named in warnings.
 *
 * The response carries the conservation report and the elision list because
 * both are the product, not debug output — "nothing important was silently
 * lost" is only a guarantee if the caller can check it.
 *
 * AUTH: verified Supabase JWT → RLS-scoped client (lib/read-auth.ts). The
 * earlier x-tenant-id header would have been a cross-tenant read of private
 * conversation memory behind a secret that is also shared with Unipile.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const threadId = typeof body?.thread_id === "string" ? body.thread_id : null;
  const message = typeof body?.message === "string" ? body.message : null;
  if (!threadId || !message) {
    return NextResponse.json({ error: "thread_id and message are required" }, { status: 400 });
  }
  // A malformed id reaches Postgres as a cast error and returns a 500 quoting
  // the database; it is a bad request, and it says so.
  if (threadId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    return NextResponse.json({ error: "thread_id must be a uuid" }, { status: 400 });
  }
  // Reject rather than truncate. Every downstream pass (sentence splitting,
  // extraction, the conservation scan) is at best linear in length, and
  // silently cutting the message is precisely the half-cut-data failure the
  // whole design forbids — so an oversized turn is an error, not a trim.
  if (typeof body?.budget_tokens === "number" &&
      (!Number.isFinite(body.budget_tokens) || body.budget_tokens < MIN_BUDGET_TOKENS)) {
    return NextResponse.json({
      error: `budget_tokens must be at least ${MIN_BUDGET_TOKENS}; the system prompt, the ` +
        `profile digest and the declaration of what was dropped are contractual and do not fit below it`,
    }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    return NextResponse.json({
      error: `message is ${message.length} chars, limit ${MAX_MESSAGE_CHARS}. ` +
        `Split it at a semantic boundary — it will not be truncated for you.`,
    }, { status: 413 });
  }

  // Nothing is silently dropped: an oversized unit is named in the response.
  const oversizedRetrieval: string[] = [];
  const retrieved = parseRetrieved(body?.retrieved, oversizedRetrieval);
  const skipReply = body?.skip_reply === true;

  /*
   * THE WORK RUNS DETACHED (2026-07-29, the closed-tab defect).
   *
   * Before this split the sourcing loop and generation ran INSIDE this
   * request — and Vercel terminates the function when the client disconnects,
   * so a desk that closed the thread mid-turn got the ask persisted and the
   * reply never. Now the real work runs in /api/workers/chat-turn, an
   * invocation untethered from this connection: close the tab, the reply
   * still lands in the thread. This route is a thin proxy: it awaits the
   * worker (same response shape as before, so a connected desk sees no
   * change), and if the proxy itself dies the worker finishes regardless.
   *
   * Without the shared secret (a dev convenience) it falls back to inline
   * processing with the disconnect risk named — never silently.
   */
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  const inline = !secret;
  const workerPayload = {
    tenant_id: auth.tenantId,
    thread_id: threadId,
    user_message: message,
    retrieved,
    budget_tokens:
      typeof body?.budget_tokens === "number" && Number.isFinite(body.budget_tokens) &&
      body.budget_tokens >= MIN_BUDGET_TOKENS
        ? Math.floor(body.budget_tokens)
        : undefined,
    skip_reply: skipReply,
  };

  if (!inline) {
    /*
     * X42.18(a): THE TURN IS CHAINED NOW. The proxy's job shrank to one
     * dispatch: fire hop=plan with the 5-second dispatch-confirm doctrine
     * (the X42.14 pattern). An immediate answer means the worker rejected
     * the body — forward it verbatim (it is a validation truth the caller
     * must see). A timeout means the chain is running untethered — 202, and
     * the reply lands in the thread when the chain completes (minutes are
     * fine; silence is not: the turn_marker carries per-hop progress, and a
     * stalled chain renders the stale-marker honesty line). Anything else
     * is "did not run": 502, resubmitting is safe, nothing is in flight.
     *
     * The old 295 s await-and-forward died with the single-invocation turn:
     * a healthy chain outlives any proxy wait by design.
     */
    try {
      const workerUrl = new URL("/api/workers/chat-turn", req.nextUrl.origin);
      const res = await fetch(workerUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret! },
        body: JSON.stringify(workerPayload),
        signal: AbortSignal.timeout(5_000),
      });
      // an answer inside the confirm window is the worker SPEAKING (a 400 —
      // the proxy's own guards make a healthy body unable to produce one,
      // so this is always a truth worth forwarding)
      let json: Record<string, unknown>;
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        return NextResponse.json({
          error: "turn processor failed",
          status: "error",
          note: "the turn processor did not answer validly (platform error) — the turn did not run; resubmitting is safe, nothing is in flight",
        }, { status: 502 });
      }
      if (!res.ok) return NextResponse.json(json, { status: res.status });
      // the worker accepted and answered in time (unusual — hop=plan ran
      // under 5 s, e.g. a budget refusal): forward the truth either way
      return NextResponse.json({
        status: "accepted",
        note: "the turn is processing detached — the reply lands in the thread when ready. Reopen the thread in a moment; nothing needs to be resent.",
        hop: json.hop ?? "plan",
        ...(oversizedRetrieval.length > 0 ? { warnings: [`retrieval not admitted: ${oversizedRetrieval.join("; ")} — split oversized units at a semantic boundary and send the rest in another turn`] } : {}),
      }, { status: 202 });
    } catch (e) {
      // No response at all. A timeout/abort means the worker is very likely
      // RUNNING — that is the only honest "accepted". Anything else (DNS,
      // refused, platform) is "did not run": say so, never 202.
      const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
      if (timeout) {
        return NextResponse.json({
          status: "accepted",
          note: "the turn is processing detached — the reply lands in the thread when ready. Reopen the thread in a moment; nothing needs to be resent.",
          detail: (e as Error).message,
          ...(oversizedRetrieval.length > 0 ? { warnings: [`retrieval not admitted: ${oversizedRetrieval.join("; ")} — split oversized units at a semantic boundary and send the rest in another turn`] } : {}),
        }, { status: 202 });
      }
      return NextResponse.json({
        error: "turn processor unreachable",
        status: "error",
        note: "the turn processor is unreachable — the turn did not run; resubmitting is safe, nothing is in flight",
        detail: (e as Error).message,
      }, { status: 502 });
    }
  }

  try {
    // INLINE FALLBACK (no INGEST_WEBHOOK_SECRET in this environment): today's
    // pre-split behavior, with the disconnect risk named in the warnings.
    const result = await withHeartbeat("chat-turn", () => runTurn(auth.db, {
      tenant_id: auth.tenantId,
      thread_id: threadId,
      user_message: message,
      retrieved,
      budget_tokens: workerPayload.budget_tokens,
      skip_reply: skipReply,
    }), (r) => ({
      processed: 1,
      failed: skipReply ? null : (r.sourcing_degraded || !r.reply ? 1 : 0),
      errors: r.warnings.slice(0, 10),
    }));

    return NextResponse.json({
      status: "ok",
      message_id: result.message.id,
      reply: result.reply
        ? {
            text: result.reply.text,
            cited_ids: result.reply.cited_ids,
            asked: result.reply.asked,
            model_id: result.reply.model_id,
            latency_ms: result.reply.latency_ms,
            unverified_numbers: result.reply.unverified_numbers,
            unit_mismatched_numbers: result.reply.unit_mismatched_numbers,
            nothing_sent: result.reply.nothing_sent,
          }
        : null,
      assistant_message_id: result.assistant_message_id,
      context: {
        assembler_version: result.context.assembler_version,
        budget_tokens: result.context.budget_tokens,
        used_tokens: result.context.used_tokens,
        prompt: result.context.prompt,
        layers: result.context.layers.map((l) => ({
          name: l.name, cap_tokens: l.cap_tokens, used_tokens: l.used_tokens,
          admitted: l.admitted.length, elided: l.elided.length,
        })),
        elisions: result.context.elisions,
      },
      state: {
        constraints: result.state.constraints.length,
        decisions: result.state.decisions.length,
        commitments: result.state.commitments.length,
        open_questions: result.state.open_questions.filter((q) => !q.answered_at).length,
        compacted_through_message_id: result.state.compacted_through_message_id,
      },
      conservation: {
        compactor_version: result.conservation.compactor_version,
        folded: result.conservation.folded_message_ids.length,
        kept_verbatim: result.conservation.kept_verbatim_message_ids.length,
        scope: "user turns",
        unaccounted_tokens: result.conservation.verdicts.flatMap((v) => v.unaccounted).length,
      },
      warnings: [
        ...result.warnings,
        "inline processing (no INGEST_WEBHOOK_SECRET configured): this turn runs INSIDE the request — closing the thread before the answer loses it",
        ...(oversizedRetrieval.length > 0
          ? [`retrieval not admitted: ${oversizedRetrieval.join("; ")} — ` +
             `split oversized units at a semantic boundary and send the rest in another turn`]
          : []),
      ],
    });
  } catch (e) {
    // Refused before any write, and it says so.
    if (e instanceof BudgetTooSmallError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    const message = (e as Error).message;
    // The assembler refuses a budget that cannot hold the contractual layers,
    // and it names the figure it needs. That is the caller's input being wrong,
    // not the server failing.
    if (/context budget \d+ cannot hold/.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
