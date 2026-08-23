import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { numberParam } from "@/lib/http-query";
import {
  CATALOG_DEFAULT_LIMIT,
  LANE_FILTERS,
  RESPONSE_FILTERS,
  decodeCatalogCursor,
  encodeCatalogCursor,
  fetchCatalogPage,
  type CatalogFilters,
  type LaneFilter,
  type ResponseFilter,
} from "@/lib/vessels/catalog";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/data/vessel-catalog — X54, the vessel catalog: every hull we know
 * (the registry + the MMSI stub lane), keyset-paginated (vessels by imo, then
 * stubs by mmsi — no OFFSET, X47.0b), with the contact lane, its liveness
 * (X42.33e) and its response state (X37/X52.1) derived on read.
 *
 * Auth (SOW §6): Supabase JWT → RLS-scoped anon client; the tenant is proven
 * by the caller's users row (and must equal the token's claim — a mismatch is
 * a misconfiguration, answered loudly). The lane graph is tenant data
 * (vessel_contacts/contacts/outreach_log, RLS-scoped); the hull registry is
 * the shared plane, read-only.
 *
 * Params: ?cursor= (the previous page's next_cursor, verbatim), ?limit=
 * (clamped), ?dwt_min= & ?dwt_max= (the numeric band), ?lane= (any |
 * has_lane | no_lane | direct_owner | via_broker | company_known |
 * registry_only), ?response= (any | replied | contacted_no_reply |
 * never_approached), ?include_dwt_unknown=0|1 (default 1 — the null-DWT
 * bucket is named and togglable, never silently dropped, X54.2/X2.1).
 *
 * Every PostgREST read throws on error inside the read model; this route
 * turns that into a loud 500. An empty 200 on a failed read is the defect
 * class X47.0a banned.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  // The tenant is proven by the caller's OWN users row, not just the claim —
  // and the two must agree. A token whose claim says one tenant while the
  // profile says another is a hook misconfiguration, not an empty catalog.
  const { data: me, error: meErr } = await auth.db
    .from("users").select("tenant_id, desk_id").eq("id", userId).maybeSingle();
  if (meErr) {
    console.error(`[vessel-catalog] tenant=${auth.tenantId} users read failed`, meErr);
    return NextResponse.json({ error: `could not read your profile: ${meErr.message}` }, { status: 500 });
  }
  const profileTenant = (me?.tenant_id as string | null) ?? null;
  if (profileTenant && profileTenant !== auth.tenantId) {
    console.error(`[vessel-catalog] tenant mismatch: jwt=${auth.tenantId} users=${profileTenant}`);
    return NextResponse.json({ error: "tenant mismatch between your profile and your session token — the access-token hook is misconfigured" }, { status: 403 });
  }
  const tenantId = profileTenant ?? auth.tenantId;

  const sp = req.nextUrl.searchParams;
  const limit = numberParam(sp.get("limit"), CATALOG_DEFAULT_LIMIT);

  const rawCursor = sp.get("cursor");
  let cursor = null;
  if (rawCursor != null && rawCursor.trim() !== "") {
    cursor = decodeCatalogCursor(rawCursor);
    if (!cursor) return NextResponse.json({ error: "malformed cursor — pass the previous page's next_cursor verbatim" }, { status: 400 });
  }

  const dwtMinRaw = sp.get("dwt_min");
  const dwtMaxRaw = sp.get("dwt_max");
  const dwtMin = dwtMinRaw == null || dwtMinRaw.trim() === "" ? null : numberParam(dwtMinRaw, NaN);
  const dwtMax = dwtMaxRaw == null || dwtMaxRaw.trim() === "" ? null : numberParam(dwtMaxRaw, NaN);
  if ((dwtMin != null && !Number.isFinite(dwtMin)) || (dwtMax != null && !Number.isFinite(dwtMax))) {
    return NextResponse.json({ error: "dwt_min / dwt_max must be numbers" }, { status: 400 });
  }
  if (dwtMin != null && dwtMax != null && dwtMin > dwtMax) {
    return NextResponse.json({ error: "dwt_min must not exceed dwt_max" }, { status: 400 });
  }

  const laneRaw = (sp.get("lane") ?? "any").trim() || "any";
  if (!LANE_FILTERS.includes(laneRaw as LaneFilter)) {
    return NextResponse.json({ error: `lane must be one of ${LANE_FILTERS.join(" | ")}` }, { status: 400 });
  }
  const responseRaw = (sp.get("response") ?? "any").trim() || "any";
  if (!RESPONSE_FILTERS.includes(responseRaw as ResponseFilter)) {
    return NextResponse.json({ error: `response must be one of ${RESPONSE_FILTERS.join(" | ")}` }, { status: 400 });
  }
  const includeRaw = sp.get("include_dwt_unknown");
  const includeDwtUnknown = includeRaw == null || includeRaw.trim() === "" ? true : includeRaw !== "0" && includeRaw !== "false";

  const filters: CatalogFilters = {
    dwtMin, dwtMax, includeDwtUnknown,
    lane: laneRaw as LaneFilter,
    response: responseRaw as ResponseFilter,
  };

  try {
    const page = await fetchCatalogPage(auth.db, { tenantId, filters, cursor, limit });
    return NextResponse.json({
      tenant_id: auth.tenantId,
      grain_note:
        "every hull we know — the registry plus the MMSI stub lane (identity claims flagged, never laundered); " +
        "the lane is the X42.33(e) truth: direct only with a named-or-not contact AND a sendable channel, " +
        "registry_only is registry knowledge, not access",
      count: page.rows.length,
      limit,
      next_cursor: page.next_cursor ? encodeCatalogCursor(page.next_cursor) : null,
      rows: page.rows,
      funnel: page.funnel,
      footer: {
        hulls_without_contacts: page.funnel.hulls_without_contacts,
        note: `${page.funnel.hulls_without_contacts} hulls carry no vessel_contacts row`,
        receipts_note:
          "where a lane has no message_receipts rows, contacted-no-reply cannot distinguish undelivered from ignored (X54.4) — the row says so",
      },
    });
  } catch (e) {
    console.error(`[vessel-catalog] tenant=${auth.tenantId}`, e);
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
