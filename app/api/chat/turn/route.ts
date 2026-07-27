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
 * POST /api/chat/turn — persist a user turn and return the ASSEMBLED CONTEXT.
 *
 * This route deliberately stops short of calling a model. Context assembly is
 * the deterministic, auditable half of F14 and it is worth being able to
 * inspect on its own: given this thread and this message, exactly what would
 * the model have seen, what was degraded, and what was dropped. Wiring the
 * generation step on top is additive and does not change anything here.
 *
 * The response carries the conservation report and the elision list because
 * both are the product, not debug output — "nothing important was silently
 * lost" is only a guarantee if the caller can check it.
 *
 * AUTH: verified Supabase JWT → RLS-scoped client (lib/read-auth.ts). The
 * earlier x-tenant-id header would have been a cross-tenant read of private
 * conversation memory behind a secret that is also shared with Unipile; and
 * because this route returns the whole assembled prompt, that is the entire
 * thread's state, artifacts and transcript in one response.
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

  try {
    // X12.6: every turn heartbeats (worker_runs "chat-turn") — the
    // copilot_degraded detector reads the memory-only fallback rate from
    // rows_failed. skip_reply inspection turns are excluded from that count:
    // they produce no reply BY REQUEST, not by ladder failure.
    const skipReply = body?.skip_reply === true;
    const result = await withHeartbeat("chat-turn", () => runTurn(auth.db, {
      tenant_id: auth.tenantId,
      thread_id: threadId,
      user_message: message,
      // Validate rather than cast. An unchecked cast let a non-string `text`
      // render as "[object Object]" and a non-numeric `weight` become NaN,
      // which makes the admission sort — and therefore the whole prompt —
      // non-deterministic.
      retrieved: parseRetrieved(body?.retrieved, oversizedRetrieval),
      // Floored at MIN_BUDGET_TOKENS. Any positive number was accepted, and the
      // assembler refuses (correctly) to build a window too small for the fixed
      // layers plus its elision markers — which surfaced as a 500 for what is
      // plainly a bad request.
      budget_tokens:
        typeof body?.budget_tokens === "number" && Number.isFinite(body.budget_tokens) &&
        body.budget_tokens >= MIN_BUDGET_TOKENS
          ? Math.floor(body.budget_tokens)
          : undefined,
      // Inspect-only mode: returns the window the model WOULD have been given,
      // without spending a generation on it.
      skip_reply: skipReply,
    }), (r) => ({
      processed: 1,
      // X12.6: the degrade count is the memory-only FALLBACK — sourcing
      // degraded OR no reply at all. skip_reply writes null (excluded from
      // the detector's denominator entirely — an inspection run must not
      // read as healthy traffic).
      failed: skipReply ? null : (r.sourcing_degraded || !r.reply ? 1 : 0),
      errors: r.warnings.slice(0, 10),
    }));

    return NextResponse.json({
      status: "ok",
      message_id: result.message.id,
      // THE assistant turn. Null when generation was unavailable — render the
      // assembled state in that case; everything else here is unaffected.
      reply: result.reply
        ? {
            text: result.reply.text,
            cited_ids: result.reply.cited_ids,
            asked: result.reply.asked,
            model_id: result.reply.model_id,
            latency_ms: result.reply.latency_ms,
            // Figures the model stated that were NOT in its context. Non-empty
            // means it invented them; show them as unsourced, never quote onward.
            unverified_numbers: result.reply.unverified_numbers,
            // Figures whose digits ARE in the context but as a different kind of
            // number — a distance quoted as a day rate. Computed and stored, it
            // previously reached the desk only as prose inside `warnings`.
            unit_mismatched_numbers: result.reply.unit_mismatched_numbers,
            // Always true, and it has to REACH the desk to be worth anything.
            // There is no transport in this process, so whatever the prose says,
            // nothing has gone out; every outbound passes the human approval
            // gate in the send path. This replaced a prose detector that was
            // shieldable, noisy and leaky — and a replacement the caller never
            // receives is not a replacement.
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
        // Counted over the DESK's turns only. The assistant's own prose is
        // deliberately not an obligation, so it is neither folded nor pinned —
        // these numbers are per-turn-examined for user turns, not for the batch.
        scope: "user turns",
        unaccounted_tokens: result.conservation.verdicts.flatMap((v) => v.unaccounted).length,
      },
      warnings: [
        ...result.warnings,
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
