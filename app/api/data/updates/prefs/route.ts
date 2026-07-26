import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { WATCH_TOPICS } from "@/lib/watcher/detect";
// ONE set of defaults. Seeding a new row with nulls here silently removed the
// quiet hours score.ts applies when no row exists.
import { DEFAULT_PREFS } from "@/lib/watcher/score";

export const runtime = "nodejs";

// Derived, never hand-copied: this list drifted behind WatchTopic once already
// and a desk could not mute the four X5.4 voyage topics. "*" is the
// all-topics default row, which is a prefs concept and not a watcher topic.
const TOPICS = new Set<string>(["*", ...WATCH_TOPICS]);

/** GET /api/data/updates/prefs — this tenant's watch preferences (RLS-scoped). */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data, error } = await auth.db
    .from("watch_prefs")
    .select("desk_id, topic, muted, cooldown_hours, daily_cap, quiet_from, quiet_to, tz, updated_at");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ rows: data ?? [] });
}

/**
 * POST /api/data/updates/prefs — upsert one preference row (the one-tap mute):
 * { desk_id, topic, muted?, cooldown_hours?, daily_cap?, quiet_from?, quiet_to?, tz? }
 * tenant_id comes from the VERIFIED token, never the body; RLS `with check`
 * blocks any attempt to write another tenant's desk anyway.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.desk_id !== "string" || typeof b.topic !== "string" || !TOPICS.has(b.topic)) {
    return NextResponse.json({ error: `desk_id and topic (one of ${[...TOPICS].join(", ")}) required` }, { status: 400 });
  }

  // The desk MUST belong to the caller's tenant. RLS `with check` also enforces
  // this, but checking here turns a would-be cross-tenant write into a clean
  // 403 instead of leaning on a policy violation surfacing as a 500 — and makes
  // the security boundary explicit at the edge. (A tenant muting another
  // tenant's desk was a real hole before the desks-subquery was added to 0011.)
  const { data: desk, error: deskErr } = await auth.db
    .from("desks").select("id").eq("id", b.desk_id).maybeSingle();
  if (deskErr) return NextResponse.json({ error: deskErr.message }, { status: 500 });
  if (!desk) return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });

  const hour = (v: unknown): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : null;

  // Merge over the EXISTING row (or defaults), not a fresh full row: a partial
  // update (e.g. one-tap mute) must not silently reset cooldown/cap/quiet/tz.
  // A full-row upsert with hardcoded defaults would un-mute a desk on the next
  // unrelated change — the "derived write clobbers user intent" class this
  // codebase avoids elsewhere.
  const { data: existing, error: readErr } = await auth.db
    .from("watch_prefs").select("muted, cooldown_hours, daily_cap, quiet_from, quiet_to, tz")
    .eq("desk_id", b.desk_id).eq("topic", b.topic).maybeSingle();
  // FAIL, do not default. Swallowing this made `existing` undefined on any
  // transient error, and the merge below then wrote DEFAULT_PREFS over the
  // desk's real cooldown, cap and quiet hours — silently, on a one-tap mute.
  if (readErr) {
    console.error(`[updates:prefs] read desk=${b.desk_id} topic=${b.topic}`, readErr);
    return NextResponse.json({ error: "could not read the current preference — nothing was changed" }, { status: 503 });
  }
  // ALL of it derived. Half-deriving left the same drift path open for the
  // three hardcoded fields that closed for the other two.
  const base = existing ?? {
    muted: false,
    cooldown_hours: DEFAULT_PREFS.cooldownHours,
    daily_cap: DEFAULT_PREFS.dailyCap,
    quiet_from: DEFAULT_PREFS.quietFrom,
    quiet_to: DEFAULT_PREFS.quietTo,
    // Not derivable: DEFAULT_PREFS carries no tz, because score.ts resolves the
    // desk's zone separately. Stated so the comment above does not overclaim.
    tz: "UTC",
  };

  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const row = {
    tenant_id: auth.tenantId,
    desk_id: b.desk_id,
    topic: b.topic,
    muted: typeof b.muted === "boolean" ? b.muted : base.muted,
    cooldown_hours: typeof b.cooldown_hours === "number" && b.cooldown_hours >= 0 && b.cooldown_hours <= 168 ? b.cooldown_hours : base.cooldown_hours,
    daily_cap: typeof b.daily_cap === "number" && Number.isInteger(b.daily_cap) && b.daily_cap >= 0 && b.daily_cap <= 100 ? b.daily_cap : base.daily_cap,
    // hours are explicitly nullable, so only overwrite when the key is present
    quiet_from: has("quiet_from") ? hour(b.quiet_from) : base.quiet_from,
    quiet_to: has("quiet_to") ? hour(b.quiet_to) : base.quiet_to,
    tz: typeof b.tz === "string" && b.tz.length <= 64 ? b.tz : base.tz,
    updated_at: new Date().toISOString(),
  };

  const { error } = await auth.db.from("watch_prefs").upsert(row, { onConflict: "desk_id,topic" });
  if (error) {
    // RLS with-check violation → 403, not a 500 (belt-and-suspenders behind the
    // desk check above, for the race where a desk moves tenants mid-request).
    const status = error.code === "42501" || /row-level security/i.test(error.message) ? 403 : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
  return NextResponse.json({ status: "ok", row });
}
