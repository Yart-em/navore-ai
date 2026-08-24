import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveStampDeskId } from "@/lib/desk/attribute";
import { assembleClaim, fetchWeatherRecords } from "@/lib/engine/laytime/claim";
import { LaytimeError } from "@/lib/engine/laytime";
import { reconcileReads, type SoFEventWithRegion } from "@/lib/pipeline/sof";
import { buildClaimPdf } from "@/lib/pdf/claim-pdf";
import { ARTIFACT_PORT_BASELINE } from "@/lib/engine/matching/artifact-port-baseline";
import { hasExplicitOffset, interpretInZone } from "@/lib/engine/laytime/tz";

export const runtime = "nodejs";
export const maxDuration = 60;

const Terms = z.object({
  form: z.enum(["gencon", "synacomex"]),
  basis: z.enum(["shinc", "shex", "shexfs", "satpm", "fhinc", "shex_eiu", "shex_uu"]),
  port_tz: z.string().optional(), // X7.1: IANA zone; resolved from the port when omitted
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
  document_id: z.string().uuid().optional(),
  events: z.array(z.object({
    at: z.string(),
    type: z.enum([
      "nor_tendered", "berthed", "commenced", "completed",
      "interruption_start", "interruption_end", "docs_onboard",
      "shifting", "anchored", "anchor_aweigh", "pilot_on", "pilot_off",
      "hoses_connected", "hoses_disconnected", "draft_survey",
      "awaiting_cargo", "awaiting_documents", "awaiting_berth",
      "rain_stop", "other",
    ]),
    note: z.string().nullable().optional(),
    region: z.array(z.number()).length(4).nullable().optional(),
    berth_seq: z.number().nullable().optional(),
  })).optional(),
  terms: Terms,
  cargo_qty_mt: z.number().positive().optional(),
  vessel: z.string().optional(),
  port: z.string().optional(),
  format: z.enum(["json", "pdf"]).default("json"),
});

