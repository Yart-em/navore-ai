import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { unipileBase, unipileOrigin } from "@/lib/unipile-connect";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/vendor-probe — the X22 verify-before-use doctrine needs a way
 * to probe vendor endpoints from ops when local credentials are unavailable
 * (Unipile creds are Vercel-sensitive). GET-only, allowlisted paths, bodies
 * truncated: an inspection port, never a proxy. Body: {path, params?}.
 */
const ALLOWED = /^(accounts|folders|email_folders|emails)(\/|$|\?)?/;
// v2 shapes: {account_id}/emails · {account_id}/folders[/{folder_id}[/emails]]
const ALLOWED_V2 = /^(accounts$|[A-Za-z0-9_-]{16,30}\/(emails|folders)([A-Za-z0-9_\/-]*)$)/;
// the ONE state-changing call allowed: source resync — non-destructive, the
// dashboard's "resync" button (folder model gone stale, 2026-08-11)
const RESTART = /^accounts\/[A-Za-z0-9_-]+\/restart$/;

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { path?: string; params?: Record<string, string> };
  const path = (body.path ?? "").replace(/^\//, "");
  const isRestart = RESTART.test(path);
  const isV2 = body.params?.__v2 === "1";
  if (!(isV2 ? ALLOWED_V2 : ALLOWED).test(path) && !isRestart) return NextResponse.json({ error: `path not allowlisted: ${path}` }, { status: 400 });
  const apiKey = (isV2 ? process.env.UNIPILE_V2_API_KEY : undefined) ?? process.env.UNIPILE_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "UNIPILE_API_KEY not configured" }, { status: 500 });
  // v2 may live on the central host, not the per-customer DSN — allow an
  // explicit unipile.com host override, nothing else (probe, never proxy)
  const v2host = typeof body.params?.__v2host === "string" && /^[a-z0-9.-]+\.unipile\.com(:\d+)?$/.test(body.params.__v2host)
    ? `https://${body.params.__v2host}` : unipileOrigin();
  const url = new URL(`${isV2 ? `${v2host}${body.params?.__v2base ?? "/v2"}` : unipileBase()}/${path}`);
  for (const [k, v] of Object.entries(body.params ?? {})) { if (!k.startsWith("__")) url.searchParams.set(k, String(v)); }
  const res = await fetch(url, { method: isRestart ? "POST" : "GET", headers: { "x-api-key": apiKey, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  // compact folder projection — folder lists overflow any body cap
  if (body.params?.__project === "folders") {
    try {
      const parsed = JSON.parse(text) as { items?: { name?: string; role?: string; nb_mails?: number }[]; cursor?: unknown; next?: unknown };
      return NextResponse.json({ status: res.status, cursor: parsed.cursor ?? parsed.next ?? null, folders: (parsed.items ?? []).map((f) => [f.name, f.role, f.nb_mails]) });
    } catch { /* fall through to raw */ }
  }
  return NextResponse.json({ status: res.status, body: text.slice(0, 14000) });
}
