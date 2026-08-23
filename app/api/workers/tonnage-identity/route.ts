import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { fireWorker } from "@/lib/ops/dispatch";
import {
  runTonnageIdentityBackfill,
  tonnageIdentityChainBody,
  type TonnageIdentityStats,
} from "@/lib/pipeline/tonnage-identity";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/tonnage-identity — X52.2 (X47.D.30): the ONE retroactive pass
 * over the null-imo open_tonnage cohort (19,591 of 19,971 rows at the
 * 2026-08-23 audit — the circular→IMO join that starves X42.22's pool
 * identity-completeness and every typed-column read of the pool). New evidence
 * does not come here: it resolves in the resolve lane's pass 1c at write time.
 *
 * One-off, secret-gated, NO cron (the email-repair / contact-dedup precedent:
 * fired by ops, self-chaining until queue_empty). Deliberately touches NONE of
 * WORKERS/QUEUES/vercel.json — ops-incidents binds that registry to crons.
 *
 * Body: { tenant_id?, dry_run? (DEFAULT TRUE — an apply is an explicit
 * `dry_run: false`), batch_size? (distinct vessel names per hop, default 200,
 * max 500), chain_depth? }.
 *
 * Semantics (lib/pipeline/tonnage-identity.ts owns them):
 *   - the X35 ladder over the local planes: curated alias → exact registry
 *     match + dwt arithmetic → LLM verification rung — never a link below 0.9;
 *   - a resolution stamps evidence.imo, upgrades/converts the alias row, and
 *     writes evidence_facets.imo back (the metric's typed column);
 *   - unresolved names feed the X35 vessel_find queue — never a guess;
 *   - dry_run runs the full ladder (rung 3's model calls included, so the
 *     report names what WOULD link) and writes nothing;
 *   - idempotent: a resolved name's rows carry imo, so a re-run's cohort scan
 *     excludes them — the honest re-run resolves zero;
 *   - deadline_hit / queue_empty are the honesty pair — never both true.
 */

const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  dry_run: z.boolean().optional(),
  batch_size: z.number().int().min(1).max(500).optional(),
  chain_depth: z.number().int().min(0).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  const dryRun = parsed.data.dry_run ?? true;
  const batchSize = parsed.data.batch_size ?? 200;
  const chainDepth = parsed.data.chain_depth ?? 0;

  try {
    const stats = await withHeartbeat("tonnage-identity", async (): Promise<TonnageIdentityStats> => {
      return runTonnageIdentityBackfill(
        { dryRun, batchSize, tenantId: parsed.data.tenant_id },
        supabaseAdmin(),
      );
    }, (s) => ({
      claimed: s.batch_subjects,
      processed: s.resolved_alias + s.resolved_registry + s.resolved_llm,
      failed: s.errors.length ? 1 : 0,
      errors: s.errors.slice(0, 10),
    }));

    // the self-chain (the signature-mine precedent): work remains AND this run
    // moved work AND the depth wall stands. A DRY RUN never chains — one report.
    const next = dryRun ? null : tonnageIdentityChainBody(stats, { tenantId: parsed.data.tenant_id, batchSize }, chainDepth);
    let chained = false;
    if (next) {
      const fire = await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/tonnage-identity", next);
      chained = fire.dispatched; // timeout-confirmed dispatch: the hop runs untethered
    }

    return NextResponse.json({
      status: "ok",
      ...stats,
      chained,
      note: stats.dry_run
        ? "DRY RUN — nothing written (rung 3's model calls DID fire, so resolved_* names what would link). Re-fire with dry_run:false to apply."
        : stats.queue_empty
          ? "cohort drained — the /ops pool_identity metric reads evidence_facets.imo, now filled"
          : chained
            ? "work remains — chained until queue_empty or a stall (a run that moves nothing fires nothing)"
            : "work remains but the chain stopped (nothing moved, or the depth wall) — re-fire when the X35 lane has climbed the queue",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
