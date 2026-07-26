import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { parseSofDocument, toLaytimeEvents } from "@/lib/pipeline/sof";
import { computeLaytime, LaytimeError } from "@/lib/engine/laytime";
import { appendAuditLog } from "@/lib/audit";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const maxDuration = 90;

const Terms = z.object({
  form: z.enum(["gencon", "synacomex"]),
  basis: z.enum(["shinc", "shex", "shexfs", "satpm", "fhinc", "shex_eiu", "shex_uu"]),
  port_tz: z.string().optional(), // X7.1: IANA zone; the SoF's tz_name fills it when omitted
  port_country: z.string().length(2).optional(), // holidays lane (was silently stripped)
  custom_holidays: z.array(z.string()).optional(),
  rate_mt_day: z.number().positive(),
  turn_time_hours: z.number().nonnegative(),
  nor_tendered_at: z.string(),
  nor_valid_from: z.string().optional(),
  wwd: z.boolean().optional(),
  once_on_demurrage: z.boolean().optional(),
  demurrage_per_day: z.number().nonnegative().optional(),
  despatch_per_day: z.number().nonnegative().optional(),
});

const Body = z.object({
  tenant_id: z.string().uuid(),
  desk_id: z.string().uuid().optional(), // 0032: tenant-validated before stamping
  image_ref: z.string(),
  terms: Terms.optional(),
  cargo_qty_mt: z.number().positive().optional(),
});

/**
 * POST /api/sof/parse — SoF image → two independent vision reads → event
 * timeline (+ optional laytime calc when terms are supplied). The lead-magnet
 * surface: every event links back to its source image region, and two-family
 * disagreements land in the conflict lane for one-tap resolution (each tap
 * becomes a golden case per the eval design).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "tenant_id + image_ref required" }, { status: 400 });
  }

  try {
    const sof = await parseSofDocument(parsed.data.tenant_id, parsed.data.image_ref, { deskId: parsed.data.desk_id });
    let laytime = null;
    if (parsed.data.terms) {
      const qty = parsed.data.cargo_qty_mt ?? sof.cargo_qty_mt;
      if (!qty) {
        return NextResponse.json({ error: "cargo quantity needed for laytime (not read from the SoF)" }, { status: 400 });
      }
      try {
        // X6.1: types the engine cannot compute on are surfaced, never dropped
        const mapped = toLaytimeEvents(sof.confirmed);
        laytime = computeLaytime({
          // X6.4 → X7.1: the SoF's read timezone becomes the port-local calendar
          terms: { ...parsed.data.terms, port_tz: parsed.data.terms.port_tz ?? sof.tz_name ?? undefined },
          cargo_qty_mt: qty,
          events: mapped.events,
        });
        if (mapped.dropped.length) {
          (laytime as unknown as Record<string, unknown>).dropped_events_uncomputed = mapped.dropped;
        }
      } catch (e) {
        if (e instanceof LaytimeError) {
          return NextResponse.json({ sof, laytime_error: { message: e.message, type: e.name } }, { status: 422 });
        }
        throw e;
      }
    }
    return NextResponse.json({ ...sof, laytime });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * POST /api/sof/parse → resolution lane is a separate action: one tap
 * resolves a conflict and becomes a golden case (eval design §2.2).
 */
export async function PATCH(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // zod at the boundary — the golden stream eats whatever this accepts, so
  // unvalidated JSON would poison model selection downstream.
  const PatchBody = z.object({
    document_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    resolutions: z.array(z.object({
      index: z.number().int().nonnegative(), // the golden stream eats this — -3.5 is not a resolution
      chosen: z.enum(["a", "b", "edited"]),
      event: z.record(z.string(), z.unknown()).optional(),
    })),
  });
  const parsed = PatchBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }
  const body = parsed.data;
  const db = supabaseAdmin();
  // Tenant-scoped write: any holder of the shared secret must not overwrite
  // another tenant's document by uuid. And an unknown id is a 404, never an
  // "ok" for a write that landed nowhere (a phantom resolution + a phantom
  // golden case rode exactly that path).
  const { data: updated, error } = await db
    .from("sof_documents")
    .update({ resolutions: body.resolutions })
    .eq("id", body.document_id)
    .eq("tenant_id", body.tenant_id)
    .select("id");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!updated?.length) return NextResponse.json({ error: "sof document not found in this tenant" }, { status: 404 });

  // every OCR conflict tap is a golden case (eval-suite harvesting stream) —
  // idempotent: a client retry after a post-update failure must not duplicate it
  try {
    const { data: set } = await db.from("golden_sets").select("id").eq("task", "sof_ocr").order("version", { ascending: false }).limit(1).maybeSingle();
    if (set) {
      const { data: existingCase } = await db
        .from("golden_cases")
        .select("id")
        .eq("golden_set_id", set.id)
        .eq("task", "sof_ocr")
        .eq("input_ref", body.document_id)
        .limit(1)
        .maybeSingle();
      if (!existingCase) {
        await db.from("golden_cases").insert({
          golden_set_id: set.id,
          task: "sof_ocr",
          stream: "correction",
          input_ref: body.document_id,
          expected: body.resolutions,
          source: "ocr_tap",
          label_quality: { labeled_by: "user", double_labeled: false, iaa_adjudicated: false },
          tenant_id: body.tenant_id,
          added_by: "ocr_conflict_tap",
        });
      }
    }
  } catch { /* golden stream is additive — a missing set never blocks the resolution */ }

  // the human decision that changes claim inputs leaves an audit entry
  await appendAuditLog(db, "sof:resolve", { tenant_id: body.tenant_id, document_id: body.document_id, n_resolutions: body.resolutions.length });

  return NextResponse.json({ status: "ok" });
}
