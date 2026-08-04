import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { landReportToVault } from "@/lib/market/vault-writer";

export const runtime = "nodejs";
export const maxDuration = 120;

const Body = z.object({
  tenant_id: z.string().uuid(),
  source: z.string().min(1),                    // Armada | The Freight | desk_whatsapp | …
  text: z.string().min(20),
  received_at: z.string().min(10)
    // ISO shapes ONLY: "03.08.2026" parses as March 8 in Date.parse — a
    // silent month-swap is worse than a clean 400 (verify NEW-2)
    .regex(/^\d{4}-\d{2}-\d{2}/, "must start ISO YYYY-MM-DD")
    .refine((s) => !Number.isNaN(Date.parse(s)), "must be a parseable date"),
  message_id: z.string().uuid().optional(),
  /** desk-originated content only: own_negotiation | own_fixture | refusal —
   *  a report email is NEVER a desk pin by default (X41.3). derived_estimate
   *  requires derived.method + inputs (X41.5 — never a masquerade). */
  source_type_override: z.enum(["own_negotiation", "own_fixture", "refusal", "derived_estimate"]).optional(),
  derived: z.object({ method: z.string().min(1), inputs: z.unknown() }).optional(),
}).refine((b) => b.source_type_override !== "derived_estimate" || b.derived != null, {
  message: "derived_estimate requires derived {method, inputs} — a triangulation never masquerades as an observation (X41.5)",
});

/**
 * POST /api/workers/report-vault — X41: a market report (or a desk's own
 * traffic pasted as text) lands in the coordinate vault: segmentation with
 * the verbatim check, syndication dedup, anchor pins, the K3 contradiction
 * gate, spread relations dated. A text that is not a market report lands
 * nothing (the segmenter says so).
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
    let result: import("@/lib/market/vault-writer").VaultLanding | null = null;
    return await withHeartbeat("report-vault", async () => {
      const out = await landReportToVault(db, parsed.data.tenant_id, parsed.data);
      result = out;
      await appendAuditLog(db, "worker:report-vault", { tenant_id: parsed.data.tenant_id, ...out });
      return NextResponse.json(out);
    }, () => ({ claimed: 1, processed: result?.rows_landed ?? 0, errors: result?.errors ?? [] }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
