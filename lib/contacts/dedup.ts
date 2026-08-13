/**
 * X48 species 4(c) — the book-wide contact dedup pass. The shape split (one
 * row holding bare-string emails, the next holding `{v, source}` objects —
 * chinabulker's "14 contacts" were 7 people twice) blinded every
 * dedup-by-email: 3,728 emails live on >1 contact row on the live book.
 *
 * The rules, exactly the SOW's:
 *
 *   - FIND: emails on >1 contact row (per tenant; the `email` channel array,
 *     canonical + legacy-string tolerant read — the shape never blinds the
 *     pass that exists to fix it).
 *   - MERGE (same email + at most one name): absorb the unnamed row(s) into
 *     the survivor — union channels (canonical, deduped; a dead address
 *     never resurrects), keep the richest name/title (a real name is never
 *     overwritten), union provenance (the loser's source trail rides
 *     confirmation_evidence.merged_from AND the audit snapshot).
 *   - GUARD (same email + TWO DIFFERENT names): keep BOTH people — mark the
 *     ADDRESS as a shared desk mailbox (`status: 'shared_desk'` on that
 *     email entry on every row). This is the Eriksen/van Bavel guard: naive
 *     merge-by-email would collapse two real brokers into one.
 *   - SCOPE: merges happen only within one company (a NULL company_id fills
 *     from the other side, never counts as a different company). Two
 *     DISTINCT non-null company_ids on one email is the ~43-strong
 *     cross-company cohort: reported and SKIPPED, never merged.
 *   - REPOINT BEFORE DELETE: every table holding a `references contacts(id)`
 *     FK moves loser → survivor by id list (CONTACT_REPOINTS, the
 *     merge_companies doctrine), the `contact_merges` audit row lands BEFORE
 *     any delete (reversible by construction), only then do the losers go.
 *   - IDEMPOTENT: a merged group is gone; a guarded group is SETTLED (every
 *     entry marked) and never re-counted. Re-running after a successful
 *     apply finds zero actionable groups.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  channelEntryKey,
  normalizeChannelIds,
  unionChannelEntries,
  type ChannelEntry,
  type ChannelIds,
} from "@/lib/contacts/channels";

/** contacts.id's references, in repoint order (grep: `references contacts(id)`
 *  across supabase/migrations — 0001 messages, 0069 outreach_log, 0070/0113
 *  vessel_contacts + company_contacts, 0078 adjudication_records). */
export const CONTACT_REPOINTS: readonly { table: string; column: string }[] = [
  { table: "vessel_contacts", column: "contact_id" },
  { table: "company_contacts", column: "contact_id" },
  { table: "messages", column: "contact_id" },
  { table: "outreach_log", column: "contact_id" },
  // 0078 declares this FK ON DELETE SET NULL — it never blocks the delete,
  // but repointing keeps the adjudication trail aimed at the surviving
  // person instead of a dangling null
  { table: "adjudication_records", column: "contact_id" },
] as const;

export interface ContactRow {
  id: string;
  tenant_id: string;
  company_id: string | null;
  name: string | null;
  title: string | null;
  seniority: string | null;
  channel_ids: ChannelIds | null;
  source: string | null;
  confirmation_tier: string | null;
  confirmation_evidence: Record<string, unknown> | null;
  reply_status: string | null;
  confirmed_by_user: boolean | null;
  sanctions_status: string | null;
  sanctions_checked_at: string | null;
  localpart_kind: string | null;
  is_role_mailbox: boolean | null;
  candidate_name: string | null;
  created_at: string | null;
  [k: string]: unknown;
}

export interface CrossCompanyDupe {
  email: string;
  company_ids: string[];
  contact_ids: string[];
}

export interface ContactDedupStats {
  scanned: number;
  /** emails found on >1 contact row that the pass ACTS on (merge or guard).
   *  Cross-company dupes are the standing exception report, counted only in
   *  cross_company_skipped; settled guards count only in settled_groups — so
   *  a re-run after a successful apply finds ZERO groups here. */
  dup_email_groups: number;
  merged: number;
  named_collisions_guarded: number;
  cross_company_skipped: number;
  rows_repointed: number;
  /** same-email groups already fully shared_desk-marked — the guard's own
   *  idempotency: seen, never re-marked, never re-counted as a dup group */
  settled_groups: number;
  dry_run: boolean;
  cross_company: CrossCompanyDupe[];
  errors: string[];
}

