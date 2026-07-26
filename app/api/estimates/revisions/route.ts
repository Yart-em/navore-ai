import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { appendRevision, loadChain, RevisionConflictError } from "@/lib/estimates/revisions";
import { teachableEdits } from "@/lib/estimates/classify";

export const runtime = "nodejs";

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

  try {
    const { data: estimate, error } = await auth.db
      .from("estimates").select("id").eq("id", estimateId).eq("tenant_id", auth.tenantId).maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!estimate) {
      return NextResponse.json({ error: "estimate not found for this tenant" }, { status: 404 });
    }

    const chain = await loadChain(auth.db, auth.tenantId, estimateId);
    return NextResponse.json({
      estimate_id: estimateId,
      count: chain.length,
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
  if (!body || !estimateId || typeof inputs !== "object" || inputs === null ||
      typeof outputs !== "object" || outputs === null) {
    return NextResponse.json(
      { error: "estimate_id, inputs and outputs are required" },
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

    const result = await appendRevision(auth.db, {
      tenant_id: auth.tenantId,
      estimate_id: estimateId,
      inputs: inputs as Record<string, unknown>,
      outputs: outputs as Record<string, unknown>,
      engine_version: typeof body.engine_version === "string"
        ? body.engine_version
        : (estimate.engine_version as string | null) ?? null,
      graph_version: typeof body.graph_version === "string" ? body.graph_version : null,
      source: typeof body.source === "string" ? body.source : "ui_card",
      based_on_revision_no:
        typeof body.based_on_revision_no === "number" ? body.based_on_revision_no : null,
      classify: {
        scenarioFields,
        wholeRevisionIsScenario: body.scenario === true,
      },
    });

    // Confirmation is a separate, explicit act. An unconfirmed classification is
    // a proposal for the card to show, never something calibration consumes —
    // the same rule the fixture detector follows for low-confidence detections.
    const confirmed = body.confirmed === true;

    return NextResponse.json({
      status: "appended",
      revision: result.revision,
      classified: result.classified,
      teachable: teachableEdits(result.classified, confirmed),
      confirmed,
      note: confirmed
        ? "Confirmed edits feed sources, golden sets and per-desk assumption bias."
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