/**
 * POST /api/engine/laytime/claim — the demurrage claim endgame (SOW F11):
 * SoF document (or explicit events) → laytime → claim where every line links
 * to its SoF image region and, for weather deductions, the marine record.
 * JSON or the branded PDF letter.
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
  const b = parsed.data;

  try {
    let events: SoFEventWithRegion[] = [];
    let vessel = b.vessel ?? null;
    let port = b.port ?? null;
    let cargo = b.cargo_qty_mt ?? null;
    let claimConflicts: import("@/lib/pipeline/sof").SoFConflict[] = [];

    if (b.document_id) {
      const db = supabaseAdmin();
      const { data: doc, error } = await db.from("sof_documents").select("ocr_reads").eq("id", b.document_id).single();
      if (error || !doc) return NextResponse.json({ error: "sof document not found" }, { status: 404 });
      const reads = doc.ocr_reads as { a?: { events?: SoFEventWithRegion[] }; b?: { events?: SoFEventWithRegion[] } };
      const { confirmed, conflicts } = reconcileReads(reads.a?.events ?? [], reads.b?.events ?? []);
      events = confirmed;
      claimConflicts = conflicts;
    } else if (b.events?.length) {
      events = b.events.map((e) => ({ ...e, note: e.note ?? null, region: e.region ?? null, berth_seq: e.berth_seq ?? null }));
    }
    if (!events.length) return NextResponse.json({ error: "no events to build a claim from" }, { status: 400 });
    if (!cargo) return NextResponse.json({ error: "cargo_qty_mt required" }, { status: 400 }); // before any engine call — the 422 was unreachable

    // X7.1: the port's local calendar — from the port table (0038) when the
    // terms don't carry it; a wall basis without any zone is rejected downstream.
    let portTz: string | null = b.terms.port_tz ?? null;
    if (!portTz && port) {
      const { data: portRow } = await supabaseAdmin()
        .from("ports")
        .select("tz_name")
        .or(`unlocode.eq.${port.toUpperCase()},name.ilike.${port.replace(/[%,]/g, "")}`)
        .limit(1)
        .maybeSingle();
      portTz = (portRow?.tz_name as string | null) ?? null;
    }

    // weather corroboration for WWD terms, when the port resolves
    const weather: { interruption: string; records: Awaited<ReturnType<typeof fetchWeatherRecords>> }[] = [];
    if (b.terms.wwd && port) {
      // X55.10: the name→coords answer rides the DEMOTED artifact baseline
      // (the code-alias map), never the live routing artifact — the gazetteer
      // is canonical identity (resolvePlace carries it on the write paths)
      const portRow = ARTIFACT_PORT_BASELINE.find((p) => p.name.toLowerCase() === port.toLowerCase());
      if (portRow) {
        // event times are zone-aware like the engine's money: zone-less parses
        // interpret in the port zone, never server-locally (round-2)
        const eventMs = (at: string): number | null => {
          try {
            return hasExplicitOffset(at) ? Date.parse(at) : portTz ? interpretInZone(at, portTz) : null;
          } catch {
            return null;
          }
        };
        const interruptions = events.filter((e) => e.type === "interruption_start");
        for (const w of interruptions) {
          const wMs = eventMs(w.at);
          if (wMs == null) continue; // additive corroboration skips, never guesses
          const end = events.find((e) => e.type === "interruption_end" && (eventMs(e.at) ?? -Infinity) >= wMs);
          const endMs = end ? eventMs(end.at) : null;
          const records = await fetchWeatherRecords(
            portRow.lat,
            portRow.lon,
            new Date(wMs).toISOString().slice(0, 10),
            new Date(endMs ?? wMs).toISOString().slice(0, 10),
          );
          if (records.length) weather.push({ interruption: w.note ?? "weather interruption", records });
        }
      }
    }

    const claim = assembleClaim({ ...b.terms, port_tz: b.terms.port_tz ?? portTz ?? undefined }, cargo, events, { vessel, port }, weather);
    // X6.3 honesty: reconciliation conflicts ride the claim — a disputed
    // document must never read as a clean one (the disputed lines in a claim
    // are exactly the exotic ones)
    if (b.document_id && claimConflicts.length > 0) {
      (claim as unknown as Record<string, unknown>).conflicts_summary = {
        n: claimConflicts.length,
        kinds: [...new Set(claimConflicts.map((c) => c.kind))],
        note: "built from the CONFIRMED events; unresolved disagreements are listed, never silently discarded",
        conflicts: claimConflicts,
      };
    }

    // F11: every claim persists its calc + audit trail (the claim IS the claim)
    try {
      const db = supabaseAdmin();
      // supabase errors are VALUES, not throws — a catch-only log is
      // unreachable (round-2: persist failure was exactly as silent as round 1)
      const { data: fixtureRow, error: persistError } = await db
        .from("laytime_calcs")
        .insert({
          tenant_id: b.tenant_id,
          desk_id: await resolveStampDeskId(db, b.tenant_id, b.desk_id),
          allowed: `${claim.laytime.allowed_hours} hours`,
          used: `${claim.laytime.used_hours} hours`,
          exceptions: { excluded_hours: claim.laytime.excluded_hours, interruption_hours: claim.laytime.interruption_hours, weather_records: claim.weather_records },
          demurrage: { usd: claim.demurrage_usd, despatch_usd: claim.despatch_usd, hours: claim.laytime.demurrage_hours },
          audit_trail: claim.lines,
        })
        .select("id")
        .single();
      if (persistError) {
        console.error(`[laytime:claim] PERSIST FAILED tenant=${b.tenant_id} doc=${b.document_id ?? "n/a"}: ${persistError.message}`);
      } else if (fixtureRow?.id) {
        (claim as unknown as Record<string, unknown>).calc_id = fixtureRow.id;
      }
    } catch (persistErr) {
      console.error(`[laytime:claim] PERSIST FAILED tenant=${b.tenant_id} doc=${b.document_id ?? "n/a"}:`, persistErr);
    }

    if (b.format === "pdf") {
      const pdf = buildClaimPdf(claim);
      return new NextResponse(Buffer.from(pdf), {
        headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="navore-claim-${b.document_id ?? "laytime"}.pdf"`, "cache-control": "no-store" },
      });
    }
    return NextResponse.json(claim);
  } catch (e) {
    if (e instanceof LaytimeError) {
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
