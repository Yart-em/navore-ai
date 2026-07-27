import { NextRequest, NextResponse } from "next/server";
import { createThread, listThreads } from "@/lib/chat/store";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { resolveActor } from "@/lib/actor";
import { numberParam } from "@/lib/http-query";
import type { ThreadKind } from "@/lib/chat/types";

export const runtime = "nodejs";

const KINDS: ThreadKind[] = ["brief", "negotiation", "matching", "estimate", "voyage", "adhoc"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `linked_refs` convention, stated where it is enforced.
 *
 * It was whatever a caller sent — unvalidated, and documented only as a "…" in
 * 0010's column comment. The P&C hatch then cascades to the rows named here, so
 * a key nobody writes is a row nobody protects, and a malformed id is a claim
 * that silently covers nothing. `evidence_id` and `fixture_id` were added by
 * the cascade with no writer at all; naming them here is what makes them a
 * convention rather than a guess.
 *
 * `vessel_imo` is a number, not a uuid, and is not a P&C target.
 */
const LINKED_UUID_KEYS = [
  "negotiation_id", "cargo_order_id", "fixture_id", "evidence_id", "estimate_id",
] as const;

/** The subset the P&C cascade can reach: exactly what the release worker reads. */
const PRIVATE_CASCADE: [string, string][] = [
  ["negotiation_id", "negotiations"],
  ["fixture_id", "fixtures"],
  ["evidence_id", "evidence"],
];

/**
 * GET /api/chat/threads — the rail.
 *
 * Standing `ui` request: without it the thread list is empty after every reload,
 * so the surface could only ever show the turns from the session in front of it.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const p = req.nextUrl.searchParams;
  // `?limit=` with nothing after it is the parameter NOT being supplied, not a
  // request for zero — see `numberParam`. `?? "50"` fired only on a MISSING key,
  // so an empty value became 0, passed the finite check, and the clamp took it
  // to 1: the rail asked for a list and was handed one thread marked truncated.
  const limit = Math.min(Math.max(Math.floor(numberParam(p.get("limit"), 50)), 1), 200);

  try {
    // Over-fetch by one to KNOW whether more exist. Comparing the returned
    // count against the limit cannot distinguish "exactly a page" from "a page
    // and more", so a tenant with exactly 3 threads asking for 3 was told its
    // list was truncated — and there is no cursor to page with, so the rail
    // reported missing threads that did not exist.
    const rows = await listThreads(auth.db, auth.tenantId, {
      limit: limit + 1,
      includeArchived: p.get("include_archived") === "true",
    });
    const truncated = rows.length > limit;
    const threads = truncated ? rows.slice(0, limit) : rows;
    return NextResponse.json({
      count: threads.length,
      truncated,
      threads,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * POST /api/chat/threads — open a thread (F12: one per vessel/negotiation/job).
 *
 * AUTH: verified Supabase JWT → RLS-scoped client (lib/read-auth.ts).
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const kind = typeof body.kind === "string" ? body.kind : "adhoc";
  if (!KINDS.includes(kind as ThreadKind)) {
    return NextResponse.json({ error: `kind must be one of ${KINDS.join("|")}` }, { status: 400 });
  }

  const deskId = typeof body.desk_id === "string" ? body.desk_id : null;

  // Validated on the way IN. A malformed id here becomes a P&C claim that
  // covers nothing later, and the desk has no way to see that from the
  // response it got at creation time.
  const linkedRefs = (body.linked_refs as Record<string, unknown>) ?? {};
  const badRefs = LINKED_UUID_KEYS.filter(
    (k) => linkedRefs[k] !== undefined && (typeof linkedRefs[k] !== "string" || !UUID_RE.test(linkedRefs[k] as string)),
  );
  if (badRefs.length > 0) {
    return NextResponse.json(
      { error: `linked_refs ${badRefs.join(", ")} must be uuids — a malformed link silently covers nothing when P&C is claimed` },
      { status: 400 },
    );
  }
  // A non-uuid reaches Postgres as a cast error and is returned verbatim in a
  // 500 — the pattern the history route's comment condemns, still live here.
  if (deskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deskId)) {
    return NextResponse.json({ error: "desk_id must be a uuid" }, { status: 400 });
  }

  try {
    // `desk_id` DECIDES WHOSE BOOK THE THREAD READS, so it is checked against
    // the CALLER's desk, not merely against their tenant.
    //
    // The tenant check below came first and stopped the cross-tenant case. It
    // left the within-firm one — which is the case this column exists for.
    // `thread.desk_id` is what `runTurn` passes to `loadProfileDigest`, which
    // renders that desk's Layer-1 material VERBATIM (lanes, cargoes,
    // active_inquiries with stem quantities and laycans), and to
    // `loadSiblingSignals`, which grants Layer 2 gated on THAT desk's opt-in.
    // So a user opening a thread with a colleague's desk id read their book and
    // inherited their sibling permission. 0027 calls Layer 1 "own desk — fully
    // open, quotable verbatim, named"; the Chinese wall this product is sold on
    // sits exactly here.
    //
    // The roster is the authority: `users.desk_id`, set by an admin. A user
    // with no desk on the roster cannot claim one — null is the honest state
    // and it costs them only the profile digest.
    if (deskId) {
      const actor = await resolveActor(auth.db, auth.tenantId);
      if (!actor.rosterId) {
        return NextResponse.json(
          {
            error:
              "desk_id cannot be set on this thread: the acting user is not on this tenant's " +
              "roster, so there is nothing to check the desk against. Ask an admin to add them, " +
              "or create the thread without a desk.",
            reason: actor.reason,
          },
          { status: 403 },
        );
      }
      const { data: me, error: meErr } = await auth.db
        .from("users")
        .select("desk_id")
        .eq("id", actor.rosterId)
        .eq("tenant_id", auth.tenantId)
        .maybeSingle();
      if (meErr) return NextResponse.json({ error: meErr.message }, { status: 500 });
      if (!me || me.desk_id !== deskId) {
        // Deliberately not "that desk belongs to someone else" — the response
        // should not confirm which of this firm's desks exist.
        return NextResponse.json(
          { error: "desk_id must be the acting user's own desk" },
          { status: 403 },
        );
      }
    }

    const thread = await createThread(auth.db, {
      tenant_id: auth.tenantId,
      desk_id: deskId,
      title: typeof body.title === "string" ? body.title : null,
      kind: kind as ThreadKind,
      linked_refs: linkedRefs,
    });
    return NextResponse.json({ status: "created", thread }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * PATCH /api/chat/threads — exercise the P&C hatch (SOW X8.2).
 *
 *   {thread_id, private: true, reason?}
 *
 * The pivot trades confidentiality for liquidity, and this is the one lever a
 * desk keeps: real charter parties carry P&C clauses, and a desk under one
 * cannot legally use the platform unless it can honour the obligation. 0033
 * flags the deal rows the release worker reads; the THREAD is what a desk
 * actually has in front of it, and marking it cascades to those rows.
 *
 * ONE-WAY, deliberately. Un-privating cannot recall what has already released,
 * so an API that offered it would be describing something it cannot do.
 *
 * Timing is the desk's responsibility and the response says so: the flag stops a
 * FUTURE release, it does not retract a past one. Firm negotiation data is on a
 * 3-hour ladder, so "before its embargo" is a real deadline, not a formality.
 */
export async function PATCH(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const threadId = typeof body?.thread_id === "string" ? body.thread_id : null;
  if (!threadId || !UUID_RE.test(threadId)) {
    return NextResponse.json({ error: "thread_id (uuid) is required" }, { status: 400 });
  }
  if (body?.private !== true) {
    return NextResponse.json(
      { error: "only `private: true` is supported — a thread cannot be un-privated, because that would not recall what has already released" },
      { status: 400 },
    );
  }
  // A BLANK REASON IS NO REASON. `.trim()` on "   " yields "", which is a
  // string, so the ternary kept it and `reason ?? …` below then preserved the
  // empty string instead of falling back — the audit entry recorded a P&C claim
  // with its reason field blanked. `||` is correct here precisely because "" is
  // the value being rejected.
  const reason =
    (typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "") || null;

  try {
    // NOT a 401 when the actor cannot be named. The caller already passed
    // `authenticateRead`, which verified the token and deliberately answers an
    // outage with 503 rather than 401 — "an outage must not read as your token
    // is bad". Refusing a P&C claim because the auth service hiccuped would
    // also be the wrong trade: the desk is trying to honour a contractual
    // obligation, and the flag matters more than the name on it. So the claim
    // proceeds and the gap in the record is stated, in the response and in the
    // audit entry.
    const actor = await resolveActor(auth.db, auth.tenantId);
    const actorId = actor.authId;

    // READ FIRST, SO AN ALREADY-PRIVATE THREAD STILL CASCADES.
    //
    // This used to be an `.eq("private", false)` update that returned early on
    // zero rows, which put the cascade loop below out of reach for any thread
    // already marked — while this handler's own note tells the desk "anything
    // linked later inherits nothing automatically, so mark it again after
    // linking". Following that instruction did nothing at all: no row marked,
    // no warning, and a desk believing a contractual P&C obligation was honoured
    // because the API answered 200.
    //
    // The thread flag is one-way and idempotent; the CASCADE is the part that
    // has to be re-runnable, because `linked_refs` grows after the flag is set.
    const { data: existing, error: readErr } = await auth.db
      .from("chat_threads").select("id, kind, private, private_set_at, linked_refs")
      .eq("id", threadId).eq("tenant_id", auth.tenantId).maybeSingle();
    if (readErr) return NextResponse.json({ error: readErr.message }, { status: 500 });
    if (!existing) {
      // Tenant-scoped, so this is a real 404 and not an existence oracle.
      return NextResponse.json({ error: "thread not found for this tenant" }, { status: 404 });
    }

    const alreadyPrivate = existing.private === true;
    /** Set when a concurrent PATCH won the flag between our read and our write. */
    let raced = false;
    let data = existing;
    if (!alreadyPrivate) {
      const { data: updated, error } = await auth.db
        .from("chat_threads")
        .update({
          private: true,
          private_set_at: new Date().toISOString(),
          private_reason: reason,
        })
        .eq("id", threadId).eq("tenant_id", auth.tenantId).eq("private", false)
        .select("id, kind, private, private_set_at, linked_refs")
        .maybeSingle();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      // Zero rows means a concurrent PATCH won the race and set it first. That
      // is the same outcome this request wanted, so it is not a failure — the
      // cascade below still runs, which is the half that is not idempotent by
      // virtue of the flag alone.
      //
      // But the row we already hold is the PRE-update one, and returning it
      // would report `private: false, private_set_at: null` under a
      // `status: "private"` — telling a desk the flag it just set was never set,
      // on exactly the request that raced. Re-read the winner's row instead.
      // `private_set_at` is the timestamp a P&C dispute reads; it is not a field
      // to be approximately right about.
      if (updated) {
        data = updated;
      } else {
        const { data: won } = await auth.db
          .from("chat_threads").select("id, kind, private, private_set_at, linked_refs")
          .eq("id", threadId).eq("tenant_id", auth.tenantId).maybeSingle();
        if (won) data = won;
        raced = true;
      }
    }

    // Delegate each linked deal row through the SAME audited path
    // `/api/market/private` uses. Writing those columns from here without an
    // audit entry would leave two writers disagreeing, and the entry is the
    // part a charterparty dispute actually asks for.
    const linked = (data.linked_refs ?? {}) as Record<string, unknown>;
    // ONLY WHAT THE RELEASE WORKER ACTUALLY READS.
    //
    // `lib/market/release.ts` filters on `private` for `evidence`, `fixtures`
    // and `negotiations` (via negotiation_rounds). `cargo_orders.private` is
    // read nowhere, so flagging it withheld nothing while the response listed
    // it as covered — a checkbox that changes nothing, which this migration's
    // own header calls worse than absent.
    //
    // `evidence` is the source for the tonnage and cargo tiers, and those
    // release IMMEDIATELY on corroboration — the shortest fuse of the whole
    // ladder, and the one that was not being flagged at all.
    const REF_TABLES = PRIVATE_CASCADE;
    const cascaded: string[] = [];
    const cascadeWarnings: string[] = [];
    /** Rows whose contribution had already left. Withheld from here, not recalled. */
    const releasedBefore: string[] = [];
    for (const [key, table] of REF_TABLES) {
      const id = linked[key];
      if (typeof id !== "string") continue;
      if (!UUID_RE.test(id)) {
        cascadeWarnings.push(`linked_refs.${key} is not a uuid — nothing was marked for it`);
        continue;
      }
      // THE UPDATE HAS TO REPORT WHETHER IT APPLIED. A zero-row update is not
      // an error, so a well-formed id that does not exist — or belongs to
      // another tenant — produced a `cascaded_to` entry AND a hash-chained
      // audit record asserting P&C was claimed on a row nothing ever marked.
      // The estimates route in this repo carries this lesson in capitals; it
      // did not travel two files.
      const { data: marked, error: markErr } = await supabaseAdmin()
        .from(table).update({ private: true })
        .eq("id", id).eq("tenant_id", auth.tenantId)
        .select("id");
      if (markErr || !marked || marked.length === 0) {
        cascadeWarnings.push(
          `${table} ${id} was NOT marked private (${markErr ? "write failed" : "no such row for this tenant"}) ` +
          `— mark it directly via /api/market/private`,
        );
        continue;
      }
      cascaded.push(`${table}:${id}`);

      // `already_released`, because the OTHER half of this action records it and
      // a dispute reads both halves together. `market_contributions` is
      // service-role only (0033), so the flag cannot be derived client-side —
      // and a query like `where (tool_call->>'already_released')::boolean =
      // false` returns SQL NULL for a row that omits the key, which silently
      // drops every thread-cascaded claim from exactly the question the entry
      // exists to answer. Two entry shapes for one act is the same defect as two
      // writers for one column.
      //
      // It is also the honest answer to the desk: a row whose contribution has
      // already left is withheld from here on, but the past is not recallable.
      // THE ERROR IS A VALUE, NOT A THROW. This was a try/catch, and supabase-js
      // resolves rather than rejects — so on a failed read `released` was null,
      // `Boolean(null && …)` evaluated to FALSE, the catch never ran and its
      // warning was dead code. The audit entry then recorded
      // `already_released: false`, which is exactly the claim the comment in the
      // catch said must never be faked, written by the branch that was supposed
      // to prevent it. `error` is destructured now, and unknown stays null.
      const { data: released, error: relErr } = await supabaseAdmin()
        .from("market_contributions").select("id")
        .eq("source_table", table).eq("source_id", id).eq("is_released", true).limit(1);
      const alreadyReleased: boolean | null = relErr ? null : Boolean(released && released.length > 0);
      if (relErr) {
        cascadeWarnings.push(
          `${table} ${id}: could not check whether it had already released ` +
          `(${relErr.message}) — the audit entry records that as unknown, not as "nothing left"`,
        );
      }
      if (alreadyReleased) releasedBefore.push(`${table}:${id}`);

      try {
        await appendAuditLog(supabaseAdmin(), "market:private_flag", {
          tenant_id: auth.tenantId,
          // The ACTOR is the whole reason this goes through the audited path
          // rather than a trigger — "when did this desk claim P&C on this
          // fixture" is the question a charterparty dispute asks, and it is not
          // answerable by a tenant id. I had recorded this as blocked on
          // `authenticateRead` not exposing a user id; `/api/market/private`
          // shows it is one call away on the RLS-scoped client.
          actor: actorId,
          actor_unavailable: actorId === null || undefined,
          source_table: table,
          source_id: id,
          private: true,
          // The DESK'S reason, or null — the same field with the same meaning as
          // the sibling entry. It used to substitute "cascaded from thread …",
          // which is not a reason and made a null (the desk gave none) and a
          // synthetic string (the desk gave none, via this route) indis-
          // tinguishable in the record. The provenance it was smuggling belongs
          // in its own field, below.
          reason,
          already_released: alreadyReleased,
          via: "chat_thread",
          via_thread_id: threadId,
        });
      } catch {
        cascadeWarnings.push(`${table} ${id} was marked private but the audit entry failed`);
      }
    }

    return NextResponse.json({
      status: "private",
      // The flag was already set before this request; the CASCADE still ran.
      // Saying so matters, because a desk re-marking after linking a fixture
      // needs to distinguish "nothing to do" from "the new row is now covered".
      already_private: alreadyPrivate || raced,
      thread: data,
      // Named, not implied: the desk should be able to see what its one lever
      // actually reached.
      cascaded_to: cascaded,
      // Withheld from here on, NOT recalled. The same field the row-level route
      // returns, for the same reason: an unqualified "private" would overstate
      // what the flag achieved.
      already_released: releasedBefore,
      ...(cascadeWarnings.length > 0 || actor.reason
        ? { warnings: [...cascadeWarnings, ...(actor.reason ? [actor.reason] : [])] }
        : {}),
      note:
        "This thread and the deal rows it points at will not release to the market plane. " +
        "It does NOT retract anything already released — firm negotiation data is on a " +
        "3-hour ladder and fixtures on 12 hours, so the flag has to precede them. " +
        "The THREAD flag is one-way; an individual row can still be un-marked via " +
        "POST /api/market/private while it is unreleased. Evidence rows reach the " +
        "market on IMMEDIATE release, so a thread whose evidence is not linked here " +
        "is not fully covered — mark those directly." +
        (cascaded.length === 0
          ? " This thread has no linked deal rows yet, and anything linked later inherits " +
            "nothing automatically — PATCH it again after linking, which re-runs the " +
            "cascade over whatever `linked_refs` holds by then."
          : "") +
        (releasedBefore.length > 0
          ? ` ${releasedBefore.length} of these had already contributed a released row — ` +
            "those are withheld from here on, but what other firms already hold cannot be recalled."
          : ""),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
