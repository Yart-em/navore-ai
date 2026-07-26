import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { getThread, loadState, saveStateIfUnchanged, StateConflictError } from "@/lib/chat/store";
import { userSeat } from "@/lib/chat/seat";
import { resolveActor } from "@/lib/actor";
import type { ActingFor, StateItem, ThreadState } from "@/lib/chat/types";

export const runtime = "nodejs";

/**
 * "What I'm carrying" — the memory a thread holds, visible and correctable
 * (SOW F14).
 *
 * GET  /api/chat/memory?thread_id=…   → every obligation, entity and open
 *                                       question, with ids and provenance.
 * POST /api/chat/memory               → retract an item, revive one, or set the
 *                                       seat.
 *
 * CORRECTION IS RETRACTION, NEVER DELETION. The append-only trigger keys on id
 * presence, so an item marked retracted still records what was believed and
 * when; the renderer and the conservation check both skip it. That keeps two
 * things true at once: the desk can say "this is wrong" and have it actually
 * stop influencing answers, and compaction still cannot lose an obligation.
 *
 * Every correction is also written to `corrections`, which is what feeds golden
 * sets — a wrong tap is training data, not just a fix.
 *
 * BOTH handlers verify THREAD OWNERSHIP before touching state. loadState
 * filtering on tenant_id is not sufficient on its own: for a thread this tenant
 * does not own it returns an EMPTY state rather than an error, and the write
 * that follows was then an INSERT carrying the attacker's tenant_id and the
 * victim's thread_id — which satisfies both the RLS with-check and the FK. The
 * victim's own reads (tenant-filtered) would then find nothing, and their next
 * write would collide with the squatting row and fail on the immutability
 * trigger, bricking the thread. An explicit ownership check is the fix.
 */

const RETRACTABLE = ["constraints", "decisions", "commitments", "open_questions"] as const;
type Retractable = (typeof RETRACTABLE)[number];

const SEATS = ["charterer", "owner", "operator"];

/**
 * `broker_for_<party>` was accepted with ANY tail — unbounded length, newlines
 * and all — and the value is persisted and rendered into the `state` header, a
 * neverDrop layer. Self-inflicted per tenant rather than an isolation break, but
 * a header line is not a place to put arbitrary text.
 *
 * Unicode letters, because a counterparty is as likely to be 中远海运 as Cargill;
 * an ASCII-only class rejected every non-Latin party name outright.
 */
const BROKER_FOR_RE = /^broker_for_[\p{L}\p{N}][\p{L}\p{N} _.-]{0,48}$/u;

function isSeat(v: string): v is ActingFor {
  return SEATS.includes(v) || BROKER_FOR_RE.test(v);
}

