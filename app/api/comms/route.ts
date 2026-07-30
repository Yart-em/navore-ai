import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { assembleComms } from "@/lib/comms/assemble";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/comms — the /comms folder (X26): "with whom we communicated, how
 * we communicated, and whether it was actually opened." Company → person →
 * thread; per-message receipt strips; the follow-up queue; the deliverability
 * lane; the wave state line on anything not sent.
 *
 * STRICT plane boundary (X26): outbound content and every receipt are
 * private-plane, own-tenant only — the RLS client scopes every row by policy
 * (the tenant comes from the verified token), and nothing here joins the
 * market plane. Receipts are not market signal and never enter
 * market_contributions; the queue's ordering derives from receipts alone
 * (lib/comms/followup.ts holds the rules, pure and tested; the assembly is
 * lib/comms/assemble.ts, executed in tests with an injected client).
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  try {
    return NextResponse.json(await assembleComms(auth.db, new Date().toISOString()));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
