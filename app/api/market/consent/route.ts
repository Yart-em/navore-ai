import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { canManageRoster, type Role } from "@/lib/admin/roles";
import { MARKET_TERMS_VERSION } from "@/lib/market/terms";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * /api/market/consent — X8.1, the participation agreement.
 *
 * "This is a signup gate, not a buried clause" (Market-Execution-SOW X8.1), so
 * the terms this route records are the terms the UI renders: both read
 * `lib/market/terms.ts`, and the accepted VERSION is written into the audit
 * log. A consent record that cannot say which text was on screen is not
 * evidence of anything.
 *
 * The write goes through `supabaseAdmin()` because 0036 revokes tenant DML on
 * `tenants` — deliberately. If a tenant could PATCH its own
 * `market_terms_accepted_at` through PostgREST it could "sign" without ever
 * seeing the agreement, and that record would be indistinguishable from real
 * consent in a later dispute.
 */

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data, error } = await auth.db
    .from("tenants").select("market_terms_accepted_at").maybeSingle();
  if (error) {
    console.error(`[market:consent:GET] tenant=${auth.tenantId}`, error);
    return NextResponse.json({ error: "could not read participation status" }, { status: 500 });
  }

  // The same predicate the RLS gate uses, split so the UI can name the unmet
  // half rather than showing an unexplained empty market.
  const access = await auth.marketAccess();

  return NextResponse.json({
    accepted_at: data?.market_terms_accepted_at ?? null,
    terms_version: MARKET_TERMS_VERSION,
    market_access: access,
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const Body = z.object({
    accept: z.literal(true),
    /** Echoed back by the client so a stale tab cannot accept superseded text.
     *  Consent is to a specific document, not to the idea of a document. */
    terms_version: z.string().min(1),
  });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });

  if (parsed.data.terms_version !== MARKET_TERMS_VERSION) {
    return NextResponse.json(
      {
        error: "the agreement has been updated since this page loaded — reload and read the current version before accepting",
        terms_version: MARKET_TERMS_VERSION,
      },
      { status: 409 },
    );
  }

  // Role from the users table, never from a claim the holder could write.
  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });
  const { data: actor } = await auth.db
    .from("users").select("role").eq("id", userId).maybeSingle();
  if (!actor || !canManageRoster(actor as { role: Role })) {
    return NextResponse.json(
      { error: "an owner of the firm must accept the participation agreement" },
      { status: 403 },
    );
  }

  const db = supabaseAdmin();
  try {
    // Idempotent and NON-overwriting WITHIN a version: the first acceptance of
    // THIS text is the one that counts. A version bump is not a quiet update —
    // consent is to a specific document, and the gate (0039) requires the
    // version on the tenant to match the current one, so a superseded
    // acceptance must be re-recordable (new timestamp + new version + a fresh
    // audit row), never silently grandfathered.
    const { data: existing } = await db
      .from("tenants").select("market_terms_accepted_at, market_terms_version").eq("id", auth.tenantId).maybeSingle();
    if (existing?.market_terms_accepted_at && existing.market_terms_version === MARKET_TERMS_VERSION) {
      return NextResponse.json({
        status: "ok", accepted_at: existing.market_terms_accepted_at, already: true,
      });
    }

    const acceptedAt = new Date().toISOString();
    const { error } = await db
      .from("tenants")
      .update({ market_terms_accepted_at: acceptedAt, market_terms_version: MARKET_TERMS_VERSION })
      .eq("id", auth.tenantId);
    if (error) throw new Error(error.message);

    // Audited even if the append fails: the acceptance is committed, so a 500
    // here would tell an owner they had not signed when they had.
    let audited = true;
    try {
      await appendAuditLog(db, existing?.market_terms_accepted_at ? "market:consent_renewed" : "market:consent_accepted", {
        tenant_id: auth.tenantId, actor: userId,
        terms_version: MARKET_TERMS_VERSION, accepted_at: acceptedAt,
        previous_version: existing?.market_terms_version ?? null,
      });
    } catch (auditErr) {
      audited = false;
      console.error(`[market:consent] AUDIT APPEND FAILED tenant=${auth.tenantId}`, auditErr);
    }

    return NextResponse.json({ status: "ok", accepted_at: acceptedAt, audited, renewed: !!existing?.market_terms_accepted_at });
  } catch (e) {
    console.error(`[market:consent] tenant=${auth.tenantId}`, e);
    return NextResponse.json({ error: "acceptance could not be recorded — it has been logged for support" }, { status: 500 });
  }
}
