import { NextRequest, NextResponse } from "next/server";
import { authenticateOperator, logOpsView } from "@/lib/ops/auth";
import { keyHealthSnapshot } from "@/lib/vendors/keys";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/ops/keys — X22.3's key registry, LIVE. Per vendor key: configured
 * (never the value), the datasets the system depends on with their
 * verification status, and a free health probe where the vendor offers one.
 * A key silently losing a grant surfaces here and as key_grant_lost in the
 * anomalies cycle — an incident, not a mystery.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const logged = await logOpsView(auth.db, auth.operatorId, { view: "keys", tenantFilter: null });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  try {
    const rows = await keyHealthSnapshot();
    return NextResponse.json({
      keys: rows,
      note: "values are never returned — presence and health only. Scope lines are the X22.1 verification record (docs probed live); 'pending' is a procurement state, not a failure.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
