import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { handleAccountStatus } from "@/lib/unipile-account-status";

export const runtime = "nodejs";

/**
 * POST /api/webhooks/unipile/account — Unipile's "Account · status update" feed.
 *
 * Answers the question nothing else in the product can: did a broker's mailbox
 * quietly die? An expired Google token looks exactly like a slow week — the only
 * symptom is a traffic counter that stops moving, and nobody watches a number
 * for absence.
 *
 * Deliberately NOT pointed at /api/ingest/unipile: that endpoint turns whatever
 * it receives into a `messages` row, and a status event has no id and no body,
 * so it would write an empty-bodied row that the extraction cron then pays a
 * model call to read.
 *
 * Same auth as ingest, and for the same reason — Unipile's webhook UI accepts a
 * URL and no custom headers, so the token rides in `?t=`.
 */
/*
 * ONE response for every outcome.
 *
 * The route used to answer "unknown account" / "unrecognised status" / a status
 * transition distinguishably, which let a token holder confirm any candidate
 * `provider_account_id` by watching which reply came back — while the comment a
 * few lines down argued that an unknown id must be a no-op *because* the token
 * lives in request logs. The distinctions live in the audit log, where a desk
 * can read them and a stranger cannot.
 */
/*
 * The ACK constant that used to live here moved to lib/unipile-account-status.ts
 * with the handler. It is the single reply every outcome gets, and the reason
 * is above.
 */
export async function POST(req: NextRequest) {
  return handleAccountStatus(req, supabaseAdmin);
}
