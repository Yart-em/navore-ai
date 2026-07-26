import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { computeLaytime, LaytimeError } from "@/lib/engine/laytime";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveStampDeskId } from "@/lib/desk/attribute";

export const runtime = "nodejs";
export const maxDuration = 30;

const Event = z.object({
  at: z.string(),
  type: z.enum(["nor_tendered", "berthed", "commenced", "completed", "interruption_start", "interruption_end", "docs_onboard"]),
  note: z.string().optional(),
});

const Body = z.object({
  terms: z.object({
    form: z.enum(["gencon", "synacomex"]),
    basis: z.enum(["shinc", "shex", "shexfs", "satpm", "fhinc", "shex_eiu", "shex_uu"]),
    port_tz: z.string().optional(), // X7.1: IANA zone; required for wall bases, rejected otherwise
    rate_mt_day: z.number().positive(),
    turn_time_hours: z.number().nonnegative(),
    nor_tendered_at: z.string(),
    nor_valid_from: z.string().optional(),
    wwd: z.boolean().optional(),
    once_on_demurrage: z.boolean().optional(),
    demurrage_per_day: z.number().nonnegative().optional(),
    despatch_per_day: z.number().nonnegative().optional(),
  }),
  cargo_qty_mt: z.number().positive(),
  events: z.array(Event),
  fixture_id: z.string().uuid().optional(),
  tenant_id: z.string().uuid().optional(),
  desk_id: z.string().uuid().optional(), // 0032: tenant-validated before stamping
});

/**
 * POST /api/engine/laytime — deterministic laytime & demurrage (SOW F11; the
 * free lead-magnet surface). Secret-gated like the other engine endpoints.
 * With fixture_id + tenant_id, the calc is persisted to laytime_calcs with its
 * full audit trail.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }

  try {
    const result = computeLaytime(parsed.data);
    if (parsed.data.fixture_id && parsed.data.tenant_id) {
      const db = supabaseAdmin();
      const { error } = await db.from("laytime_calcs").insert({
        tenant_id: parsed.data.tenant_id,
        desk_id: await resolveStampDeskId(db, parsed.data.tenant_id, parsed.data.desk_id),
        fixture_id: parsed.data.fixture_id,
        allowed: `${result.allowed_hours} hours`,
        used: `${result.used_hours} hours`,
        exceptions: { excluded_hours: result.excluded_hours, interruption_hours: result.interruption_hours },
        demurrage: { usd: result.demurrage_usd, despatch_usd: result.despatch_usd, hours: result.demurrage_hours },
        audit_trail: result.audit,
      });
      if (error) return NextResponse.json({ error: `persist failed: ${error.message}` }, { status: 500 });
    }
    return NextResponse.json({ engine: "laytime-v1", ...result });
  } catch (e) {
    if (e instanceof LaytimeError) {
      // the "unsupported clause → human" lane: loud, typed, never a guess
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
