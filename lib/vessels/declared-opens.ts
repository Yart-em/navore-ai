/**
 * X55.7 — the ONE declared_opens validity rule, named in exactly one module so
 * it can never fork again.
 *
 * The rule is the X42.3/4 doctrine as match_opens already enforced it
 * (X42.21(d), ported per X55.6.1): a declared open is a position claim for its
 * WINDOW — it expires 3 days after the window's last date; a window with no
 * parseable end date decays as heard_at + 10 days (the X42.5 actionable
 * decay); a row with neither is undated and does not match. An unparseable end
 * is never expired EARLY — it rides the heard-decay class instead.
 *
 * Before X55.7 this arithmetic lived inline in match_opens (the reference
 * implementation, now a consumer below) while two of the four readers applied
 * no validity at all. Every reader of declared_opens consumes
 * declaredOpenValidity: the copilot read plane (registry.ts tonnage_search),
 * the raw MCP read default and match_opens (mcp/dispatch.ts), and the
 * vessel-find dwt band hint (pipeline/vessel-find.ts).
 */

/** X42.4: the position expires 3 days after the window's last date. */
export const DECLARED_OPEN_GRACE_MS = 3 * 86_400_000;

/** X42.5/X42.21(d): no parseable end → the 10-day actionable decay from heard_at. */
export const DECLARED_OPEN_HEARD_DECAY_MS = 10 * 86_400_000;

export interface DeclaredOpenValidity {
  valid: boolean;
  /** Why, in the doctrine's own words — carried per row, never a bare bool. */
  basis: string;
}

export function declaredOpenValidity(row: Record<string, unknown>, nowMs: number): DeclaredOpenValidity {
  // the end date rides whichever column the interim table populated — the
  // free-text `open_dates` included ("END JUNE" heard in June is dead by August)
  const endRaw = String(row.open_date_to ?? row.open_to ?? row.open_dates ?? "");
  const end = Date.parse(endRaw);
  const heard = Date.parse(String(row.heard_at ?? ""));
  if (Number.isFinite(end)) {
    return { valid: end + DECLARED_OPEN_GRACE_MS > nowMs, basis: `declared end ${endRaw} + 3d (X42.4)` };
  }
  if (Number.isFinite(heard)) {
    return {
      valid: heard + DECLARED_OPEN_HEARD_DECAY_MS > nowMs,
      basis: `no parseable open date — heard ${String(row.heard_at).slice(0, 10)} + 10d decay (X42.21d)`,
    };
  }
  return { valid: false, basis: "no parseable open date AND no heard_at — undated positions do not match (X42.21d)" };
}
