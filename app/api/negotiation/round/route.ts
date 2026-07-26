import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

/**
 * POST /api/negotiation/round — record one rung of the ladder.
 *
 * This is what makes relationship notes possible. negotiations.ladder_events is
 * jsonb, which is fine for display and useless for statistics; opening premium,
 * concession per round and who-moved-last are computed from these typed rows.
 *
 * Idempotent on (negotiation_id, round_no, moved_by): a retried request is the
 * same rung, not a second concession. Getting that wrong would invent
 * negotiating behaviour that never happened and then feed it back as leverage.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const negotiationId = typeof body?.negotiation_id === "string" ? body.negotiation_id : null;
  const movedBy = typeof body?.moved_by === "string" ? body.moved_by : null;
  const roundNo = typeof body?.round_no === "number" ? body.round_no : null;
  if (!body || !negotiationId || !movedBy || roundNo === null) {
    return NextResponse.json(
      { error: "negotiation_id, round_no and moved_by are required" },
      { status: 400 },
    );
  }
  if (movedBy !== "us" && movedBy !== "counterparty") {
    return NextResponse.json({ error: "moved_by must be us|counterparty" }, { status: 400 });
  }
  if (!Number.isInteger(roundNo) || roundNo < 1) {
    return NextResponse.json({ error: "round_no must be a positive integer" }, { status: 400 });
  }

  try {
    // Ownership check: negotiation_id is caller-supplied and the FK alone would
    // happily attach a rung to another tenant's ladder.
    const { data: negotiation, error: negErr } = await auth.db
      .from("negotiations")
      .select("id, counterparty_id")
      .eq("id", negotiationId)
      .eq("tenant_id", auth.tenantId)
      .maybeSingle();
    if (negErr) return NextResponse.json({ error: negErr.message }, { status: 500 });
    if (!negotiation) {
      return NextResponse.json({ error: "negotiation not found for this tenant" }, { status: 404 });
    }

    const { error } = await auth.db.from("negotiation_rounds").insert({
      tenant_id: auth.tenantId,
      negotiation_id: negotiationId,
      counterparty_id: negotiation.counterparty_id ?? null,
      round_no: roundNo,
      moved_by: movedBy,
      quote_id: typeof body.quote_id === "string" ? body.quote_id : null,
      value: typeof body.value === "number" ? body.value : null,
      unit: typeof body.unit === "string" ? body.unit : null,
      currency: typeof body.currency === "string" ? body.currency : null,
      occurred_at: typeof body.occurred_at === "string" ? body.occurred_at : new Date().toISOString(),
    });

    if (error) {
      if (error.code === "23505") {
        // A retry of the SAME rung is success. A resubmission with a DIFFERENT
        // number is not — silently discarding it while returning 200 leaves the
        // wrong rate in the ladder, and that wrong rate becomes a "measured"
        // concession rate in the relationship notes.
        const { data: existing } = await auth.db
          .from("negotiation_rounds")
          .select("value, unit")
          .eq("tenant_id", auth.tenantId)
          .eq("negotiation_id", negotiationId)
          .eq("round_no", roundNo)
          .eq("moved_by", movedBy)
          .maybeSingle();
        const submitted = typeof body.value === "number" ? body.value : null;
        if (existing && existing.value !== null && submitted !== null &&
            Number(existing.value) !== submitted) {
          return NextResponse.json({
            error:
              `round ${roundNo} (${movedBy}) already recorded at ${existing.value}, and this ` +
              `submission says ${submitted}. Correct the ladder explicitly rather than ` +
              `re-posting — a silently-kept wrong rate becomes a measured concession rate.`,
            recorded_value: existing.value,
            submitted_value: submitted,
          }, { status: 409 });
        }
        return NextResponse.json({ status: "already_recorded", round_no: roundNo });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ status: "recorded", round_no: roundNo }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
