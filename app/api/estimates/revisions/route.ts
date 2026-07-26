import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import {
  appendRevision, countChain, loadChain, loadRevisionNo, parseRevisionAction,
  RevisionConflictError,
} from "@/lib/estimates/revisions";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { surfaceEstimateError } from "@/lib/estimates/errors";
import { resolveActor } from "@/lib/actor";
import { teachableEdits, type ClassifiedEdit } from "@/lib/estimates/classify";
import type { SupabaseClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ["ui_card", "api", "worker"];

/** Bounds on a caller-supplied blob, since both the diff and the DB recurse. */
const MAX_BLOB_BYTES = 512_000;
const MAX_BLOB_DEPTH = 12;

/** Most recent revisions returned by GET. */
const MAX_CHAIN = 200;

/** A retraction reason is a note, not a document. */
const MAX_REASON_CHARS = 2_000;

/**
 * A Supabase error is a VALUE, not a throw, so `surfaceEstimateError` never saw
 * these. Six call sites returned `error.message` verbatim — two of them the
 * updates that reach the immutability trigger, whose text interpolates the
 * estimate uuid. That is the exact leak the module was written to stop, in the
 * same file it was added to.
 */
function asSurfaced(error: { message: string }): [Record<string, unknown>, { status: number }] {
  const s = surfaceEstimateError(new Error(error.message));
  return [{ error: s.error, ...(s.retryable ? { retryable: true } : {}) }, { status: s.status }];
}

const isPlainBlob = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function depthOf(v: unknown, depth = 0): number {
  if (depth > MAX_BLOB_DEPTH || typeof v !== "object" || v === null) return depth;
  let max = depth;
  for (const child of Object.values(v as Record<string, unknown>)) {
    max = Math.max(max, depthOf(child, depth + 1));
    if (max > MAX_BLOB_DEPTH) return max;
  }
  return max;
}

/**
 * Estimate revisions — the immutable edit chain behind the Estimate Card.
 *
 *   GET  /api/estimates/revisions?estimate_id=…  → the chain, oldest first
 *   POST /api/estimates/revisions                → append one
 *
 * `ui` renders the card and the diff ribbon on these rows; this owns the chain.
 * The engine is consumed read-only — a revision records what the desk changed
 * and what the engine produced, and never recomputes anything itself.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const estimateId = req.nextUrl.searchParams.get("estimate_id");
  if (!estimateId) return NextResponse.json({ error: "estimate_id is required" }, { status: 400 });
  if (!UUID_RE.test(estimateId)) {
    return NextResponse.json({ error: "estimate_id must be a uuid" }, { status: 400 });
  }

  try {
    const { data: estimate, error } = await auth.db
      .from("estimates").select("id").eq("id", estimateId).eq("tenant_id", auth.tenantId).maybeSingle();
    if (error) return NextResponse.json(...asSurfaced(error));
    if (!estimate) {
      return NextResponse.json({ error: "estimate not found for this tenant" }, { status: 404 });
    }

    // Bounded in the QUERY, and it says when it truncated.
    //
    // Keeps the TAIL — the head is what the card renders and the ribbon reads
    // backwards from it — but always carries revision 0 as well, because that
    // is the AI original, and the AI-vs-desk delta is the whole reason the
    // chain is seeded from the estimate in the first place. Dropping it to save
    // rows would discard the most valuable revision in the chain.
    const [total, tail] = await Promise.all([
      countChain(auth.db, auth.tenantId, estimateId),
      loadChain(auth.db, auth.tenantId, estimateId, { last: MAX_CHAIN }),
    ]);
    const truncated = total > tail.length;
    const original = truncated && tail.every((r) => r.revision_no !== 0)
      ? await loadRevisionNo(auth.db, auth.tenantId, estimateId, 0)
      : null;
    const chain = original ? [original, ...tail] : tail;
    return NextResponse.json({
      estimate_id: estimateId,
      count: chain.length,
      total,
      truncated,
      // The ribbon is not contiguous when this is set: revision 0 is present,
      // then a gap, then the tail.
      ...(original ? { gap_after_revision_no: 0 } : {}),
      // The head is what the card renders; everything before it is the ribbon.
      head_revision_no: chain.length > 0 ? chain[chain.length - 1].revision_no : null,
      revisions: chain,
    });
  } catch (e) {
    const surfaced = surfaceEstimateError(e);
    return NextResponse.json(
      { error: surfaced.error, ...(surfaced.retryable ? { retryable: true } : {}) },
      { status: surfaced.status },
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const estimateId = typeof body?.estimate_id === "string" ? body.estimate_id : null;
  const inputs = body?.inputs;
  const outputs = body?.outputs;
  // isPlainBlob, not `typeof === "object"`: an array passed that check, yielding
  // zero edits and storing a list where the card expects a keyed blob.
  if (!body || !estimateId || !isPlainBlob(inputs) || !isPlainBlob(outputs)) {
    return NextResponse.json(
      { error: "estimate_id, inputs and outputs are required (inputs/outputs must be objects)" },
      { status: 400 },
    );
  }
  if (!UUID_RE.test(estimateId)) {
    return NextResponse.json({ error: "estimate_id must be a uuid" }, { status: 400 });
  }
  // The diff and the canonicaliser both recurse. A deeply nested blob from an
  // unvalidated body overflowed the stack and surfaced as an opaque 500.
  const tooDeep = depthOf(inputs) > MAX_BLOB_DEPTH || depthOf(outputs) > MAX_BLOB_DEPTH;
  const tooBig = JSON.stringify({ inputs, outputs }).length > MAX_BLOB_BYTES;
  if (tooDeep || tooBig) {
    return NextResponse.json(
      { error: `inputs/outputs must be under ${MAX_BLOB_BYTES} bytes and ${MAX_BLOB_DEPTH} levels deep` },
      { status: 413 },
    );
  }
  const source = typeof body.source === "string" ? body.source : "ui_card";
  if (!SOURCES.includes(source)) {
    return NextResponse.json({ error: `source must be one of ${SOURCES.join("|")}` }, { status: 400 });
  }
  if (body.based_on_revision_no !== undefined && body.based_on_revision_no !== null &&
      !Number.isSafeInteger(body.based_on_revision_no)) {
    // A string "3" silently degraded to null and disabled the concurrency guard;
    // NaN passed `typeof === "number"` and could never match, so the caller got
    // a permanent 409 they could not act on.
    return NextResponse.json(
      { error: "based_on_revision_no must be an integer" },
      { status: 400 },
    );
  }

  try {
    // Ownership before append. The FK to estimates is validated with RLS
    // bypassed, so it proves existence, not ownership.
    const { data: estimate, error } = await auth.db
      .from("estimates").select("id, engine_version").eq("id", estimateId)
      .eq("tenant_id", auth.tenantId).maybeSingle();
    if (error) return NextResponse.json(...asSurfaced(error));
    if (!estimate) {
      return NextResponse.json({ error: "estimate not found for this tenant" }, { status: 404 });
    }

    // The ROSTER id, not the token id. These columns reference `users(id)` —
    // this tenant's roster, populated only when an admin adds someone — so a
    // valid JWT for a person not on it would raise 23503 and take the whole
    // insert down. They were always null before, and therefore always safe;
    // writing them is what made this reachable.
    const actor = await resolveActor(auth.db, auth.tenantId);
    const actorId = actor.rosterId;

    const scenarioFields = Array.isArray(body.scenario_fields)
      ? (body.scenario_fields as unknown[]).filter((x): x is string => typeof x === "string")
      : [];

    // Confirmation is a separate, explicit act. An unconfirmed classification is
    // a proposal for the card to show, never something calibration consumes —
    // the same rule the fixture detector follows for low-confidence detections.
    const confirmed = body.confirmed === true;

    // The append runs with the SERVICE ROLE because `authenticated` no longer
    // holds DML on this table (0025): the classification is what gives a row its
    // meaning, and it is computed here, so a client that could insert directly
    // could assert any class it liked. Ownership was proved above, against the
    // caller's own RLS-scoped client.
    const result = await appendRevision(supabaseAdmin(), {
      tenant_id: auth.tenantId,
      estimate_id: estimateId,
      inputs: inputs as Record<string, unknown>,
      outputs: outputs as Record<string, unknown>,
      engine_version: typeof body.engine_version === "string"
        ? body.engine_version
        : (estimate.engine_version as string | null) ?? null,
      graph_version: typeof body.graph_version === "string" ? body.graph_version : null,
      source,
      confirmed,
      created_by: actorId,
      // `undefined`, not `null`, when the caller said nothing: the store
      // distinguishes "did not say" (allowed only on a chain this call just
      // seeded) from "said null".
      based_on_revision_no:
        typeof body.based_on_revision_no === "number" ? body.based_on_revision_no : undefined,
      classify: {
        scenarioFields,
        wholeRevisionIsScenario: body.scenario === true,
      },
    });

    // Confirmed edits are written to `corrections` — the table client-profile
    // actually reads. Without this the response advertised that the edits "feed
    // sources, golden sets and per-desk assumption bias" while nothing anywhere
    // consumed estimate_revisions at all.
    //
    // THROUGH THE SAME RPC THE CONFIRM PATH USES (0040), not a bare insert.
    //
    // The insert here was a second statement with no lock and no retraction
    // re-check — the exact race 0040's header describes and closes for PATCH,
    // left open on the path that creates the row. It is a narrow window (a
    // retraction has to name a revision id the caller has not been told yet),
    // but the reason to route it through the RPC is not the width of the
    // window: it is that two code paths were writing one revision's teachable
    // set with different guarantees, and the weaker one silently decided which
    // guarantee applied. The RPC locks the row, refuses a retracted one, and
    // replaces the set rather than appending — so a re-POST cannot double-write.
    const warnings: string[] = [];
    if (result.teachable.length > 0) {
      const { data: written, error: corrErr } = await supabaseAdmin().rpc(
        "confirm_estimate_revision",
        {
          p_tenant: auth.tenantId,
          p_revision: result.revision.id,
          p_actor: actorId,
          // `corrections.old_value` / `new_value` are JSONB. Stringifying first
          // would store "620" where 620 belongs, and a consumer comparing
          // numerically would read every correction as a type change.
          p_corrections: result.teachable.map((e) => ({
            field: e.field,
            old_value: e.from ?? null,
            new_value: e.to ?? null,
            source: `estimate_${e.edit_class}`,
          })),
        },
      );
      const result2 = written as { status?: string; corrections_written?: number } | null;
      const status = result2?.status ?? null;
      const count = result2?.corrections_written ?? null;
      if (corrErr) {
        warnings.push("teachable edits were not logged to corrections");
      } else if (status === "retracted") {
        // Retracted between the insert and here. Saying so is the point: the
        // revision exists, it teaches nothing, and reporting the edits as
        // recorded would be the one claim this must never fake.
        warnings.push(
          "this revision was retracted before its teachable edits were recorded — nothing was logged",
        );
      } else if (status === "not_found") {
        // Unreachable today — the revision was inserted three statements ago —
        // but reported rather than assumed. An unhandled status reads as
        // success, and the one thing this response must not do is claim edits
        // were recorded when the row they attach to could not be found.
        warnings.push(
          "the revision could not be found when its teachable edits were written — nothing was logged",
        );
      } else if (count !== null && count !== result.teachable.length) {
        // The RPC says how many rows it wrote, and it was being discarded.
        // Comparing it costs nothing and is the only check that the record
        // matches what this response is about to claim.
        warnings.push(
          `${result.teachable.length} teachable edit(s) were sent but ${count} were recorded`,
        );
      }
    }

    return NextResponse.json({
      status: "appended",
      revision: result.revision,
      classified: result.classified,
      teachable: result.teachable,
      confirmed,
      ...(warnings.length > 0 ? { warnings } : {}),
      note: confirmed
        ? "Confirmed edits are recorded in `corrections` as a durable, typed record. " +
          "NOTHING CONSUMES THEM YET: the only current reader of that table derives desk " +
          "vocabulary and deliberately excludes these rows, because a seat or basis fix is " +
          "a value change, not terminology — it would teach the desk that \"charterer\" " +
          "means \"owner\". Source scoring and assumption bias are not wired. " +
          "`scenario` and low-confidence edits are excluded from the record entirely."
        : "Unconfirmed: classifications are proposals for the card. Confirm with " +
          "PATCH {revision_id, action:\"confirm\"} — `scenario` and low-confidence edits " +
          "never teach, whatever the desk confirms.",
    }, { status: 201 });
  } catch (e) {
    if (e instanceof RevisionConflictError) {
      return NextResponse.json({ error: e.message, retryable: true }, { status: 409 });
    }
    const surfaced = surfaceEstimateError(e);
    return NextResponse.json(
      { error: surfaced.error, ...(surfaced.retryable ? { retryable: true } : {}) },
      { status: surfaced.status },
    );
  }
}

/**
 * PATCH /api/estimates/revisions — confirm or retract a revision.
 *
 *   {revision_id, action: "confirm"}                        → the desk asserts it
 *   {revision_id, action: "retract", retraction_reason: "…"} → the desk disagrees
 *   {revision_id, retraction_reason: "…"}                    → the same, shorthand
 *
 * `action` is one of those two exactly, or the request is a 400. Anything else
 * used to mean retract, which made a mis-typed confirmation into the one act
 * that cannot be taken back — see `parseRevisionAction`.
 *
 * Two opposite acts on the same row, and both are one-directional: the chain
 * stays append-only, so neither can rewrite an input or a class.
 *
 * The chain is append-only, so a wrong `market_correction` cannot be edited
 * away. Without a retraction it could not be CONTRADICTED either, which made an
 * automated guess permanent and uncontradictable ground truth — the classifier
 * promises a reason "the desk can disagree with", and this is where the
 * disagreement goes. The row stays; what changes is that it no longer teaches.
 */
export async function PATCH(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const revisionId = typeof body?.revision_id === "string" ? body.revision_id : null;
  const reason = typeof body?.retraction_reason === "string"
    ? body.retraction_reason.trim().slice(0, MAX_REASON_CHARS)
    : "";

  // THE UNRECOGNISED ACTION IS NOT A RETRACTION — see `parseRevisionAction`.
  const action = parseRevisionAction(body?.action, reason);

  if (!revisionId || !UUID_RE.test(revisionId)) {
    return NextResponse.json({ error: "revision_id (uuid) is required" }, { status: 400 });
  }
  if (action === null) {
    return NextResponse.json(
      {
        error:
          'action must be "confirm" or "retract" (or supply retraction_reason on its own to retract)',
      },
      { status: 400 },
    );
  }
  if (action === "retract" && reason.length === 0) {
    return NextResponse.json(
      { error: "a non-empty retraction_reason is required to retract" },
      { status: 400 },
    );
  }

  try {
    if (action === "confirm") return await confirmRevision(auth, revisionId);

    // Resolved AFTER validation and after the confirm dispatch: it is two round
    // trips, `confirmRevision` does its own, and a malformed body should not pay
    // for either.
    const actor = await resolveActor(auth.db, auth.tenantId);
    const actorId = actor.rosterId;

    // Ownership proved on the caller's own RLS-scoped client before the
    // service-role write, exactly as the append path does.
    const { data: owned, error: ownErr } = await auth.db
      .from("estimate_revisions")
      .select("id")
      .eq("id", revisionId).eq("tenant_id", auth.tenantId).maybeSingle();
    if (ownErr) return NextResponse.json(...asSurfaced(ownErr));
    if (!owned) {
      return NextResponse.json({ error: "revision not found for this tenant" }, { status: 404 });
    }

    // ONE STATEMENT (0040), for the same reason as the confirm. Setting
    // `retracted_at` and then deleting the corrections separately meant a
    // retraction could be RECORDED while what it retracted kept teaching — the
    // route reported success with a warning. The two halves are one act.
    const { data: result, error } = await supabaseAdmin().rpc("retract_estimate_revision", {
      p_tenant: auth.tenantId,
      p_revision: revisionId,
      p_actor: actorId,
      p_reason: reason,
    });
    if (error) return NextResponse.json(...asSurfaced(error));

    const status = (result as { status?: string } | null)?.status ?? "unknown";
    if (status === "not_found") {
      return NextResponse.json({ error: "revision not found for this tenant" }, { status: 404 });
    }
    if (status === "already_retracted") {
      return NextResponse.json(
        { error: "revision is already retracted", retryable: false },
        { status: 409 },
      );
    }

    return NextResponse.json({
      status: "retracted",
      revision_id: revisionId,
      note:
        "The revision stays in the chain — the history is append-only — but it no longer " +
        "teaches, and the corrections it produced have been withdrawn in the same transaction.",
    });
  } catch (e) {
    const surfaced = surfaceEstimateError(e);
    return NextResponse.json(
      { error: surfaced.error, ...(surfaced.retryable ? { retryable: true } : {}) },
      { status: surfaced.status },
    );
  }
}

/**
 * Confirm a revision — the act `classify.ts` promises and nothing implemented.
 *
 * The classifier proposes; the desk confirms on the card; only then does an edit
 * teach anything. But `confirmed` could only ever be asserted in the SAME
 * request that wrote the revision, which is precisely the unreviewed assertion
 * the split exists to prevent — and after that the row was frozen. So the
 * separation was real in the comments and absent in the code.
 *
 * Idempotent, and it will not confirm a retracted revision: retraction is the
 * desk saying the classification was wrong, and confirming it afterwards would
 * be two contradictory assertions with no ordering between them.
 */
async function confirmRevision(
  auth: { db: SupabaseClient; tenantId: string },
  revisionId: string,
): Promise<NextResponse> {
  const actor = await resolveActor(auth.db, auth.tenantId);
  const actorId = actor.rosterId;

  // Ownership on the caller's OWN RLS-scoped client, before anything
  // service-role touches the row — the same order the append path uses.
  const { data: owned, error: ownErr } = await auth.db
    .from("estimate_revisions")
    .select("id, edited_fields")
    .eq("id", revisionId).eq("tenant_id", auth.tenantId).maybeSingle();
  if (ownErr) return NextResponse.json(...asSurfaced(ownErr));
  if (!owned) {
    return NextResponse.json({ error: "revision not found for this tenant" }, { status: 404 });
  }

  const classified = (Array.isArray(owned.edited_fields) ? owned.edited_fields : []) as ClassifiedEdit[];
  const teachable = teachableEdits(classified, true);

  // ONE STATEMENT (0040). The confirm and the teachable write were three —
  // re-read, count, insert — with no transaction, so a retract landing between
  // them deleted this revision's corrections, the count read zero, and the
  // insert put them back onto a retracted revision. Two rounds narrowed that
  // window and neither closed it; a narrower race is still a race. The RPC
  // locks the row `for update`, so there is no interleaving left to reason
  // about.
  const { data: result, error } = await supabaseAdmin().rpc("confirm_estimate_revision", {
    p_tenant: auth.tenantId,
    p_revision: revisionId,
    p_actor: actorId,
    p_corrections: teachable.map((e) => ({
      field: e.field,
      old_value: e.from ?? null,
      new_value: e.to ?? null,
      source: `estimate_${e.edit_class}`,
    })),
  });
  if (error) return NextResponse.json(...asSurfaced(error));

  const status = (result as { status?: string } | null)?.status ?? "unknown";
  if (status === "not_found") {
    return NextResponse.json({ error: "revision not found for this tenant" }, { status: 404 });
  }
  if (status === "retracted") {
    return NextResponse.json(
      {
        error: "a retracted revision cannot be confirmed — retraction says the classification was wrong",
        retryable: false,
      },
      { status: 409 },
    );
  }

  return NextResponse.json({
    status: status === "already_confirmed" ? "already confirmed" : "confirmed",
    revision_id: revisionId,
    teachable,
    corrections_written: (result as { corrections_written?: number } | null)?.corrections_written ?? 0,
  });
}
