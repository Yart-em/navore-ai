-- 0025: estimate revisions — the immutable edit chain behind the Estimate Card.
--
-- Was reserved as 0022, renumbered to 0025 (0022 and 0023 were both taken by other sessions): `kimi` shipped 0022_signals_backtest first and theirs was already committed. Renaming an uncommitted file is cheaper than making a committed one move. Assigned here because the load-bearing
-- half is a MEMORY AND CORRECTION concern, not an engine one: an edit to an
-- estimate is a typed correction event that feeds knowledge blocks, golden sets
-- and per-desk assumption-bias calibration (Voyage-Estimator-Spec §E2).
--
-- The engine itself is `kimi`'s and is consumed read-only. `ui` renders the card
-- and the diff ribbon on top of these rows.

-- ---------------------------------------------------------------------------
-- estimate_revisions — AI original → user edits, as an append-only chain.
--
-- Every revision points at its parent, and nothing is ever updated in place.
-- That is what makes "what did the desk change, and why" answerable months
-- later: a mutable estimate row can only ever tell you where it ended up, and
-- the whole value of the correction signal is in the steps.
-- ---------------------------------------------------------------------------
create table if not exists estimate_revisions (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  estimate_id         uuid not null references estimates(id) on delete cascade,
  /** NULL for the AI original; every later revision names its parent. */
  parent_revision_id  uuid references estimate_revisions(id),
  /** 0 = the original, then monotonically per estimate. */
  revision_no         integer not null,

  inputs              jsonb not null,
  outputs             jsonb not null,

  /** Which fields this revision changed vs its parent, [] on the original. */
  edited_fields       jsonb not null default '[]'::jsonb,
  /**
   * Per-field classification. The taxonomy is the point of the whole table:
   *   source_correction  — our input was wrong (teaches extraction + sources)
   *   vessel_correction  — wrong vessel/spec (teaches the registry + resolver)
   *   market_correction  — our market read was wrong (teaches the cell)
   *   preference         — this desk always does it this way (teaches profile)
   *   scenario           — a what-if, NOT a correction (teaches NOTHING)
   * Conflating scenario with correction is the failure that matters: a desk
   * exploring "what if bunkers were $700" would otherwise be read as telling us
   * our bunker price was wrong, and would poison every downstream calibration.
   */
  edit_classes        jsonb not null default '{}'::jsonb,

  engine_version      text,
  graph_version       text,
  created_by          uuid references users(id),
  /** ui_card | api | worker — where the edit came from. */
  source              text not null default 'ui_card',

  /**
   * The desk asserts these edits are real, and only then may they teach.
   *
   * This was computed in the route, returned in the JSON response and never
   * stored — so the response carried an array named `teachable` that read
   * exactly like persisted state and was pure ephemera, and no consumer could
   * ever tell a reviewed correction from an unreviewed guess.
   */
  confirmed           boolean not null default false,

  /**
   * A misclassification has to be retractable.
   *
   * The chain is append-only so a wrong `market_correction` cannot be edited
   * away — and with no retraction column it could not be contradicted either,
   * which made it permanent and uncontradictable ground truth. Retracting sets
   * these two fields and nothing else (see the immutability trigger); the row
   * itself, and the fact it was once asserted, stay in the history.
   */
  retracted_at        timestamptz,
  retracted_by        uuid references users(id),
  retraction_reason   text,

  created_at          timestamptz not null default now(),

  unique (estimate_id, revision_no)
);

/*
 * EVERYTHING BELOW IS RE-RUNNABLE ON AN EXISTING TABLE.
 *
 * `create table if not exists` is idempotent in the sense that it does not
 * error — and completely inert on a database where an earlier draft of this
 * file already landed. Every column and constraint added since would silently
 * not exist, while the code above assumes them: the insert names `confirmed`
 * (PGRST204), the immutability trigger reads `new.confirmed` (42703 on every
 * update), and the retraction endpoint is dead. The repo convention is an
 * explicit guarded alter per addition, and this is why.
 */