const visible = (items: StateItem[]) =>
  items.map((i) => ({
    id: i.id,
    slot: i.slot,
    text: i.text,
    source: i.source,
    stated_at: i.stated_at,
    message_id: i.message_id,
    retracted: Boolean(i.retracted_at),
    retracted_at: i.retracted_at ?? null,
    retraction_reason: i.retraction_reason ?? null,
  }));

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const threadId = req.nextUrl.searchParams.get("thread_id");
  if (!threadId) return NextResponse.json({ error: "thread_id is required" }, { status: 400 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    return NextResponse.json({ error: "thread_id must be a uuid" }, { status: 400 });
  }

  try {
    const thread = await getThread(auth.db, auth.tenantId, threadId);
    if (!thread) {
      return NextResponse.json({ error: "thread not found for this tenant" }, { status: 404 });
    }
    const state = await loadState(auth.db, auth.tenantId, threadId);
    return NextResponse.json({
      thread_id: threadId,
      intent: state.intent,
      acting_for: state.acting_for,
      // Provenance travels with the seat so a UI can show "inferred, confirm?"
      // rather than presenting a guess as fact.
      acting_for_provenance: state.acting_for_provenance,
      constraints: visible(state.constraints),
      decisions: visible(state.decisions),
      commitments: visible(state.commitments),
      open_questions: visible(state.open_questions),
      entities: state.entities,
      compacted_through_message_id: state.compacted_through_message_id,
      pinned_message_ids: state.pinned_message_ids,
      note:
        "Retracted items are retained for audit but excluded from the model's window " +
        "and from conservation evidence. Pinned turns are carried verbatim because " +
        "the extractor could not type them.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const threadId = typeof body?.thread_id === "string" ? body.thread_id : null;
  // Validated here as it is on every sibling route: a non-uuid reaches Postgres
  // as a cast error and returns a 500 quoting the database. This was the one
  // handler that did not.
  if (threadId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    return NextResponse.json({ error: "thread_id must be a uuid" }, { status: 400 });
  }
  const action = typeof body?.action === "string" ? body.action : null;
  if (!body || !threadId || !action) {
    return NextResponse.json({ error: "thread_id and action are required" }, { status: 400 });
  }

  try {
    // Ownership first — see the note above on why loadState alone is not enough.
    const thread = await getThread(auth.db, auth.tenantId, threadId);
    if (!thread) {
      return NextResponse.json({ error: "thread not found for this tenant" }, { status: 404 });
    }

    // WHO, not WHICH FIRM. `retracted_by` was the TENANT id — every desk in a
    // brokerage shares one, so "who said this constraint was wrong" was
    // unanswerable for exactly the taps that become golden cases. The sibling
    // thread route argues this in capitals and `resolveActor` makes it one call.
    //
    // Two ids, used differently: `thread_state` is jsonb and wants the truth
    // (the token holder, roster or not), while `corrections.created_by`
    // references `users(id)` and a non-roster id there raises 23503 and takes
    // the insert with it. Never throws — an unnameable actor is a gap in the
    // record, not a reason to refuse a desk's correction.
    const actor = await resolveActor(auth.db, auth.tenantId);

    const state = await loadState(auth.db, auth.tenantId, threadId);
    const readVersion = state.updated_at ?? null;
    let next: ThreadState;
    let auditTarget: string;
    let oldValue: unknown = null;
    let newValue: unknown = null;

    if (action === "retract" || action === "revive") {
      const itemId = typeof body.item_id === "string" ? body.item_id : null;
      if (!itemId) return NextResponse.json({ error: "item_id is required" }, { status: 400 });
      const reason = typeof body.reason === "string" ? body.reason : null;

      let found: StateItem | null = null;
      next = { ...state };
      for (const field of RETRACTABLE) {
        const list = state[field as Retractable] as StateItem[];
        const idx = list.findIndex((i) => i.id === itemId);
        if (idx < 0) continue;
        found = list[idx];
        const updated = [...list];
        updated[idx] = action === "retract"
          ? {
              ...found,
              retracted_at: new Date().toISOString(),
              retracted_by: actor.authId,
              retraction_reason: reason,
            }
          : { ...found, retracted_at: null, retracted_by: null, retraction_reason: null };
        (next as unknown as Record<string, unknown>)[field] = updated;
        break;
      }
      if (!found) {
        return NextResponse.json({ error: `item ${itemId} not found in this thread` }, { status: 404 });
      }
      auditTarget = `thread_state:${threadId}:${itemId}`;
      oldValue = { retracted: Boolean(found.retracted_at), text: found.text };
      newValue = { retracted: action === "retract", reason };
    } else if (action === "set_seat") {
      const seat = typeof body.acting_for === "string" ? body.acting_for : null;
      if (!seat || !isSeat(seat)) {
        return NextResponse.json(
          { error: `acting_for must be ${SEATS.join("|")} or broker_for_<side>` },
          { status: 400 },
        );
      }
      // A stated seat outranks any inference, permanently.
      next = { ...state, acting_for: seat, acting_for_provenance: userSeat(seat) };
      auditTarget = `thread_state:${threadId}:acting_for`;
      oldValue = state.acting_for;
      newValue = seat;
    } else {
      return NextResponse.json({ error: "action must be retract|revive|set_seat" }, { status: 400 });
    }

    // Guarded on the version we read. Two taps racing — say, retracting two
    // different constraints — would otherwise both load, both mutate, and the
    // second write would silently discard the first. A desk that retracts a
    // wrong constraint and watches it reappear will not trust the feature again.
    try {
      await saveStateIfUnchanged(auth.db, auth.tenantId, next, readVersion);
    } catch (e) {
      if (e instanceof StateConflictError) {
        return NextResponse.json(
          { error: e.message, retryable: true },
          { status: 409 },
        );
      }
      throw e;
    }

    // A "this is wrong" tap is evidence, not just an edit — it is what turns
    // into a golden case. Failing to record it must not fail the correction,
    // but it is surfaced rather than swallowed.
    const { error: corrErr } = await auth.db.from("corrections").insert({
      tenant_id: auth.tenantId,
      target_ref: auditTarget,
      field: action,
      old_value: oldValue,
      new_value: newValue,
      source: "ui_tap",
      // The ROSTER id: this column references users(id), so a valid JWT for
      // someone an admin has not added would raise 23503 and lose the tap.
      created_by: actor.rosterId,
    });

    return NextResponse.json({
      status: "ok",
      action,
      ...(corrErr ? { warning: `correction not logged: ${corrErr.message}` } : {}),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
