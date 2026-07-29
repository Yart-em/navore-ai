import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/ais-probe — TEMPORARY X14.1 diagnostic (session: fable, 2026-07-28).
 *
 * Read-only Datalastic probe against the DOCUMENTED area endpoint,
 * `/api/v0/vessel_inradius` (lat+lon or port_unlocode, radius ≤ 50 NM) — the
 * sweep provider currently calls `vessel_inarea`, which 404s in production
 * (see HANDOFF dated entry; stats from the live run are quoted there).
 *
 * No DB writes, no registry stubs — it returns what the vendor returns, so the
 * AIS-lane session can fix the provider against a real response shape instead
 * of a guessed one. Docs note: inradius does NOT return dwt/draught — the
 * small-tonnage filter cannot be applied here; type/type_specific only.
 *
 * DELETE this route once the provider speaks the real endpoint.
 */

interface ProbeVessel {
  name: string | null;
  imo: number | null;
  mmsi: number | null;
  type: string | null;
  type_specific: string | null;
  lat: number | null;
  lon: number | null;
  speed_kn: number | null;
  nav_status: string | null;
  destination: string | null;
  observed_at: string | null;
}

const num = (x: unknown): number | null => {
  if (x == null) return null;
  if (typeof x === "string" && x.trim() === "") return null;
  const n = Number(x);
  return isFinite(n) ? n : null;
};
const str = (x: unknown): string | null => (typeof x === "string" && x.trim() !== "" ? x : null);

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "DATALASTIC_API_KEY not configured" }, { status: 500 });

  const q = req.nextUrl.searchParams;

  // ShipFinder probe lane (X22.2 — the codified pattern, one per vendor):
  // verbatim passthrough for the Elane new platform. ?sf=position|search|flag|history&mmsi=NNN
  // — the History grant LANDED (probe-verified 2026-07-29); a status 21 here
  // would be a REVOKED grant surfacing, named, never hidden.
  const sf = q.get("sf");
  if (sf != null) {
    const sfKey = process.env.SHIPFINDER_API_KEY;
    if (!sfKey) return NextResponse.json({ error: "SHIPFINDER_API_KEY not configured" }, { status: 500 });
    const mmsi = q.get("mmsi") ?? "";
    const path =
      sf === "position" ? `/v1/AIS/VesselPositionSingle?key=${sfKey}&mmsi=${encodeURIComponent(mmsi)}` :
      sf === "search" ? `/v1/AIS/VesselSearch?key=${sfKey}&keywords=${encodeURIComponent(q.get("keywords") ?? mmsi)}&max=10` :
      sf === "flag" ? `/v1/AIS/VesselFlagInfo?key=${sfKey}&mmsi=${encodeURIComponent(mmsi)}` :
      sf === "history" ? `/v1/History/VesselHistoryTrack?key=${sfKey}&mmsi=${encodeURIComponent(mmsi)}&start_time=${Math.floor((Date.now() - 7 * 86_400_000) / 1000)}&end_time=${Math.floor(Date.now() / 1000)}&simplift_level=3&output=1` :
      null;
    if (!path) return NextResponse.json({ error: "sf must be position | search | flag | history" }, { status: 400 });
    try {
      const res = await fetch(`https://api.elaneglobal.com${path}`, { signal: AbortSignal.timeout(30_000) });
      const bodyText = await res.text();
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { parsed = { non_json: bodyText.slice(0, 500) }; }
      return NextResponse.json({ status: res.ok ? "ok" : "vendor_error", http: res.status, endpoint: `shipfinder:${sf}`, vendor_payload: parsed });
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 500 });
    }
  }

  // Per-vessel raw passthrough (?imo=NNN[&ep=vessel_pro|vessel]) — returns the
  // vendor payload verbatim so field coverage (draught, dwt, any owner/manager
  // data) is established from a real response, not from docs or guesses.
  const imo = num(q.get("imo"));
  if (imo != null) {
    const epParam = q.get("ep");
    const ep = epParam === "vessel" ? "vessel" : epParam === "vessel_info" ? "vessel_info" : epParam === "vessel_history" ? "vessel_history" : "vessel_pro";
    // vessel_history: 1 credit per vessel-day — caller passes days or from/to,
    // clamped to 60 so a typo cannot burn a year of credits in one call.
    let extra = "";
    if (ep === "vessel_history") {
      const days = Math.min(Math.max(num(q.get("days")) ?? 30, 1), 60);
      const from = q.get("from"); const to = q.get("to");
      extra = from && to ? `&from=${from}&to=${to}` : `&days=${days}`;
    }
    // The ownership add-on lives on a different path family (maritime_reports).
    const base = epParam === "ownership"
      ? `https://api.datalastic.com/api/maritime_reports/ownership?api-key=${apiKey}&imo=${imo}`
      : `https://api.datalastic.com/api/v0/${ep}?api-key=${apiKey}&imo=${imo}${extra}`;
    try {
      const res = await fetch(base, { signal: AbortSignal.timeout(30_000) });
      const bodyText = await res.text();
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { parsed = { non_json: bodyText.slice(0, 500) }; }
      return NextResponse.json({ status: res.ok ? "ok" : "vendor_error", http: res.status, endpoint: ep, vendor_payload: parsed });
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 500 });
    }
  }

  // vessel_find — the DATABASE search (not geographic): the only endpoint that
  // accepts size filters (deadweight/gt/length/breadth/year_built min+max).
  // Priced 1 credit per vessel FOUND, 500 per page — narrow before running.
  if (q.get("find") != null) {
    const FIND = ["type", "type_specific", "country_iso", "name", "fuzzy", "_empty_", "next",
                  "deadweight_min", "deadweight_max", "gross_tonnage_min", "gross_tonnage_max",
                  "length_min", "length_max", "breadth_min", "breadth_max",
                  "year_built_min", "year_built_max"];
    const qs = FIND.map((k) => { const v = str(q.get(k)); return v ? `&${k}=${encodeURIComponent(v)}` : ""; }).join("");
    try {
      const res = await fetch(`https://api.datalastic.com/api/v0/vessel_find?api-key=${apiKey}${qs}`,
                              { signal: AbortSignal.timeout(30_000) });
      const bodyText = await res.text();
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { parsed = { non_json: bodyText.slice(0, 400) }; }
      return NextResponse.json({ status: res.ok ? "ok" : "vendor_error", http: res.status, endpoint: "vessel_find", vendor_payload: parsed });
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 500 });
    }
  }

  const lat = num(q.get("lat"));
  const lon = num(q.get("lon"));
  // clamped to the vendor's documented ceiling; never a silent adjustment
  const radiusRaw = num(q.get("radius")) ?? 50;
  const radius = Math.min(Math.max(radiusRaw, 1), 50);
  if (lat == null || lon == null) {
    return NextResponse.json({ error: "lat and lon are required (radius optional, ≤50 nm)" }, { status: 400 });
  }

  // X14.1 filtered-by-default: optional vendor-side type filter, passed through
  // verbatim so the same-circle dual-call verification can compare honored vs
  // ignored (the dwt_max lesson: unverified params fail silently).
  // Candidate vendor filters, passed through verbatim for the X22.1 verification
  // probe. An UNVERIFIED param is silently ignored by this vendor (the dwt_max
  // incident) — identical filtered/unfiltered counts are the tell.
  const PASSTHRU = ["type", "type_specific", "nav_status", "exclude",
                    "dwt_min", "dwt_max", "deadweight_min", "deadweight_max", "gt_min", "gt_max"];
  const extra = PASSTHRU
    .map((k) => { const v = str(q.get(k)); return v ? `&${k}=${encodeURIComponent(v)}` : ""; })
    .join("");
  const url =
    `https://api.datalastic.com/api/v0/vessel_inradius?api-key=${apiKey}` +
    `&lat=${lat}&lon=${lon}&radius=${radius}` + extra;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const bodyText = await res.text();
    if (!res.ok) {
      return NextResponse.json({ error: `datalastic ${res.status}`, vendor_body: bodyText.slice(0, 500) }, { status: 502 });
    }
    let payload: { data?: { vessels?: Record<string, unknown>[] } | Record<string, unknown>[] };
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return NextResponse.json({ error: "vendor returned non-JSON", vendor_body: bodyText.slice(0, 300) }, { status: 502 });
    }
    const rows: Record<string, unknown>[] = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray((payload.data as { vessels?: unknown[] })?.vessels)
        ? ((payload.data as { vessels: Record<string, unknown>[] }).vessels)
        : [];
    const vessels: ProbeVessel[] = rows.map((d) => ({
      name: str(d.name) ?? str(d.vessel_name),
      imo: num(d.imo),
      mmsi: num(d.mmsi),
      type: str(d.type) ?? str(d.ship_type),
      type_specific: str(d.type_specific),
      lat: num(d.lat ?? d.latitude),
      lon: num(d.lon ?? d.longitude),
      speed_kn: num(d.speed ?? d.sog),
      nav_status: str(d.navigation_status) ?? str(d.nav_status),
      destination: str(d.destination),
      observed_at: str(d.last_position_epoch != null ? new Date(Number(d.last_position_epoch) * 1000).toISOString() : null) ?? str(d.last_position_UTC) ?? str(d.timestamp),
    }));
    return NextResponse.json({
      status: "ok",
      center: { lat, lon },
      radius_nm: radius,
      count: vessels.length,
      vessels,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