alter table estimate_revisions add column if not exists confirmed         boolean not null default false;
alter table estimate_revisions add column if not exists retracted_at      timestamptz;
alter table estimate_revisions add column if not exists retracted_by      uuid references users(id);
alter table estimate_revisions add column if not exists retraction_reason text;
/**
 * When the desk confirmed, and who.
 *
 * `confirmed` existed with no way to SET it after the row was written: UPDATE is
 * revoked, the immutability trigger permitted only retraction, and PATCH wrote
 * only retraction fields. So "it proposes; the desk confirms on the card" had no
 * implementation — the only way to confirm was to assert it in the same request
 * that created the revision, which is exactly the unreviewed assertion the split
 * exists to prevent.
 */
alter table estimate_revisions add column if not exists confirmed_at timestamptz;
-- Written by the route, which reads the actor from the RLS-scoped client. I had
-- recorded these as blocked on `authenticateRead` not exposing a user id; that
-- was wrong, and `/api/market/private` was already doing it. Recording the
-- mistake because the wrong version of it sat in this file as fact.
alter table estimate_revisions add column if not exists confirmed_by uuid references users(id);

do $$
begin
  -- The revision-number key lives in the inert `create table if not exists`
  -- above, so on a table from an earlier draft it may simply not be there — and
  -- `insertRevision`'s 23505 race detector would then have nothing behind it,
  -- silently losing a concurrent seeding of revision 0 instead of returning 409.
  --
  -- Tested by COLUMN SET, not by name, and scoped with `::regclass` so it is
  -- this table in the search path and no other. A name-only test never matches
  -- the auto-generated name Postgres gives the inline constraint, so it added a
  -- SECOND identical unique index on every fresh install; and an unqualified
  -- `relname` matches a same-named table in any schema, which is the silent skip
  -- being fixed.
  if not exists (
    select 1
    from pg_constraint c
    where c.conrelid = 'estimate_revisions'::regclass
      and c.contype = 'u'
      and (
        select array_agg(a.attname::text order by a.attname)
        from unnest(c.conkey) k
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k
      ) = array['estimate_id', 'revision_no']
  ) then
    alter table estimate_revisions
      add constraint estimate_revisions_no_uniq unique (estimate_id, revision_no);
  end if;

  -- No forks. One child per parent, enforced by the database rather than by the
  -- one client that currently happens to append correctly. NULLS are distinct,
  -- so every estimate keeps its own parentless revision 0.
  if not exists (
    select 1 from pg_constraint c
    where c.conrelid = 'estimate_revisions'::regclass and c.conname = 'estimate_revisions_parent_uniq'
  ) then
    alter table estimate_revisions
      add constraint estimate_revisions_parent_uniq unique (parent_revision_id);
  end if;
  if not exists (
    select 1 from pg_constraint c
    where c.conrelid = 'estimate_revisions'::regclass and c.conname = 'estimate_revisions_source_ck'
  ) then
    alter table estimate_revisions
      add constraint estimate_revisions_source_ck check (source in ('ui_card', 'api', 'worker'));
  end if;
  -- BACKFILL FIRST. `add constraint … check` VALIDATES EXISTING ROWS, and the
  -- earlier POST wrote exactly `confirmed = true, confirmed_at = null` — so on
  -- any database that already ran it, adding the check without this line fails
  -- the whole migration. `created_at` is the honest stamp: it is when the row
  -- was written, which for those rows is when it was confirmed.
  update estimate_revisions
     set confirmed_at = created_at
   where confirmed and confirmed_at is null;

  -- The stamp invariant, enforced for INSERT as well as UPDATE. The trigger
  -- only sees updates, so without this a row could be born confirmed with no
  -- record of when — the state the trigger's own guard forbids, reached through
  -- the insert path.
  if not exists (
    select 1 from pg_constraint c
    where c.conrelid = 'estimate_revisions'::regclass and c.conname = 'estimate_revisions_confirm_ck'
  ) then
    alter table estimate_revisions
      add constraint estimate_revisions_confirm_ck
      check (confirmed = (confirmed_at is not null));
  end if;
  if not exists (
    select 1 from pg_constraint c
    where c.conrelid = 'estimate_revisions'::regclass and c.conname = 'estimate_revisions_retraction_ck'
  ) then
    alter table estimate_revisions
      add constraint estimate_revisions_retraction_ck
      check ((retracted_at is null) = (retraction_reason is null));
  end if;
end $$;

create index if not exists estimate_revisions_estimate_idx
  on estimate_revisions (tenant_id, estimate_id, revision_no);
