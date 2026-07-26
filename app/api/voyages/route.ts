import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { routeBetween } from "@/lib/engine/routing";
import { matchPortCode } from "@/lib/engine/matching/candidates";
import { resolveStampDeskId } from "@/lib/desk/attribute";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  tenant_id: z.string().uuid(),
  fixture_id: z.string().uuid(),
  desk_id: z.string().uuid().optional(), // 0032: tenant-validated, never guessed
  thread_ref: z.string().optional(),
});

/** Plan constants for the ETA board — every plan number is an assumption and says so. */
const PLAN = { speedKn: 12, bufferDays: 1, portDaysPerCall: 2 };

/**
 * POST /api/voyages — fixture → voyage (Market-Execution-SOW X5.1): the
 * ongoing-job spine. Legs are routed (routing v1 miles), eta_plan is computed
 * from CP-speed assumptions that are DISCLOSED on the row; the progress
 * worker rewrites eta_forecast from AIS. One active voyage per fixture
 * (0035's partial unique index).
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
  const { tenant_id, fixture_id, desk_id, thread_ref } = parsed.data;
  const db = supabaseAdmin();

  try {
    const { data: fx, error: fxErr } = await db
      .from("fixtures")
      .select("id, tenant_id, imo, detected_vessel, rate, terms, fixed_on")
      .eq("id", fixture_id)
      .eq("tenant_id", tenant_id)
      .maybeSingle();
    if (fxErr) throw new Error(`fixture fetch: ${fxErr.message}`);
    if (!fx) return NextResponse.json({ error: "fixture not found in this tenant" }, { status: 404 });

    const terms = (fx.terms ?? {}) as { load_port?: string; disch_port?: string; laycan_from?: string; laycan_to?: string; text?: string };
    const loadCode = matchPortCode(terms.load_port);
    const dischCode = matchPortCode(terms.disch_port);
    if (!loadCode || !dischCode) {
      return NextResponse.json({
        error: `fixture ports unresolvable (load "${terms.load_port ?? "?"}", disch "${terms.disch_port ?? "?"}") — a voyage needs a routed itinerary`,
      }, { status: 422 });
    }

    const fixedOn = fx.fixed_on ? new Date(`${fx.fixed_on}T00:00:00Z`) : new Date();
    const ladenNm = routeBetween(loadCode, dischCode).distance_nm;
    const ladenDays = ladenNm / (PLAN.speedKn * 24);
    const etaLoad = new Date(fixedOn.getTime() + PLAN.bufferDays * 86_400_000);
    const etaDisch = new Date(etaLoad.getTime() + (PLAN.portDaysPerCall + ladenDays + PLAN.portDaysPerCall) * 86_400_000);

    const legs = [
      { port: terms.load_port ?? loadCode, unlocode: loadCode, purpose: "load", nm: 0, eta_plan: etaLoad.toISOString() },
      { port: terms.disch_port ?? dischCode, unlocode: dischCode, purpose: "disch", nm: Math.round(ladenNm), eta_plan: etaDisch.toISOString() },
    ];
    const cpTerms = {
      rate: fx.rate ?? null,
      load_port: loadCode,
      disch_port: dischCode,
      laycan_from: terms.laycan_from ?? null,
      laycan_to: terms.laycan_to ?? null,
      cargo_qty_mt: null, // fixtures don't carry qty today — projections say hours-only honestly
      speed_kn: null,     // no CP speed parsed yet — the worker uses 12 kn and flags it
      assumed: [`eta_plan at ${PLAN.speedKn} kn + ${PLAN.bufferDays} d buffer + ${PLAN.portDaysPerCall} d/port (assumed)`],
    };

    const { data: voyage, error: vErr } = await db
      .from("voyages")
      .insert({
        tenant_id,
        desk_id: await resolveStampDeskId(db, tenant_id, desk_id), // 0032: tenant-validated, never guessed — the comment now tells the truth
        fixture_id,
        vessel_imo: fx.imo ?? null,
        vessel_name: (fx.detected_vessel as { name?: string } | null)?.name ?? null,
        cp_terms: cpTerms,
        legs,
        status: "fixed",
        thread_ref: thread_ref ?? null,
      })
      .select("id")
      .single();
    if (vErr) {
      if (vErr.code === "23505") {
        return NextResponse.json({ error: "an active voyage already exists for this fixture" }, { status: 409 });
      }
      throw new Error(`voyage insert: ${vErr.message}`);
    }

    await appendAuditLog(db, "voyage:create", { tenant_id, fixture_id, voyage_id: voyage.id });
    return NextResponse.json({ voyage_id: voyage.id, legs, cp_terms: cpTerms });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
