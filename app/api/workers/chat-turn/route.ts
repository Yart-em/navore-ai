import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { recordAuthRejection } from "@/lib/ops/auth-events";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runTurn } from "@/lib/chat/turn";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/chat-turn — the DETACHED turn processor. The client-facing
 * POST /api/chat/turn is a thin proxy over this route: the real work
 * (sourcing loop, generation, persistence) runs HERE, in an invocation that
 * is not tied to the asker's connection. Before this split, closing the tab
 * mid-turn killed the function — the ask was persisted, the reply never was.
 *
 * Auth: server-to-server only (x-ingest-secret). tenant_id arrives from the
 * AUTHENTICATED ask at the proxy, so it is trusted input; the turn store's
 * explicit tenant filters (store.ts) are the isolation boundary here — the
 * RLS client stays at the proxy edge, as runTurn's docstring prescribes for
 * its own callers. X12.6: the "chat-turn" heartbeat lives here, where the
 * work is — the proxy does not heartbeat (it would double-count).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    await recordAuthRejection(supabaseAdmin(), "/api/workers/chat-turn", "bad x-ingest-secret");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const tenantId = typeof body?.tenant_id === "string" ? body.tenant_id : null;
  const threadId = typeof body?.thread_id === "string" ? body.thread_id : null;
  const message = typeof body?.user_message === "string" ? body.user_message : null;
  if (!tenantId || !threadId || !message) {
    return NextResponse.json({ error: "tenant_id, thread_id and user_message are required" }, { status: 400 });
  }
  // the proxy validates its own — but this route is reachable directly with
  // the secret, so the same guards run here (a malformed id is a 400, never
  // a Postgres cast error quoted back at a caller)
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(threadId)) {
    return NextResponse.json({ error: "tenant_id and thread_id must be uuids" }, { status: 400 });
  }
  if (typeof body?.budget_tokens === "number" && (!Number.isFinite(body.budget_tokens) || body.budget_tokens < 256)) {
    return NextResponse.json({ error: "budget_tokens must be at least 256" }, { status: 400 });
  }
  // the proxy's retrieval caps, mirrored: 50 units, 200k chars each, numeric
  // weight — never an [object Object] in the prompt. Drops are NAMED (the
  // proxy names its own; a direct caller gets the same honesty).
  const rawRetrieved = Array.isArray(body?.retrieved) ? (body.retrieved as Record<string, unknown>[]) : [];
  const retrievalDrops: string[] = [];
  if (rawRetrieved.length > 50) retrievalDrops.push(`${rawRetrieved.length - 50} unit(s) past the 50-unit limit`);
  const retrieved = rawRetrieved
    .slice(0, 50)
    .filter((r): r is Record<string, unknown> & { id: string; kind: string; text: string } => {
      const keep = !!r && typeof r.id === "string" && typeof r.kind === "string" && typeof r.text === "string" && r.text.length <= 200_000;
      if (!keep) retrievalDrops.push(typeof r?.id === "string" ? r.id : "(unidentifiable unit)");
      return keep;
    })
    .map((r) => ({ id: r.id, kind: r.kind, text: r.text, weight: typeof r.weight === "number" && Number.isFinite(r.weight) ? r.weight : undefined }));
  const skipReply = body?.skip_reply === true;

  // X20.1: the server-side pending marker. A reloaded client reads this from
  // the thread itself — "answer in progress" is a property of the thread,
  // never of a tab. Cleared in the finally below, success or failure.
  const admin = supabaseAdmin();
  const startedAt = new Date().toISOString();
  const setMarker = async (m: Record<string, unknown>) => {
    const { error } = await admin.from("chat_threads").update({ turn_marker: m }).eq("id", threadId).eq("tenant_id", tenantId);
    if (error) console.warn(`turn_marker write failed: ${error.message}`);
  };
  await setMarker({ status: "running", started_at: startedAt });
  let outcome = "done";

  try {
    const result = await withHeartbeat("chat-turn", () => runTurn(admin, {
      tenant_id: tenantId,
      thread_id: threadId,
      user_message: message,
      retrieved,
      budget_tokens: typeof body?.budget_tokens === "number" && Number.isFinite(body.budget_tokens) && body.budget_tokens >= 256 ? Math.floor(body.budget_tokens) : undefined,
      skip_reply: skipReply,
    }), (r) => ({
      processed: 1,
      failed: skipReply ? null : (r.sourcing_degraded || !r.reply ? 1 : 0),
      errors: r.warnings.slice(0, 10),
    }));

    // the SAME response shape the proxy returned when it processed inline —
    // the client contract is unchanged, only WHERE the work happens moved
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
        ...(retrievalDrops.length > 0 ? [`retrieval not admitted: ${retrievalDrops.join("; ")} — split oversized units at a semantic boundary and send the rest in another turn`] : []),
      ],
    });
  } catch (e) {
    outcome = "failed";
    const message = (e as Error).message;
    // mirror the proxy's own mapping so client-visible status codes survive
    // the hop: bad input is a 400, never a server fault
    if (/^budget_tokens \d+ is below the floor/.test(message) || /context budget \d+ cannot hold/.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    // X20.1: the marker always resolves — a stuck "running" is the stale-failure
    // case the client renders honestly after the 300 s ceiling
    await setMarker({ status: outcome, finished_at: new Date().toISOString() }).catch(() => {});
  }
}