-- No index on parent_revision_id here: `estimate_revisions_parent_uniq` above is
-- a UNIQUE constraint, and Postgres backs every unique constraint with an index
-- already. A second one costs writes and disk for nothing — the exact mistake
-- the note on the guarded block warns about, made two dozen lines later.

alter table estimate_revisions enable row level security;
drop policy if exists tenant_isolation on estimate_revisions;

/**
 * READ through RLS; WRITE only through the service role.
 *
 * A `for all` policy with only `using` is reused as `with check` on insert, so
 * the sole condition on a write was `tenant_id = current_tenant_id()` — and
 * without an explicit revoke, `authenticated` holds table-wide DML (the same
 * trap 0011 documents). A desk could therefore POST straight to PostgREST with
 * hand-written `edited_fields` and `edit_classes`: labelling a real market
 * correction a `scenario`, or a what-if a `market_correction`, with arbitrary
 * `revision_no`, `source`, `created_by` and `confirmed`. The classifier is
 * advisory, so nothing else was holding this line, and the immutability trigger
 * made every forged row permanent.
 *
 * Reads stay RLS-scoped; the append path runs server-side, where the
 * classification is actually computed.
 */
create policy tenant_isolation on estimate_revisions
  for select using (tenant_id = current_tenant_id());

revoke insert, update, delete on estimate_revisions from anon, authenticated;
grant select on estimate_revisions to anon, authenticated;

/**
 * The chain is IMMUTABLE: revisions may be appended, never rewritten.
 *
 * Enforced here rather than by convention for the same reason thread_state's
 * append-only rule is: a correction history that can be edited is not a history,
 * and every consumer downstream (golden sets, assumption-bias priors, the diff
 * ribbon) is trusting that these rows are what actually happened.
 *
 * UPDATE ONLY — deliberately NOT delete. Covering DELETE looked stricter and
 * would have bricked the parent: `estimate_id` cascades from `estimates`, so a
 * trigger that refuses every delete makes the cascade fail and an estimate can
 * never be removed at all. Deleting an estimate SHOULD take its chain with it —
 * a revision history for a row that no longer exists is not history, it is
 * debris. Direct deletes from a user session are blocked by RLS instead: the
 * tenant policy scopes them, and there is no path in this codebase that issues
 * one.
 */
create or replace function estimate_revisions_immutable()
returns trigger
language plpgsql
as $$
begin
  -- Retraction is the ONE permitted update, and only in one direction. Every
  -- other column must be byte-identical, so "retract" cannot be used as a
  -- disguised rewrite of the inputs, the classes or the confirmation.
  if old.retracted_at is null and new.retracted_at is not null
     and new.id                 is not distinct from old.id
     and new.tenant_id          is not distinct from old.tenant_id
     and new.estimate_id        is not distinct from old.estimate_id
     and new.parent_revision_id is not distinct from old.parent_revision_id
     and new.revision_no        is not distinct from old.revision_no
     and new.inputs             is not distinct from old.inputs
     and new.outputs            is not distinct from old.outputs
     and new.edited_fields      is not distinct from old.edited_fields
     and new.edit_classes       is not distinct from old.edit_classes
     and new.engine_version     is not distinct from old.engine_version
     and new.graph_version      is not distinct from old.graph_version
     and new.created_by         is not distinct from old.created_by
     and new.source             is not distinct from old.source
     and new.confirmed          is not distinct from old.confirmed
     -- Added with the confirmation columns: this branch predates them, so
     -- without these a "retract" could also rewrite when and by whom the row was
     -- confirmed, while `confirmed` itself stayed pinned — an inconsistent row
     -- through the one update the table permits.
     and new.confirmed_at       is not distinct from old.confirmed_at
     and new.confirmed_by       is not distinct from old.confirmed_by
     and new.created_at         is not distinct from old.created_at
  then
    return new;
  end if;

  -- CONFIRMATION is the second permitted update, also one-directional. The row
  -- is otherwise byte-identical, so confirming cannot smuggle in a rewrite of
  -- the inputs or the classes — which is the whole reason confirmation is a
  -- separate act from writing.
  if old.confirmed = false and new.confirmed = true
     and old.retracted_at is null and new.retracted_at is null
     and new.id                 is not distinct from old.id
     and new.tenant_id          is not distinct from old.tenant_id
     and new.estimate_id        is not distinct from old.estimate_id
     and new.parent_revision_id is not distinct from old.parent_revision_id
     and new.revision_no        is not distinct from old.revision_no
     and new.inputs             is not distinct from old.inputs
     and new.outputs            is not distinct from old.outputs
     and new.edited_fields      is not distinct from old.edited_fields
     and new.edit_classes       is not distinct from old.edit_classes
     and new.engine_version     is not distinct from old.engine_version
     and new.graph_version      is not distinct from old.graph_version
     and new.created_by         is not distinct from old.created_by
     and new.source             is not distinct from old.source
     and new.retraction_reason  is not distinct from old.retraction_reason
     -- Pinned here too: confirming must not name a retractor. `retracted_at` is
     -- already required null on both sides, and a `retracted_by` without it
     -- would be a retraction that never happened.
     and new.retracted_by       is not distinct from old.retracted_by

     -- Confirming must RECORD that it happened; a confirmation with no stamp is
     -- indistinguishable from a row that was written confirmed.
     and new.confirmed_at       is not null
     and new.created_at         is not distinct from old.created_at
  then
    return new;
  end if;

  raise exception
    'estimate_revisions is append-only: revision % of estimate % cannot be modified '
    '(a misclassification is retracted, never rewritten; confirmation is a separate act)',
    old.revision_no, old.estimate_id
    using errcode = 'check_violation';
