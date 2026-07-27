import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * /api/market/private — X8.2, the P&C escape hatch.
 *
 * "A desk can mark a specific thread/deal `private` BEFORE its data reaches
 * embargo — it then never releases." Real charterparties carry P&C clauses, and
 * a platform that cannot honour one cannot legally be used by the desks that
 * have signed them.
 *
 * ── Two design decisions that are load-bearing ─────────────────────────────
 *
 * **Marking private is always allowed; UNMARKING is not, once released.** The
 * flag is checked by the release worker at flip time, so before release it is a
 * live decision. After release the row is in other firms' hands: clearing the
 * flag then would be a promise we cannot keep, and letting the UI offer it
 * would be worse than not offering it at all. The route reports the row as
 * already released rather than silently doing nothing.
 *
 * **The write is service-role, and the tenant check is explicit.** 0033 put
 * `private` on tenant tables whose RLS scopes rows by tenant, but grants are
 * the other axis — several of these tables still allow tenant DML (see
 * TENANT_WRITABLE_ALLOWLIST in tests/rls-lint.test.ts), which means PostgREST
 * would let a tenant flip its own rows directly. That is not a security
 * problem here (they are its own rows and the flag only ever WITHHOLDS data),
 * but routing it through this endpoint is what produces the audit entry — and
 * "when did this desk claim P&C on this fixture" is exactly the question a
 * charterparty dispute asks.
 */

/**
 * ONLY WHAT THE RELEASE WORKER ACTUALLY READS.
 *
 * 0033 also put a `private` column on `cargo_orders`, and this list used to
 * include it. `lib/market/release.ts` filters on `private` for `evidence`
 * (:390), `fixtures` (:486) and `negotiations` (:627) — and nowhere for
 * `cargo_orders`. Cargo stems reach the market plane through their `evidence`
 * row (`fact_type = 'cargo_order'`), so the evidence flag is what covers them.
 *
 * Offering `cargo_orders` here therefore returned 200, wrote a column nothing
 * consults, and told a desk its P&C obligation was honoured when nothing had
 * been withheld. A control that reports success while doing nothing is worse
 * than no control: the desk stops looking for a real one. 0037 flagged this.
 */
const MARKABLE = ["fixtures", "negotiations", "evidence"] as const;

/** The four published projections (0033). An allowlist because the table name
 *  comes out of a database row and must never reach the query builder raw. */
const MARKET_TABLES = new Set(["market_tonnage", "market_cargoes", "market_negos", "market_fixtures"]);
type Markable = (typeof MARKABLE)[number];

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const Body = z.object({
    table: z.enum(MARKABLE),
    id: z.string().uuid(),
    /** Only `true` is offered by the UI. `false` is accepted so a mistake made
     *  seconds ago is recoverable, and refused below once the row has left. */
    private: z.boolean(),
    reason: z.string().trim().max(500).optional(),
  });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });
  const b = parsed.data;
  const table: Markable = b.table;

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  // Existence and ownership through the RLS-scoped client: a row belonging to
  // another tenant is simply not visible, so this returns 404 without ever
  // confirming the id exists elsewhere.
  const { data: row, error: readErr } = await auth.db
    .from(table).select("id, private").eq("id", b.id).maybeSingle();
  if (readErr) {
    console.error(`[market:private] read ${table} tenant=${auth.tenantId}`, readErr);
    return NextResponse.json({ error: "could not read that record" }, { status: 500 });
  }
  if (!row) return NextResponse.json({ error: "record not found" }, { status: 404 });

  const db = supabaseAdmin();
  try {
    /**
     * Has any contribution from this row already left? `market_contributions`
     * is service-role only (0033), so this check cannot be done client-side —
     * which is the point. A row whose contribution is released can still be
     * marked private going forward (future contributions from it are withheld),
     * but the caller is told plainly that what has gone cannot be recalled.
     */
    /**
     * Release state lives on the MARKET ROW, not on the contribution.
     * `market_contributions` (0033:128) has no `is_released` column — the
     * previous query asked for one, PostgREST answered 42703, the `error` was
     * discarded, and `alreadyReleased` was therefore **always false**. So the
     * 409 below could never fire and a desk could clear the flag on a fixture
     * other firms already held, while every successful mark reported an
     * unqualified "private" for data that had already left.
     *
     * Two hops, because the contribution is the only link between a private-
     * plane row and its published projection: source → contribution →
     * market_table/market_row_id → that table's `is_released`.
     */
    const { data: contribs, error: cErr } = await db
      .from("market_contributions")
      .select("market_table, market_row_id")
      .eq("source_table", table)
      .eq("source_id", b.id);
    // Fail CLOSED. Not knowing whether it released is not the same as knowing
    // it did not, and this answer gates an irreversible contractual claim.
    if (cErr) {
      console.error(`[market:private] contribution lookup ${table}/${b.id}`, cErr);
      return NextResponse.json(
        { error: "could not determine whether this record has already been released — nothing was changed" },
        { status: 503 },
      );
    }

    let alreadyReleased = false;
    const byTable = new Map<string, string[]>();
    for (const c of contribs ?? []) {
      const t = String((c as { market_table: string }).market_table);
      if (!MARKET_TABLES.has(t)) continue;   // never let a stored name reach the query builder
      byTable.set(t, [...(byTable.get(t) ?? []), String((c as { market_row_id: string }).market_row_id)]);
    }
    for (const [mt, ids] of byTable) {
      const { data: rows, error: mErr } = await db
        .from(mt).select("id").in("id", ids).eq("is_released", true).limit(1);
      if (mErr) {
        console.error(`[market:private] release lookup ${mt}`, mErr);
        return NextResponse.json(
          { error: "could not determine whether this record has already been released — nothing was changed" },
          { status: 503 },
        );
      }
      if (rows && rows.length > 0) { alreadyReleased = true; break; }
    }

    if (!b.private && alreadyReleased) {
      return NextResponse.json(
        {
          error:
            "this record has already been released to the market — the private flag can no longer be lifted, " +
            "because other firms already hold what it covered",
        },
        { status: 409 },
      );
    }

    const { error } = await db
      .from(table).update({ private: b.private }).eq("id", b.id).eq("tenant_id", auth.tenantId);
    if (error) throw new Error(error.message);

    let audited = true;
    try {
      await appendAuditLog(db, "market:private_flag", {
        tenant_id: auth.tenantId, actor: userId,
        source_table: table, source_id: b.id,
        private: b.private, reason: b.reason ?? null,
        already_released: alreadyReleased,
      });
    } catch (auditErr) {
      audited = false;
      console.error(`[market:private] AUDIT APPEND FAILED tenant=${auth.tenantId} ${table}/${b.id}`, auditErr);
    }

    return NextResponse.json({
      status: "ok",
      private: b.private,
      audited,
      /** True when this record had already contributed a released row. The flag
       *  now holds for anything further, but the past is not recallable — the
       *  UI must say so rather than showing an unqualified "private". */
      already_released: alreadyReleased,
    });
  } catch (e) {
    console.error(`[market:private] tenant=${auth.tenantId} ${table}/${b.id}`, e);
    return NextResponse.json({ error: "the change could not be saved — it has been logged for support" }, { status: 500 });
  }
}
