import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { runCopilotTurn } from "@/lib/negotiation/copilot";
import { MAX_MESSAGE_CHARS } from "@/lib/chat/compaction";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * POST /api/negotiation/quote — the hot path.
 *
 * "Owner quotes 14.5k — respond?" One call: extract the rate and its basis,
 * verify against our engine run and the cell, read the leverage, and return the
 * four priced options. The promise (§3.4) is an OUTCOME before the owner's next
 * message, so `maxDuration` is deliberately short and the extractor has its own
 * tighter budget inside it.
 *
 * What this route does NOT do is send anything. Draft-first is absolute in v1:
 * outbound goes through the outreach approval gate, and this endpoint produces
 * the numbers that gate's draft will cite.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const message = typeof body?.message === "string" ? body.message : null;
  if (!body || !message) {
    return NextResponse.json({ error: "message is required" }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    return NextResponse.json(
      { error: `message is ${message.length} chars, limit ${MAX_MESSAGE_CHARS}` },
      { status: 413 },
    );
  }

  const str = (k: string): string | null => (typeof body[k] === "string" ? (body[k] as string) : null);
  const num = (k: string): number | null =>
    typeof body[k] === "number" && Number.isFinite(body[k]) ? (body[k] as number) : null;

  try {
    // Ownership, as the round route does. RLS blocks cross-tenant READS, but the
    // FK checks that validate negotiation_id / thread_id run with RLS bypassed —
    // so a foreign-but-real id is accepted and writes an orphan stage_outcome,
    // while a nonexistent one errors. That difference is a cross-tenant
    // existence oracle for thread and negotiation ids.
    for (const [field, table] of [
      ["negotiation_id", "negotiations"],
      ["thread_id", "chat_threads"],
      ["counterparty_id", "companies"],
    ] as const) {
      const id = str(field);
      if (!id) continue;
      const { data, error } = await auth.db
        .from(table)
        .select("id")
        .eq("id", id)
        .eq("tenant_id", auth.tenantId)
        .maybeSingle();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data) {
        return NextResponse.json(
          { error: `${field} does not belong to this tenant` },
          { status: 403 },
        );
      }
    }

    const result = await runCopilotTurn(auth.db, {
      tenant_id: auth.tenantId,
      message,
      negotiation_id: str("negotiation_id"),
      thread_id: str("thread_id"),
      source_message_id: str("source_message_id"),
      market_cell_id: num("market_cell_id"),
      estimate_id: str("estimate_id"),
      imo: num("imo"),
      counterparty_id: str("counterparty_id"),
      acting_for: str("acting_for"),
      leverage: {
        alternatives_count: num("alternatives_count"),
        days_to_laycan: num("days_to_laycan"),
        competing_cargoes: num("competing_cargoes"),
        cell_move_1w: num("cell_move_1w"),
      },
    });

    return NextResponse.json({
      status: "ok",
      quote: {
        id: result.quote_id,
        value: result.quote.value,
        unit: result.quote.unit,
        currency: result.quote.currency,
        firmness: result.quote.firmness,
        quoted_by: result.quote.quoted_by,
        basis: result.quote.basis.basis,
        basis_known: result.quote.basis.known,
        basis_gap: result.quote.basis.gap,
        confidence: result.quote.confidence,
      },
      verification: result.verification,
      leverage: result.leverage,
      strategy: result.strategy,
      stage_outcome_ids: result.stage_outcome_ids,
      // Gaps are part of the answer, not diagnostics. A desk acting on these
      // numbers has to see what could not be established.
      gaps: result.gaps,
      timing: { total_ms: result.latency_ms, extraction_ms: result.quote.latency_ms },
      copilot_version: result.copilot_version,
      note: "Draft-first: nothing here has been sent. Outbound passes the outreach approval gate.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
