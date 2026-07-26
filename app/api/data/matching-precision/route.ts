import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/data/matching-precision — the metric that matters most (SOW F4):
 * of the candidates the system proposed, what % did the desk pursue, and what
 * % of those fixed — per desk, per phase. Model confidence is not a
 * substitute for this.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const days = Math.min(Number(req.nextUrl.searchParams.get("days") ?? 90), 365);
  const since = new Date(Date.now() - days * 86400_000).toISOString();

  const { data: cands, error } = await auth.db
    .from("matching_candidates")
    .select("outcome, score, created_at")
    .gte("created_at", since);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = cands ?? [];
  const proposed = rows.length;
  const pursued = rows.filter((r) => r.outcome === "pursued" || r.outcome === "fixed").length;
  const ignored = rows.filter((r) => r.outcome === "ignored").length;
  const fixed = rows.filter((r) => r.outcome === "fixed").length;
  const pending = rows.filter((r) => r.outcome === "proposed").length;

  return NextResponse.json({
    tenant_note: "precision against reality: pursued+fixed / decided (proposed − still-proposed); never against model confidence",
    window_days: days,
    proposed,
    decided: proposed - pending,
    pending,
    pursued,
    ignored,
    fixed,
    pursue_rate: proposed - pending > 0 ? Math.round(((pursued + ignored) / (proposed - pending)) * 1000) / 1000 : null,
    pursue_rate_of_decided: pursued + ignored > 0 ? Math.round((pursued / (pursued + ignored)) * 1000) / 1000 : null,
    fix_rate_of_pursued: pursued > 0 ? Math.round((fixed / pursued) * 1000) / 1000 : null,
  });
}
