import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { composeCp, diffCp, type ClauseRow } from "@/lib/cp/composer";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  counterparty: z.record(z.string(), z.string()).optional(),
});

/**
 * POST /api/cp/compose — recap → filled CP (SOW F11). Deterministic slot-fill
 * from the clause library (tenant rows override library defaults per slot);
 * pass a counterparty proposal for the per-clause diff view. The LLM never
 * writes contract language here — the library does.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "params (object) required", issues: parsed.error.issues.slice(0, 6) }, { status: 400 });
  }
  const { tenant_id, params, counterparty } = parsed.data;
  const db = supabaseAdmin();

  try {
    // library defaults + tenant overrides (tenant rows win per slot)
    const { data, error } = await db
      .from("cp_clauses")
      .select("clause_text, our_position, fallbacks, tenant_id")
      .or(tenant_id ? `tenant_id.is.null,tenant_id.eq.${tenant_id}` : "tenant_id.is.null");
    if (error) throw new Error(`clause fetch: ${error.message}`);

    const bySlot = new Map<string, ClauseRow>();
    for (const row of data ?? []) {
      const slot = row.clause_text as string;
      if (row.tenant_id == null) bySlot.set(slot, { clause_text: slot, our_position: row.our_position as string, fallbacks: (row.fallbacks as string[]) ?? [] });
    }
    for (const row of data ?? []) {
      if (row.tenant_id != null) {
        const slot = row.clause_text as string;
        bySlot.set(slot, { clause_text: slot, our_position: row.our_position as string, fallbacks: (row.fallbacks as string[]) ?? [] });
      }
    }

    const clauses = composeCp([...bySlot.values()], params);
    const unresolved = clauses.filter((c) => c.unresolved_params.length > 0);
    const diff = counterparty ? diffCp(clauses, counterparty) : undefined;

    await appendAuditLog(db, "cp:compose", {
      tenant_id: tenant_id ?? null,
      slots: clauses.length,
      unresolved_slots: unresolved.map((c) => c.slot),
      with_diff: !!diff,
    });

    return NextResponse.json({
      clauses,
      diff,
      unresolved: unresolved.map((c) => ({ slot: c.slot, params: c.unresolved_params })),
      note: unresolved.length
        ? "some parameters unresolved — fill them or the clause prints [placeholders] loudly"
        : "all parameters resolved",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
