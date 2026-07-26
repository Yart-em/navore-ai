import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import {
  ConnectStateInvalid,
  PROVIDER_MAP,
  UnipileNotConfigured,
  buildAccountRow,
  consumeConnectNonce,
  decideBind,
  fetchUnipileAccount,
  isSuccess,
  parseNotify,
} from "@/lib/unipile-connect";

export const runtime = "nodejs";

/**
 * POST /api/accounts/callback — Unipile's notify_url.
 *
 * A PUBLIC endpoint that writes with the service-role key, so it is the most
 * dangerous surface in the feature and everything here is about narrowing what
 * it is willing to believe:
 *
 *   WHO   — from a single-use nonce (0029), minted from the caller's verified
 *           JWT and burned by the database. Never from the body: a route that
 *           trusted `{tenant_id, account_id}` is a cross-tenant write primitive
 *           (SOW D4).
 *   WHAT  — the account id is verified against Unipile's own API before it is
 *           stored. Authorising WHO without WHAT still let a nonce-holder bind
 *           any string, including the literal "unknown" that `lib/unipile.ts`
 *           falls back to for unrecognised payloads — which would have diverted
 *           real inbound traffic into whichever tenant squatted it.
 *   WHOSE — (provider, provider_account_id) is unique GLOBALLY and
 *           `lib/ingest/store.ts` resolves message ownership from it, so a
 *           collision with another tenant's row is a 409, never a reassignment.
 *
 * Error bodies are generic. This endpoint is unauthenticated, and a Postgres
 * message names constraints and columns.
 */

/** Distinguishing "unknown nonce" from "expired nonce" to a stranger is a probe. */
const REJECTED = { error: "not authorised" };

export async function POST(req: NextRequest) {
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    /* Unipile may notify with an empty body; the nonce in the URL still decides */
  }

  const notify = parseNotify(body, req.nextUrl.searchParams.get("state"));
  if (!notify) return NextResponse.json({ error: "no account id" }, { status: 400 });
  if (!notify.state) return NextResponse.json(REJECTED, { status: 401 });

  const db = supabaseAdmin();

  // Burn the nonce FIRST, before any outbound call: an unauthorised caller must
  // not be able to make us issue Unipile requests, and a replay must lose the
  // race at the database rather than at the vendor.
  let tenantId: string;
  let provider: keyof typeof PROVIDER_MAP;
  try {
    const v = await consumeConnectNonce(db, notify.state);
    tenantId = v.tenantId;
    provider = v.provider;
  } catch (e) {
    if (e instanceof ConnectStateInvalid) return NextResponse.json(REJECTED, { status: 401 });
    // A database failure is ours, not the caller's, and must not read as a forgery.
    return NextResponse.json({ error: "connection could not be completed" }, { status: 500 });
  }

  if (!isSuccess(notify.status)) {
    // A failed or abandoned flow must not create an account row.
    return NextResponse.json({ ok: true, connected: false, status: notify.status });
  }

  // WHAT: does Unipile actually know this account, under our API key?
  try {
    if (!(await fetchUnipileAccount(notify.accountId))) {
      await appendAuditLog(db, "channel_account.unknown_account", {
        tenant_id: tenantId,
        provider,
        provider_account_id: notify.accountId,
      }).catch(() => {});
      return NextResponse.json({ error: "unknown account" }, { status: 400 });
    }
  } catch (e) {
    if (e instanceof UnipileNotConfigured) {
      return NextResponse.json({ error: "not configured" }, { status: 503 });
    }
    // Could not check ≠ checked and fine. 502 so Unipile retries; the nonce is
    // already burned, so the retry needs a fresh connection attempt — the safe
    // direction to fail in.
    return NextResponse.json({ error: "account could not be verified" }, { status: 502 });
  }

  const channel = PROVIDER_MAP[provider].channel;

  const bind = async () => {
    // Read on the GLOBAL unique key, not scoped to this tenant: the collision we
    // most need to see is the one with somebody else's row.
    const { data: existing, error: readErr } = await db
      .from("channel_accounts")
      .select("id, tenant_id, status")
      .eq("provider", "unipile")
      .eq("provider_account_id", notify.accountId)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    return { existing: existing ?? null, decision: decideBind(existing ?? null, tenantId) };
  };

  let outcome: { action: string; conflicted: boolean };
  try {
    let { existing, decision } = await bind();

    if (decision.action === "insert") {
      const { error } = await db
        .from("channel_accounts")
        .insert(buildAccountRow(tenantId, provider, notify.accountId));
      if (error && error.code !== "23505") throw new Error(error.message);
      if (error) {
        // Lost an insert race. The winner may be ANOTHER tenant, so re-read and
        // re-decide rather than assuming the row is now ours — assuming it was
        // the bug that reported `connected: true` for a bind that never happened.
        ({ existing, decision } = await bind());
      }
    }

    if (decision.action === "reactivate" && existing) {
      const { error } = await db
        .from("channel_accounts")
        .update({
          status: "active",
          // Rows created before `identity` was written, and rows whose sign-in
          // we now know, get it backfilled — the connection page reads it to
          // tell Gmail from Outlook.
          identity: buildAccountRow(tenantId, provider, notify.accountId).identity,
        })
        .eq("id", existing.id)
        .eq("tenant_id", tenantId); // belt and braces: the id came from a global read
      if (error) throw new Error(error.message);
    }

    outcome = { action: decision.action, conflicted: decision.action === "conflict" };
  } catch {
    return NextResponse.json({ error: "connection could not be completed" }, { status: 500 });
  }

  // The account id is the opaque identifier Unipile gave us, never a credential.
  // Audit failure must not turn a completed bind into a 500 the vendor retries.
  await appendAuditLog(db, `channel_account.${outcome.action}`, {
    tenant_id: tenantId,
    provider,
    channel,
    provider_account_id: notify.accountId,
  }).catch(() => {});

  if (outcome.conflicted) {
    // Deliberately vague: the response must not confirm which other tenant
    // holds the account.
    return NextResponse.json({ error: "account already connected elsewhere" }, { status: 409 });
  }
  return NextResponse.json({ ok: true, connected: true, action: outcome.action });
}
