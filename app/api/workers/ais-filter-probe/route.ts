import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { recordAuthRejection } from "@/lib/ops/auth-events";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { DatalasticProvider } from "@/lib/ais/provider";
import { judgeProbe } from "@/lib/ais/vendor-filters";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * /api/workers/ais-filter-probe — the X14.1 vendor-filter ADOPTION CHECK.
 * Pulls one anchor twice (unfiltered, then with the candidate param) and
 * judges the vendor's filter against the client-side dry-cargo boundary.
 * Costs two pulls of the circle — named, on-demand, never a cron. A PASS is
 * the only thing allowed to add an entry to VERIFIED_VENDOR_PARAMS.
 *
 * POST {lat, lon, radius?, param, value} with the ingest secret.
 * param ∈ type | type_specific | exclude | nav_status.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    await recordAuthRejection(supabaseAdmin(), "/api/workers/ais-filter-probe", "bad x-ingest-secret");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: { lat?: unknown; lon?: unknown; radius?: unknown; param?: unknown; value?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON body required: {lat, lon, radius?, param, value}" }, { status: 400 });
  }
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  const radius = Math.min(Math.max(Number(body.radius) || 50, 1), 50);
  const param = String(body.param ?? "");
  const value = String(body.value ?? "");
  if (!isFinite(lat) || !isFinite(lon)) {
    return NextResponse.json({ error: "lat and lon are required numbers" }, { status: 400 });
  }
  if (!["type", "type_specific", "exclude", "nav_status"].includes(param) || !value) {
    return NextResponse.json({ error: "param must be type | type_specific | exclude | nav_status, with a value" }, { status: 400 });
  }
  if (param === "nav_status" && !/^\d+$/.test(value)) {
    return NextResponse.json({ error: "nav_status is an INTEGER per the vendor docs — anything else 400s at their end" }, { status: 400 });
  }

  const provider = new DatalasticProvider();
  const anchor = { key: `probe@${lat},${lon}r${radius}`, basin: "probe", lat, lon, radiusNm: radius };
  try {
    // the two pulls, same circle, back to back — the ONLY comparison that
    // proves anything about the vendor's filter behavior
    const unfiltered = await provider.areaSweep(anchor);
    const filtered = await provider.areaSweep(anchor, { vendorParams: { [param]: value } });
    // Policy INVERTED after the bounty: only per-row drops are tolerated —
    // EVERY other error entry (fetch failures, truncations, vendor errors)
    // makes the verdict a fiction, so it refuses. Enumerating structural
    // shapes instead let a `fetch failed` reach a false PASS, invisible.
    const allErrors = [...unfiltered.errors, ...filtered.errors];
    const rowDrops = allErrors.filter((e) => /a row without/.test(e)).length;
    const structural = allErrors.filter((e) => !/a row without/.test(e));
    if (structural.length) {
      return NextResponse.json({ status: "error", errors: structural, row_drops_tolerated: rowDrops }, { status: 502 });
    }
    const verdict = judgeProbe(anchor.key, param, value, unfiltered.vessels, filtered.vessels);
    return NextResponse.json({ status: "ok", credits_note: "two pulls of the circle, billed per vessel found", row_drops_tolerated: rowDrops, ...verdict });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
