import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runVesselFind } from "@/lib/pipeline/vessel-find";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/vessel-find — name → IMO registry growth (the X30.4 gap).
 *
 * Runs AFTER mining and the resolver: everything the mailbox surfaced that the
 * local registry could not match is a pending alias (imo null), and this lane
 * looks each one up against the vendor registry by NAME + DEADWEIGHT, then
 * injects what survives into `vessels` so every later fact about that ship can
 * key on an IMO.
 *
 * Cost: vessel_find bills 1 credit PER VESSEL FOUND. The DWT band is therefore
 * the budget control as well as the accuracy mechanism — "LADY ANNA" alone
 * returns seven ships (7 credits), with the band it returns one. Names already
 * attempted are never re-bought (find_attempted_at), but a VENDOR ERROR leaves
 * the stamp null so an outage is retried rather than recorded as "no such ship".
 *
 * POST {limit?} with the ingest secret.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.DATALASTIC_API_KEY) {
    return NextResponse.json(
      { error: "DATALASTIC_API_KEY not configured — vessel_find is the only name-search surface" },
      { status: 500 },
    );
  }

  let limit = 50;
  try {
    const body = (await req.json()) as { limit?: unknown };
    const n = Number(body?.limit);
    if (Number.isInteger(n) && n > 0) limit = Math.min(n, 500);
  } catch { /* no body is fine — the default limit applies */ }

  try {
    const stats = await withHeartbeat("vessel-find", () => runVesselFind(limit), (s) => ({
      claimed: s.pending, processed: s.merged + s.queued_ambiguous + s.not_found + s.gate_vetoed, errors: s.errors,
    }));
    return NextResponse.json({
      ...stats,
      note:
        "merged rows are name+deadweight corroborated against the vendor registry (±10%) AND confirmed by the " +
        "X35.5 model gate (nothing enters vessels on arithmetic alone; gate_vetoed rows carry the veto reason). " +
        "Empty vendor results climb the ladder: ≤2 constrained rewrites, then Perplexity identity, then /vessel " +
        "in three layers. A miss is a backoff (7d, then 30d — X35.0), never a tombstone.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET.
 * (Bounty round-1 CRITICAL: the route shipped POST-only — a 405 every hour
 * on the :51 schedule, the entire lane dead while every test was green.)
 */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.DATALASTIC_API_KEY) {
    return NextResponse.json(
      { error: "DATALASTIC_API_KEY not configured — vessel_find is the only name-search surface" },
      { status: 500 },
    );
  }
  try {
    const stats = await withHeartbeat("vessel-find", () => runVesselFind(50), (s) => ({
      claimed: s.pending, processed: s.merged + s.queued_ambiguous + s.not_found + s.gate_vetoed, errors: s.errors,
    }));
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