end;
$$;

drop trigger if exists estimate_revisions_immutable_trg on estimate_revisions;
create trigger estimate_revisions_immutable_trg
  before update on estimate_revisions
  for each row execute function estimate_revisions_immutable();

/**
 * A revision's parent must belong to the SAME estimate and tenant.
 *
 * The FK alone only proves the parent exists — it is validated with RLS
 * bypassed, so without this a caller could chain their revision onto another
 * tenant's, and the diff ribbon would render one desk's numbers as the
 * predecessor of another's.
 */
create or replace function estimate_revisions_parent_scope()
returns trigger
language plpgsql
as $$
declare
  p record;
begin
  -- The estimate itself must belong to the inserting tenant.
  --
  -- The route checks this; the DATABASE did not, and FK validation bypasses
  -- RLS, so tenant A could insert (estimate_id = B's estimate, tenant_id = A,
  -- revision_no = 0). The row is invisible to B, but `unique (estimate_id,
  -- revision_no)` is GLOBAL — so B could then never create revision 0 on their
  -- own estimate and would get a permanent conflict against a chain that reads
  -- as empty. It doubled as an existence oracle for estimate ids.
  if not exists (
    select 1 from estimates
    where id = new.estimate_id and tenant_id = new.tenant_id
  ) then
    raise exception 'estimate % does not belong to tenant %', new.estimate_id, new.tenant_id
      using errcode = 'check_violation';
  end if;

  if new.parent_revision_id is null then
    if new.revision_no <> 0 then
      raise exception 'revision % has no parent; only revision 0 may be parentless', new.revision_no
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  select estimate_id, tenant_id, revision_no into p
  from estimate_revisions where id = new.parent_revision_id;

  if not found then
    raise exception 'parent revision % not found', new.parent_revision_id
      using errcode = 'foreign_key_violation';
  end if;
  if p.tenant_id <> new.tenant_id or p.estimate_id <> new.estimate_id then
    raise exception
      'parent revision % belongs to a different estimate or tenant', new.parent_revision_id
      using errcode = 'check_violation';
  end if;
  -- The IMMEDIATE successor, not merely a later one. `>` allowed (rev 1, parent
  -- rev 0) and (rev 2, parent rev 0) to both insert cleanly: `loadChain` orders
  -- by revision_no and renders that as linear, so the ribbon showed rev 1 → rev
  -- 2 as consecutive when rev 2 never saw rev 1 — exactly the fork this file
  -- claims to prevent.
  if new.revision_no <> p.revision_no + 1 then
    raise exception
      'revision % must be the immediate successor of its parent %',
      new.revision_no, p.revision_no
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists estimate_revisions_parent_scope_trg on estimate_revisions;
create trigger estimate_revisions_parent_scope_trg
  before insert on estimate_revisions
  for each row execute function estimate_revisions_parent_scope();
