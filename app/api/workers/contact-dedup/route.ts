import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { dedupeContacts, type ContactDedupStats } from "@/lib/contacts/dedup";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/contact-dedup — X48 species 4(c): the book-wide contact dedup.
 * One-off, secret-gated, NO cron (the email-repair precedent: fired by ops,
 * re-invoked until the response reports dup_email_groups === 0).
 *
 * Body: { tenant_id, dry_run?: boolean (DEFAULT TRUE — an apply is an
 * explicit `dry_run: false`), batch_size? }.
 *
 * Semantics (lib/contacts/dedup.ts owns them):
 *   - same email + at most one name → merge into the survivor: channels
 *     unioned canonical+deduped, richest name/title kept, provenance unioned,
 *     every `references contacts(id)` table repointed by id list, the
 *     contact_merges audit row written BEFORE the loser delete;
 *   - same email + TWO DIFFERENT names → keep BOTH people; the address is
 *     marked `status: 'shared_desk'` on every row (the Eriksen/van Bavel
 *     guard — naive merge-by-email would collapse two real brokers);
 *   - the same email on two DIFFERENT companies → reported and SKIPPED,
 *     never merged across companies (the ~43-row standing cohort);
 *   - dry_run reports everything and writes nothing;
 *   - idempotent: merged groups are gone, guarded groups are settled — a
 *     re-run after a successful apply finds zero groups.
 */

const Body = z.object({
  tenant_id: z.string().uuid(),
  dry_run: z.boolean().optional(),
  batch_size: z.number().int().min(1).max(5000).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  try {
    const result = await withHeartbeat("contact-dedup", async (): Promise<ContactDedupStats> => {
      const db = supabaseAdmin();
      return dedupeContacts(db, parsed.data.tenant_id, {
        dryRun: parsed.data.dry_run ?? true,
        batchSize: parsed.data.batch_size ?? 500,
      });
    }, (s) => ({
      claimed: s.dup_email_groups,
      processed: s.merged + s.named_collisions_guarded,
      failed: s.errors.length ? 1 : 0,
      errors: s.errors.slice(0, 10),
    }));
    return NextResponse.json({
      status: "ok",
      ...result,
      note: result.dry_run
        ? "DRY RUN — nothing written. Re-fire with dry_run:false to apply."
        : "re-invoke until dup_email_groups === 0; cross_company is the standing report (never merged)",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
