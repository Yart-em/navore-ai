import { supabaseBrowser, currentSession } from "@/lib/ui/client";

/**
 * Who is using this browser, and which desk are they on.
 *
 * This exists because of a gap between two halves that were each correct:
 * `/api/chat/threads` accepts an optional `desk_id`, validates it against the
 * caller's tenant and stamps `chat_threads.desk_id` — and the F12 surface never
 * sent one. So every thread created through the product was desk-NULL, which
 * meant `loadProfileDigest(db, tenant_id, thread.desk_id)` got null and Layer 1
 * of the desk-visibility model ("your own desk, quotable verbatim") could never
 * fire on a thread. Unit-correct on both sides, dead at the join.
 *
 * Read straight from `users` through the RLS-scoped browser client rather than
 * through an API route: 0026 revoked DML on that table but kept SELECT, and the
 * `tenant_read` policy already scopes it. A route would be a second copy of a
 * rule the database is enforcing anyway.
 *
 * THE DESK IS A HINT, NOT AN ASSERTION. Everything downstream re-validates it —
 * the thread route checks it belongs to the tenant, `resolveStampDeskId` checks
 * it again for engine writes. Nothing here is a boundary; it is the UI knowing
 * which desk to *claim*, and a claim the server refuses simply lands
 * unattributed. That is the designed failure mode: a wrong desk_id is worse
 * than none, because Layer 1 would quote a sibling desk's position back to it
 * as its own.
 */

export interface Me {
  id: string;
  desk_id: string | null;
  role: string | null;
}

/**
 * Cached per user id for the life of the page. A desk move is an admin action
 * that lands with a fresh sign-in, and re-reading `users` on every thread
 * creation would spend a round trip on a value that does not change.
 */
let cache: { userId: string; value: Promise<Me | null> } | null = null;

export async function loadMe(): Promise<Me | null> {
  const session = await currentSession();
  const userId = session?.user.id;
  if (!userId) {
    cache = null;
    return null;
  }
  if (cache?.userId === userId) return cache.value;

  const value = (async (): Promise<Me | null> => {
    const db = supabaseBrowser();
    if (!db) return null;
    const { data, error } = await db
      .from("users").select("id, desk_id, role").eq("id", userId).maybeSingle();
    // Never throw and never guess. A user whose row is missing, or a transient
    // RLS/network failure, yields a null desk — the row goes in unattributed,
    // which is recoverable. A guessed desk is not.
    if (error || !data) return null;
    return data as Me;
  })();

  cache = { userId, value };
  return value;
}

/** Forget the cached identity — call on sign-out so the next user does not
 *  inherit the previous one's desk. */
export function forgetMe(): void {
  cache = null;
}
