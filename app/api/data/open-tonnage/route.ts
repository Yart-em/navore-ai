import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

/**
 * GET /api/data/open-tonnage — read API for the UI session (cockpit board).
 *
 * Returns corroborated, decay-scored open tonnage with full honesty metadata:
 * current_score (decayed), n_logical_sources (post common-root dedup),
 * n_evidence (raw rows), last_seen_at. Never a bare number.
 *
 * Auth (SOW §6, replaces the spoofable x-tenant-id header): Supabase JWT →
 * RLS-scoped anon client. Tenant scoping is enforced by the DATABASE
 * (`tenant_id = current_tenant_id()` on evidence_facets, and
 * `open_tonnage_current` is security_invoker per 0009) — not by a query
 * filter this route could forget. The service-role client is not used here.
 */
const LIMIT = 500;

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data, error } = await auth.db
    .from("open_tonnage_current")
    .select("*")
    .order("current_score", { ascending: false })
    // Bounded: every row renders a correction button, so an unbounded board is
    // both a slow render and a very long keyboard journey. The count below says
    // when the view is truncated rather than quietly showing a subset.
    .limit(LIMIT);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // X55.7 — the absorption parity measurement, a NAMED count pair read side
  // by side, never an assumption: evidence-derived opens (open_tonnage_current)
  // against the declared_opens table's rows. The X42.18(d) gate: declared_opens
  // rides the read plane UNTIL evidence-derived opens reach measured parity
  // with the table — this pair is the measurement that tripwires the
  // absorption; parity is declared by this number or not at all. The declared
  // count rides the same RLS-scoped client (0127's tenant_read policy), so the
  // pair is this tenant's own. A failed parity read is named, never silent.
  const [{ count: evidenceOpens, error: evErr }, { count: declaredRows, error: declErr }] = await Promise.all([
    auth.db.from("open_tonnage_current").select("*", { count: "exact", head: true }),
    auth.db.from("declared_opens").select("*", { count: "exact", head: true }),
  ]);
  const parityError = evErr?.message ?? declErr?.message ?? null;

  return NextResponse.json({
    tenant_id: auth.tenantId,
    grain_note: "corroborated private-plane facets; n_logical_sources counts distinct roots after dedup",
    count: data?.length ?? 0,
    truncated: (data?.length ?? 0) >= LIMIT,
    limit: LIMIT,
    rows: data ?? [],
    declared_opens_parity: parityError
      ? { error: `parity read failed (${parityError}) — the absorption gate is UNMEASURED on this read, named not silent` }
      : { evidence_opens: evidenceOpens ?? 0, declared_opens_rows: declaredRows ?? 0 },
  });
}