/* ── the pure decisions ── */

/** "Unnamed" is an empty cell, nothing else — never a guessed placeholder. */
export function personName(raw: string | null | undefined): string | null {
  const t = (raw ?? "").trim().replace(/\s+/g, " ");
  return t || null;
}

/** Case/space-insensitive name identity: "john eriksen" IS "John  Eriksen";
 *  "J. Eriksen" is NOT — a different string is a different person until a
 *  human says otherwise (the guard, not the merge, owns that pair). */
export function personNameKey(raw: string | null | undefined): string | null {
  return personName(raw)?.toLowerCase() ?? null;
}

/** The shared-desk marker on one entry: `status: 'shared_desk'` — EXCEPT a
 *  dead address, where the X25.5 undeliverable signal outranks the marker
 *  and the marker rides as `shared_desk: true` instead. */
export function markSharedDesk(entry: ChannelEntry): ChannelEntry {
  if (entry.status === "undeliverable") return { ...entry, shared_desk: true } as ChannelEntry;
  return { ...entry, status: "shared_desk" };
}

export function isMarkedSharedDesk(entry: ChannelEntry): boolean {
  return entry.status === "shared_desk" || (entry as unknown as Record<string, unknown>).shared_desk === true;
}

/** Which email entries of one row carry the group address, and are they all
 *  already marked? (the settled check that makes the guard idempotent) */
function sharedDeskState(row: ContactRow, emailKey: string): { allMarked: boolean; hasEntry: boolean } {
  const emails = normalizeChannelIds(row.channel_ids).email ?? [];
  const mine = emails.filter((e) => channelEntryKey("email", e.v) === emailKey);
  return { hasEntry: mine.length > 0, allMarked: mine.length > 0 && mine.every(isMarkedSharedDesk) };
}

/** The email array of one row with the group address marked shared_desk.
 *  Returns null when nothing changes (idempotency: a settled row never
 *  rewrites). */
function sharedDeskIds(row: ContactRow, emailKey: string): ChannelIds | null {
  const normalized = normalizeChannelIds(row.channel_ids);
  const emails = normalized.email ?? [];
  let changed = false;
  const next = emails.map((e) => {
    if (channelEntryKey("email", e.v) !== emailKey || isMarkedSharedDesk(e)) return e;
    changed = true;
    return markSharedDesk(e);
  });
  if (!changed) return null;
  return { ...(row.channel_ids ?? {}), email: next };
}

/**
 * Survivor selection for a merge group: the row the book already knows best —
 * a name beats no name (the SOW's absorb-unnamed-into-named), a company
 * attachment beats a floating row, then most channel entries, then the
 * oldest row, then the lowest id (a deterministic tail — the same group
 * always picks the same survivor).
 */
