import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { handleTracking } from "@/lib/unipile-tracking";

export const runtime = "nodejs";

/**
 * POST /api/webhooks/unipile/tracking — the receipt feed (X25.4): Unipile's
 * "Mail Tracking" webhook AND the messaging webhook's read/delivered events.
 *
 * ⚠ WHAT IT CAN AND CANNOT SEE (X25.5 — the honesty rules, stated where the
 * feature lives because the obvious expectation is broader than the truth):
 * an open is a pixel in a body WE composed — mail tracking
 * only ever describes mail Navore itself sent. Mail a broker sends from
 * their own client is invisible to it, and so is every message we merely read. An open
 * is a pixel fetch, not a human (Gmail/Apple prefetch = false positives;
 * images-blocked = false negatives), no open is never evidence of no read,
 * and message_read can be switched off account-wide — its absence is not
 * evidence either. Chat read/delivered events describe everything sent from
 * the connected account, including what the broker typed on their own phone.
 *
 * The handler is extracted to lib/unipile-tracking.ts so tests execute it
 * with an injected client (the account-status pattern) — a source scan of
 * this file could never see a deleted filter or a swallowed error.
 */
export async function POST(req: NextRequest) {
  return handleTracking(req, () => supabaseAdmin());
}
