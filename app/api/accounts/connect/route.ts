import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  createHostedAuthLink,
  isProvider,
  mintConnectNonce,
  UnipileMisconfigured,
  UnipileNotConfigured,
} from "@/lib/unipile-connect";

export const runtime = "nodejs";

/**
 * POST /api/accounts/connect  { provider: "gmail"|"outlook"|"whatsapp"|"telegram" }
 *
 * Returns a Unipile hosted-auth URL for the CALLER'S OWN tenant. The tenant is
 * taken from the verified JWT and sealed into a single-use nonce — never read
 * from the request body, so this endpoint cannot be used to start a connection
 * on someone else's behalf.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "body must be JSON" }, { status: 400 });
  }
  const provider = (body as { provider?: unknown })?.provider;
  if (!isProvider(provider)) {
    return NextResponse.json({ error: "unknown provider" }, { status: 400 });
  }

  /*
   * APP_ORIGIN is REQUIRED, not a fallback.
   *
   * `req.nextUrl.origin` derives from Host / X-Forwarded-Host, which the caller
   * can set. Trusting it lets an authenticated user point `notify_url` at their
   * own server and be handed the nonce, and turns `success_redirect_url` into an
   * open redirect. A missing env var is a deploy-time error; a trusted header is
   * a production hole.
   */
  const origin = process.env.APP_ORIGIN;
  if (!origin) {
    return NextResponse.json(
      { error: "APP_ORIGIN not configured — account connection cannot run" },
      { status: 503 },
    );
  }

  try {
    // Service role: 0029 makes `connect_nonces` unreadable and unwritable to
    // tenant JWTs, which is the whole point of it.
    const state = await mintConnectNonce(supabaseAdmin(), auth.tenantId, provider);
    const link = await createHostedAuthLink({
      provider,
      state,
      notifyUrl: `${origin}/api/accounts/callback`,
      successRedirect: `${origin}/connect?connected=${provider}`,
      failureRedirect: `${origin}/connect?failed=${provider}`,
    });
    return NextResponse.json(link);
  } catch (e) {
    if (e instanceof UnipileNotConfigured || e instanceof UnipileMisconfigured) {
      // Fail closed and name the variable, rather than a generic 500. These are
      // an operator's to fix, and "fetch failed" tells them nothing at all.
      return NextResponse.json({ error: e.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "hosted auth failed" },
      { status: 502 },
    );
  }
}
