import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { LeadBody, isFreemail } from "@/lib/leads-validation";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * POST /api/leads — the pricing popup's contact form (static landing at `/`,
 * so this is the page's only door into the product). Unauthenticated by
 * design; abuse control is the honeypot field plus the corporate-email rule,
 * not a secret a static page could never keep.
 */
export async function POST(req: NextRequest) {
  const parsed = LeadBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "plan, name, company, phone (with country code) and a valid email are required" },
      { status: 400 },
    );
  }

  // honeypot filled → bot: pretend success, store nothing
  if (parsed.data.website) {
    return NextResponse.json({ status: "ok" });
  }

  if (isFreemail(parsed.data.email)) {
    return NextResponse.json(
      { error: "corporate email required — we onboard desks, so we need a work address" },
      { status: 400 },
    );
  }

  let db;
  try {
    db = supabaseAdmin();
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "service unavailable" },
      { status: 500 },
    );
  }

  const { website: _honeypot, ...lead } = parsed.data;
  const { error } = await db.from("leads").insert(lead);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ status: "ok" });
}
