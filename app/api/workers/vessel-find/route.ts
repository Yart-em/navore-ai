import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runVesselFind, resolveVesselIdentityOnDemand, type OnDemandFind } from "@/lib/pipeline/vessel-find";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/vessel-find — name → IMO registry growth (the X30.4 gap),
 * X55.2: DEMAND-DRIVEN. The hourly cron is dead (Artem, 2026-08-23): the
 * ladder survives as an on-demand instrument, fired only when (a) a hull
 * enters a live order's circle needing an IMO for the fresh fix + statics
 * (the tonnage lane fires `{names}` at fleet assembly), or (b) the desk/loop
 * asks (lane_trigger "vessel-find"). Same-window asks are CACHED: the X35.0
 * 7d/30d backoff is the dedup, not a metronome — a hull re-asked inside the
 * window answers from the alias row with zero vendor/model spend.
 *
 * POST {limit?} — the batch drain over due pending aliases (the desk ask).
 * POST {names: string[]} — the on-demand fire: each name through
 * resolveVesselIdentityOnDemand (claimed atomically, backoff-deduped).
 *
 * Runs AFTER mining and the resolver: everything the mailbox surfaced that the
 * local registry could not match is a pending alias (imo null), and this lane
 * looks each one up against the vendor registry by NAME + DEADWEIGHT, then
 * injects what survives into `vessels` so every later fact about that ship can
 * key on an IMO.
 *
 * Cost: vessel_find bills 1 credit PER VESSEL FOUND. The DWT band is therefore
 * the budget control as well as the accuracy mechanism — "LADY ANNA" alone
 * returns seven ships (7 credits), with the band it returns one. Names already
 * attempted are never re-bought (find_attempted_at), but a VENDOR ERROR leaves
 * the stamp null so an outage is retried rather than recorded as "no such ship".
 */
const ON_DEMAND_NAME_CAP = 50;

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.DATALASTIC_API_KEY) {
    return NextResponse.json(
      { error: "DATALASTIC_API_KEY not configured — vessel_find is the only name-search surface" },
      { status: 500 },
    );
  }

  let limit = 50;
  let names: string[] = [];
  try {
    const body = (await req.json()) as { limit?: unknown; names?: unknown };
    const n = Number(body?.limit);
    if (Number.isInteger(n) && n > 0) limit = Math.min(n, 500);
    if (Array.isArray(body?.names)) {
      // dedupe on the normalized alias BEFORE any spend — two spellings of
      // one hull are one ladder run (the backoff dedup would catch the second
      // only AFTER the first stamped; this catches it before either)
      const seen = new Set<string>();
      for (const raw of body.names) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const key = raw.trim().toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(raw.trim());
        if (names.length >= ON_DEMAND_NAME_CAP) break;
      }
    }
  } catch { /* no body is fine — the default limit applies */ }

  try {
    if (names.length > 0) {
      // X55.2 mode: the on-demand instrument. The backoff dedup rides every
      // name; a same-window re-ask is a cache answer, never a re-bought call.
      const stats = await withHeartbeat("vessel-find", async () => {
        const results = [] as OnDemandFind[];
        for (const name of names) {
          try {
            results.push(await resolveVesselIdentityOnDemand(supabaseAdmin(), name));
          } catch (e) {
            results.push({
              alias: null, state: "queued", imo: null, cache_hit: false,
              credits_spent: 0, model_calls: 0,
              note: `the ask threw — nothing was spent against a thrown read`,
              errors: [(e as Error).message.slice(0, 160)],
            });
          }
        }
        return results;
      }, (rs) => ({
        claimed: rs.length,
        processed: rs.filter((r) => r.state !== "cached").length,
        errors: rs.flatMap((r) => r.errors).slice(0, 10),
      }));
      return NextResponse.json({
        status: "ok",
        mode: "on-demand",
        asked: stats.length,
        results: stats,
        identified: stats.filter((r) => r.state === "identified").length,
        resolved: stats.filter((r) => r.state === "resolved").length,
        cached: stats.filter((r) => r.state === "cached").length,
        queued: stats.filter((r) => r.state === "queued").length,
        refused: stats.filter((r) => r.state === "refused").length,
        credits_spent: stats.reduce((s, r) => s + r.credits_spent, 0),
        model_calls: stats.reduce((s, r) => s + r.model_calls, 0),
        note:
          "X55.2 on-demand: each name ran resolveVesselIdentityOnDemand — the identity plane answers " +
          "(identified), the 7d/30d backoff dedups a same-window re-ask (cached), or the full X35 ladder " +
          "runs once (resolved/queued). The cron is dead; this route IS the instrument.",
      });
    }

    const stats = await withHeartbeat("vessel-find", () => runVesselFind(limit), (s) => ({
      claimed: s.pending, processed: s.merged + s.queued_ambiguous + s.not_found + s.gate_vetoed, errors: s.errors,
    }));
    return NextResponse.json({
      ...stats,
      note:
        "merged rows are name+deadweight corroborated against the vendor registry (±10%) AND confirmed by the " +
        "X35.5 model gate (nothing enters vessels on arithmetic alone; gate_vetoed rows carry the veto reason). " +
        "Empty vendor results climb the ladder: ≤2 constrained rewrites, then Perplexity identity, then /vessel " +
        "in three layers. A miss is a backoff (7d, then 30d — X35.0), never a tombstone. X55.2: no cron — " +
        "this batch mode is the desk's explicit ask; circle entries fire {names}.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET.
 * (Bounty round-1 CRITICAL: the route shipped POST-only — a 405 every hour
 * on the :51 schedule, the entire lane dead while every test was green.)
 *
 * X55.2: the :51 cron is REMOVED — identity resolution is demand-driven now.
 * This handler survives as a manual batch fire (and keeps the route's
 * cron-shape visible: the ops pipeline tab declares vessel-find in
 * UNSCHEDULED_WORKERS, never a worker nobody watches).
 */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.DATALASTIC_API_KEY) {
    return NextResponse.json(
      { error: "DATALASTIC_API_KEY not configured — vessel_find is the only name-search surface" },
      { status: 500 },
    );
  }
  try {
    const stats = await withHeartbeat("vessel-find", () => runVesselFind(50), (s) => ({
      claimed: s.pending, processed: s.merged + s.queued_ambiguous + s.not_found + s.gate_vetoed, errors: s.errors,
    }));
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
