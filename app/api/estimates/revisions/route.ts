import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import {
  appendRevision, countChain, loadChain, loadRevisionNo, RevisionConflictError,
} from "@/lib/estimates/revisions";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ["ui_card", "api", "worker"];

/** Bounds on a caller-supplied blob, since both the diff and the DB recurse. */
const MAX_BLOB_BYTES = 512_000;
const MAX_BLOB_DEPTH = 12;

/** Most recent revisions returned by GET. */
const MAX_CHAIN = 200;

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
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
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
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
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
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!estimate) {
      return NextResponse.json({ error: "estimate not found for this tenant" }, { status: 404 });
    }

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
    const warnings: string[] = [];
    if (result.teachable.length > 0) {
      const { error: corrErr } = await supabaseAdmin().from("corrections").insert(
        result.teachable.map((e) => ({
          tenant_id: auth.tenantId,
          target_ref: `estimate_revision:${result.revision.id}`,
          field: e.field,
          // `corrections.old_value` / `new_value` are JSONB. Stringifying first
          // would store "620" where 620 belongs, and a consumer comparing
          // numerically would read every correction as a type change.
          old_value: e.from ?? null,
          new_value: e.to ?? null,
          source: `estimate_${e.edit_class}`,
        })),
      );
      if (corrErr) warnings.push(`teachable edits not logged to corrections: ${corrErr.message}`);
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
        : "Unconfirmed: classifications are proposals for the card. Nothing downstream " +
          "consumes them until the desk confirms — and `scenario` edits never do.",
    }, { status: 201 });
  } catch (e) {
    if (e instanceof RevisionConflictError) {
      return NextResponse.json({ error: e.message, retryable: true }, { status: 409 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * PATCH /api/estimates/revisions — retract a misclassification.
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
  const reason = typeof body?.retraction_reason === "string" ? body.retraction_reason.trim() : "";
  if (!revisionId || !UUID_RE.test(revisionId) || reason.length === 0) {
    return NextResponse.json(
      { error: "revision_id (uuid) and a non-empty retraction_reason are required" },
      { status: 400 },
    );
  }

  try {
    // Ownership proved on the caller's own RLS-scoped client before the
    // service-role write, exactly as the append path does.
    const { data: owned, error: ownErr } = await auth.db
      .from("estimate_revisions")
      .select("id, retracted_at")
      .eq("id", revisionId).eq("tenant_id", auth.tenantId).maybeSingle();
    if (ownErr) return NextResponse.json({ error: ownErr.message }, { status: 500 });
    if (!owned) {
      return NextResponse.json({ error: "revision not found for this tenant" }, { status: 404 });
    }
    if (owned.retracted_at) {
      return NextResponse.json({ error: "revision is already retracted" }, { status: 409 });
    }

    // `.is("retracted_at", null)` on the UPDATE, not only in the pre-check.
    //
    // Two concurrent retractions both passed the read above; the second reached
    // the immutability trigger with `old.retracted_at` already set, fell out of
    // the retraction branch, and raised "cannot be modified" — surfacing as a
    // 500 rather than the 409 the pre-check exists to give. `maybeSingle` so
    // losing the race is zero rows, not an error.
    const { data, error } = await supabaseAdmin()
      .from("estimate_revisions")
      .update({ retracted_at: new Date().toISOString(), retraction_reason: reason })
      .eq("id", revisionId).eq("tenant_id", auth.tenantId).is("retracted_at", null)
      .select("*").maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data) {
      return NextResponse.json(
        { error: "revision was retracted by someone else first", retryable: false },
        { status: 409 },
      );
    }

    // What was already taught is withdrawn too, or retraction would only change
    // what the ribbon shows while calibration kept consuming the same rows.
    const { error: corrErr } = await supabaseAdmin()
      .from("corrections").delete()
      .eq("tenant_id", auth.tenantId)
      .eq("target_ref", `estimate_revision:${revisionId}`);

    return NextResponse.json({
      status: "retracted",
      revision: data,
      ...(corrErr
        ? { warnings: [`corrections for this revision were not withdrawn: ${corrErr.message}`] }
        : {}),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
