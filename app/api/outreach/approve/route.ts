import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { handleApprove } from "@/lib/outreach/approve";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * POST /api/outreach/approve — the human gate (SOW F5 draft-first). Approving
 * flips a proposed draft to approved; the actual send is a separate worker
 * step that only ever touches approved rows. The approver is recorded — every
 * outbound message has a named human behind it.
 * X25.3 adds the second terminal action: rejecting, with the same named
 * human, the same audit, and the draft recorded (R2 + messages) rather than
 * discarded.
 *
 * The handler lives in lib/outreach/approve.ts so tests EXECUTE it with an
 * injected client (the unipile-tracking pattern) — a source scan of this file
 * could never see a deleted status guard or a swallowed error.
 */
export async function POST(req: NextRequest) {
  return handleApprove(req, () => supabaseAdmin());
}
