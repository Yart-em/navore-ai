import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { pool } from "@/lib/concurrency";
import { resolveOperatorLadder } from "@/lib/discovery/operator-ladder";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid(),
  hulls: z.array(z.object({
    imo: z.number().int().positive().nullable(),
    vessel_name: z.string().min(1),
    registry_hint: z.string().nullable().optional(),
  })).min(1).max(50),
});

/** X38: pooled, never serial — each hull is a search + verify round-trip. */
const LADDER_POOL = 8;

/**
 * POST /api/workers/operator-ladder — X40.12 stages 0a/0b/0c: registry
 * add-on first on every hull; a vessel-keyed web query where the registry is
 * silent (re-ask with a second prompt shape before dark); the SPV shape
 * pierced to its manager. Every resolution writes BACK to vessel_ownership
 * with X39.2 provenance (source_tier web_resolution, as_of) — an operator
 * resolved today is free tomorrow. Aggregator domains are rejected in code.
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
  const db = supabaseAdmin();

  try {
    let result: { outcomes: unknown[]; writebacks: number; model_calls: number; errors: string[] } | null = null;
    return await withHeartbeat("operator-ladder", async () => {
      const errors: string[] = [];
      let writebacks = 0;
      let modelCalls = 0;

      const outcome = await pool(parsed.data.hulls, LADDER_POOL, async (hull) => {
        const o = await resolveOperatorLadder(
          { imo: hull.imo, vesselName: hull.vessel_name, registryHint: hull.registry_hint ?? null },
        );
        modelCalls += o.model_calls;
        // the write-back: an operator resolved today is free tomorrow (X39.2
        // provenance — tier + as_of, never a bare name). Three rules:
        //   - a WEB resolution never wears the registry's tier (0061 reserves
        //     registry_confirmed for the vendor add-on by construction)
        //   - an un-pierced SPV shell is never written as the manager (the
        //     manager field is where the humans are — a shell there poisons
        //     every downstream stage)
        //   - the FK needs the vessel stub first (an unseen hull's paid
        //     resolution must not die on the constraint)
        if (o.operator && hull.imo != null) {
          const isShell = o.spv != null && o.status !== "spv_pierced";
          if (isShell) {
            errors.push(`${hull.vessel_name}: SPV shell (${o.operator.name}) NOT written as manager — pierce unresolved`);
          } else {
            const { data: exists } = await db.from("vessels").select("imo").eq("imo", hull.imo).maybeSingle();
            if (!exists) {
              await db.from("vessels").upsert({ imo: hull.imo, name: hull.vessel_name }, { onConflict: "imo", ignoreDuplicates: true });
            }
            const { error } = await db.from("vessel_ownership").upsert({
              imo: hull.imo,
              commercial_manager: o.operator.name,
              ...(o.operator.company_imo != null ? { commercial_manager_imo: o.operator.company_imo } : {}),
              source: o.status === "registry" ? "datalastic_ownership_addon" : "operator_ladder",
              source_tier: o.status === "registry" ? "registry" : "web_resolution",
              // the registry's tier belongs to the vendor add-on; a web
              // resolution wears its own name and never the registry's
              confirmation_tier: o.status === "registry" ? "registry_confirmed" : "web_resolved",
              as_of: new Date().toISOString(),
              fetched_at: new Date().toISOString(),
            }, { onConflict: "imo" });
            if (error) errors.push(`writeback ${hull.imo}: ${error.message}`);
            else writebacks++;
          }
        }
        return { imo: hull.imo, vessel_name: hull.vessel_name, ...o };
      });
      const outcomes = outcome.results.map((r, i) =>
        r.status === "fulfilled" ? r.value : { imo: parsed.data.hulls[i].imo, vessel_name: parsed.data.hulls[i].vessel_name, status: "error", error: String(r.reason).slice(0, 200) });
      const out = { outcomes, writebacks, model_calls: modelCalls, errors };
      result = out;
      await appendAuditLog(db, "worker:operator-ladder", {
        tenant_id: parsed.data.tenant_id,
        hulls: parsed.data.hulls.length,
        resolved: outcomes.filter((o) => (o as { status?: string }).status !== "unresolved" && (o as { status?: string }).status !== "error").length,
        writebacks, model_calls: modelCalls,
      });
      return NextResponse.json(out);
    }, () => ({
      claimed: parsed.data.hulls.length,
      processed: result?.writebacks ?? 0,
      errors: result?.errors ?? [],
    }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