export function chooseContactSurvivor(rows: ContactRow[]): ContactRow {
  const nChannels = (r: ContactRow) => {
    const ch = normalizeChannelIds(r.channel_ids);
    return (ch.email?.length ?? 0) + (ch.wa?.length ?? 0) + (ch.tg?.length ?? 0);
  };
  const ranked = [...rows].sort((a, b) => {
    const an = personName(a.name) ? 1 : 0, bn = personName(b.name) ? 1 : 0;
    if (an !== bn) return bn - an;
    const ac = a.company_id ? 1 : 0, bc = b.company_id ? 1 : 0;
    if (ac !== bc) return bc - ac;
    const ca = nChannels(a), cb = nChannels(b);
    if (ca !== cb) return cb - ca;
    const ta = a.created_at ?? "", tb = b.created_at ?? "";
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  return ranked[0];
}

/**
 * The merge patch for survivor ← losers. Fill-only on scalars (the
 * attachCompany/mergeCompanies doctrine: a set value is never overwritten);
 * channels union canonical + deduped with the fill-on-collision rule; the
 * provenance trails of BOTH sides survive (loser sources ride
 * confirmation_evidence.merged_from, never a silent overwrite).
 */
export function mergePatch(survivor: ContactRow, losers: ContactRow[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  // channels: the ONE union writer, dedup-fill rule — a dead address never
  // resurrects, an unpickable verdict never drops
  let ids = survivor.channel_ids;
  for (const loser of losers) {
    const u = unionChannelEntries(ids, normalizeChannelIds(loser.channel_ids), { onCollision: "fill" });
    ids = u.ids;
  }
  patch.channel_ids = ids ?? { email: [], wa: [], tg: [] };

  // the richest name/title: fill-only — a real name is never overwritten
  if (personName(survivor.name) == null) {
    const best = losers.map((l) => personName(l.name)).filter((n): n is string => n != null).sort((a, b) => b.length - a.length)[0];
    if (best) patch.name = best;
  }
  if (personName(survivor.title) == null) {
    const best = losers.map((l) => personName(l.title)).filter((n): n is string => n != null)[0];
    if (best) patch.title = best;
  }

  // scalar NULL-fills
  if (survivor.company_id == null) {
    const donor = losers.find((l) => l.company_id != null);
    if (donor) patch.company_id = donor.company_id;
  }
  for (const col of ["seniority", "confirmation_tier", "reply_status", "source", "localpart_kind", "candidate_name", "sanctions_checked_at"] as const) {
    if (survivor[col] == null) {
      const donor = losers.find((l) => l[col] != null);
      if (donor) patch[col] = donor[col];
    }
  }
  // a human confirmation and a role-mailbox flag are never LOST in a merge
  if (survivor.confirmed_by_user !== true && losers.some((l) => l.confirmed_by_user === true)) patch.confirmed_by_user = true;
  if (survivor.is_role_mailbox !== true && losers.some((l) => l.is_role_mailbox === true)) patch.is_role_mailbox = true;
  // sanctions: 'unknown' is a default, not evidence — a screened verdict
  // fills an unscreened row, never the reverse (the mergeCompanies rule)
  if (survivor.sanctions_status == null || survivor.sanctions_status === "unknown") {
    const donor = losers.find((l) => l.sanctions_status != null && l.sanctions_status !== "unknown");
    if (donor) patch.sanctions_status = donor.sanctions_status;
  }

  // provenance union: the survivor's own evidence keys win; both sides'
  // source trails are KEPT under merged_from (auditable, quotable — the
  // classification.merged_from pattern of mergeCompanies)
  const prior = (survivor.confirmation_evidence ?? {}) as Record<string, unknown>;
  const priorMerged = Array.isArray(prior.merged_from) ? (prior.merged_from as unknown[]) : [];
  const mergedFrom = losers.map((l) => ({
    id: l.id,
    source: l.source,
    confirmation_tier: l.confirmation_tier,
    reply_status: l.reply_status,
    confirmation_evidence: l.confirmation_evidence ?? null,
  }));
  patch.confirmation_evidence = { ...prior, merged_from: [...priorMerged, ...mergedFrom] };

  return patch;
}

/* ── the pass ── */

const PAGE = 1000;

export async function dedupeContacts(
  db: SupabaseClient,
  tenantId: string,
  opts: { dryRun?: boolean; batchSize?: number } = {},
): Promise<ContactDedupStats> {
  const dryRun = opts.dryRun ?? true;
  const batchSize = opts.batchSize ?? 500;
  const stats: ContactDedupStats = {
    scanned: 0, dup_email_groups: 0, merged: 0, named_collisions_guarded: 0,
    cross_company_skipped: 0, rows_repointed: 0, settled_groups: 0,
    dry_run: dryRun, cross_company: [], errors: [],
  };

  // the whole tenant book, keyset-paged (a limit(N) window on a big book is
  // the GMZ-triple defect all over again)
  const rows: ContactRow[] = [];
  let lastId: string | null = null;
  for (;;) {
    let q = db.from("contacts").select("*").eq("tenant_id", tenantId).order("id", { ascending: true }).limit(PAGE);
    if (lastId) q = q.gt("id", lastId);
    const { data, error } = await q;
    if (error) { stats.errors.push(`contacts scan: ${error.message}`); return stats; }
    const page = (data ?? []) as ContactRow[];
    rows.push(...page);
    if (page.length < PAGE) break;
    lastId = page[page.length - 1].id;
  }
  stats.scanned = rows.length;

  // group: email key → row ids (the tolerant read — legacy strings and
  // canonical objects key identically, or the pass is blind to its own defect)
  const byEmail = new Map<string, Set<string>>();
  const rowById = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) {
    for (const e of normalizeChannelIds(r.channel_ids).email ?? []) {
      const key = channelEntryKey("email", e.v);
      if (!key) continue;
      (byEmail.get(key) ?? byEmail.set(key, new Set()).get(key)!).add(r.id);
    }
  }
  const groups = [...byEmail.entries()]
    .filter(([, ids]) => ids.size > 1)
    .sort(([a], [b]) => (a < b ? -1 : 1)); // deterministic order

  // the cap counts ACTIONABLE groups — settled and cross-company groups are
  // standing state, and letting them consume slots would strand every group
  // behind them (the first batchSize keys would be re-read forever)
  let acted = 0;
  for (const [email, idSet] of groups) {
    if (acted >= batchSize) break;
    const groupRows = [...idSet].map((id) => rowById.get(id)!);
    try {
      // settled guard? — every entry already marked: seen, never re-counted
      if (groupRows.every((r) => { const s = sharedDeskState(r, email); return s.hasEntry && s.allMarked; })) {
        stats.settled_groups++;
        continue;
      }

      // cross-company? — two DISTINCT non-null companies: report, skip, never merge
      const companies = [...new Set(groupRows.map((r) => r.company_id).filter((c): c is string => c != null))];
      if (companies.length > 1) {
        stats.cross_company_skipped++;
        stats.cross_company.push({ email, company_ids: companies, contact_ids: groupRows.map((r) => r.id) });
        continue;
      }

      // the named-collision guard: TWO DIFFERENT names → keep both people,
      // mark the ADDRESS a shared desk (Eriksen/van Bavel — never collapse)
      const nameKeys = new Set(groupRows.map((r) => personNameKey(r.name)).filter((k): k is string => k != null));
      if (nameKeys.size >= 2) {
        stats.dup_email_groups++;
        acted++;
        for (const r of groupRows) {
          const next = sharedDeskIds(r, email);
          if (!next) continue;
          if (!dryRun) {
            const { error } = await db.from("contacts").update({ channel_ids: next }).eq("id", r.id);
            if (error) { stats.errors.push(`shared_desk mark ${r.id}: ${error.message}`); continue; }
          }
        }
        stats.named_collisions_guarded++;
        continue;
      }

      // merge: at most one name across the group — absorb into the survivor
      stats.dup_email_groups++;
      acted++;
      const survivor = chooseContactSurvivor(groupRows);
      const losers = groupRows.filter((r) => r.id !== survivor.id);
      const loserIds = losers.map((r) => r.id);
      const patch = mergePatch(survivor, losers);

      // repoint BEFORE delete — every references contacts(id) table, by id list
      const repointMap: Record<string, { column: string; count: number; ids: string[] }> = {};
      for (const { table, column } of CONTACT_REPOINTS) {
        const { data: refRows, error: sErr } = await db
          .from(table).select("id").eq("tenant_id", tenantId).in(column, loserIds);
        if (sErr) { stats.errors.push(`${table} repoint read: ${sErr.message}`); continue; }
        const ids = (refRows ?? []).map((r) => r.id as string);
        repointMap[table] = { column, count: ids.length, ids };
        if (ids.length > 0 && !dryRun) {
          const { error: uErr } = await db.from(table).update({ [column]: survivor.id }).in("id", ids);
          if (uErr) { stats.errors.push(`${table} repoint: ${uErr.message}`); continue; }
        }
        stats.rows_repointed += ids.length;
      }

      if (!dryRun) {
        const { error: upErr } = await db.from("contacts").update(patch).eq("id", survivor.id);
        if (upErr) { stats.errors.push(`survivor update ${survivor.id}: ${upErr.message}`); continue; }

        // the audit row lands BEFORE any delete — a merge without its ledger
        // entry is not a merge (the company_merges pattern, X46.5 addendum)
        const { error: aErr } = await db.from("contact_merges").insert({
          tenant_id: tenantId,
          survivor_id: survivor.id,
          loser_ids: loserIds,
          repoint_map: repointMap,
          loser_snapshot: losers,
        });
        if (aErr) { stats.errors.push(`contact_merges audit ${survivor.id}: ${aErr.message}`); continue; }

        const { error: dErr } = await db.from("contacts").delete().eq("tenant_id", tenantId).in("id", loserIds);
        if (dErr) { stats.errors.push(`loser delete ${survivor.id}: ${dErr.message}`); continue; }
      }
      stats.merged++;
    } catch (e) {
      stats.errors.push(`${email}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  return stats;
}
