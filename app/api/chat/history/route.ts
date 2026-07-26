import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { getThread, loadHistory, loadState } from "@/lib/chat/store";
import { numberParam } from "@/lib/http-query";

export const runtime = "nodejs";

/**
 * GET /api/chat/history?thread_id=…&limit=…&after_at=…&after_id=…
 *
 * One thread's transcript, oldest first. Standing `ui` request: without it a
 * thread with persisted messages rendered only the current session's turns.
 *
 * Paged on a (created_at, id) keyset rather than an offset — the transcript is
 * append-only, so an offset pager would re-serve or skip rows as it grows, and
 * a bare `created_at` cursor would drop a message sharing a timestamp with its
 * neighbour (a user turn and its assistant reply written in one transaction do
 * exactly that).
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const p = req.nextUrl.searchParams;
  const threadId = p.get("thread_id");
  if (!threadId) return NextResponse.json({ error: "thread_id is required" }, { status: 400 });
  // A non-uuid reaches Postgres as a cast error and comes back as a 500 quoting
  // the database. It is a malformed request, and it says so.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    return NextResponse.json({ error: "thread_id must be a uuid" }, { status: 400 });
  }

  // Empty string is ABSENT, not a cursor. The paired check used `=== null`
  // while the validation and the cursor construction used truthiness, so
  // `?after_at=&after_id=<uuid>` passed the pairing test, skipped validation,
  // and paged from row 1 again with a `next` set — an endless first page, which
  // is the failure the validation exists to prevent.
  const afterAt = p.get("after_at") || null;
  const afterId = p.get("after_id") || null;
  if ((afterAt === null) !== (afterId === null)) {
    // Half a keyset silently pages from the wrong place; refuse it.
    return NextResponse.json(
      { error: "after_at and after_id must be supplied together" },
      { status: 400 },
    );
  }

  // An empty `?limit=` is the parameter absent, not a request for zero: `??`
  // only fires on a missing key, so `Number("")` was 0, passed the finite check,
  // and `loadHistory` clamped it to 1 — a transcript request answered with one
  // message and `truncated: true`. `loadHistory` still applies the real bounds.
  const limit = Math.floor(numberParam(p.get("limit"), 100));

  try {
    // Ownership before content. loadHistory is tenant-filtered, but an
    // unowned thread would return an empty transcript that reads exactly like
    // an empty thread — a 404 says which one it is.
    const thread = await getThread(auth.db, auth.tenantId, threadId);
    if (!thread) {
      return NextResponse.json({ error: "thread not found for this tenant" }, { status: 404 });
    }

    // Cursor shape is rejected as a 400 here rather than surfacing from the
    // store as a 500 — it is the caller's input, not a server fault.
    if (afterAt && afterId) {
      const okId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(afterId);
      const okAt = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?$/.test(afterAt);
      if (!okId || !okAt) {
        return NextResponse.json(
          { error: "after_at must be an ISO timestamp and after_id a uuid" },
          { status: 400 },
        );
      }
    }

    const [history, state] = await Promise.all([
      loadHistory(auth.db, auth.tenantId, threadId, {
        limit,
        after: afterAt && afterId ? { created_at: afterAt, id: afterId } : null,
      }),
      loadState(auth.db, auth.tenantId, threadId),
    ]);

    return NextResponse.json({
      thread,
      messages: history.messages,
      // Cursor to continue from; null means this is the end of the thread.
      next: history.next,
      truncated: history.truncated,
      // The rail wants to show what the thread is carrying without a second call.
      memory: {
        acting_for: state.acting_for,
        acting_for_provenance: state.acting_for_provenance,
        constraints: state.constraints.filter((c) => !c.retracted_at).length,
        decisions: state.decisions.filter((d) => !d.retracted_at).length,
        commitments: state.commitments.filter((c) => !c.retracted_at).length,
        open_questions: state.open_questions.filter((q) => !q.answered_at && !q.retracted_at).length,
        pinned_message_ids: state.pinned_message_ids.length,
      },
      note:
        "Messages are append-only and ordered oldest-first. `next` is a keyset " +
        "cursor — pass it as after_at/after_id. Full memory detail is at /api/chat/memory.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
