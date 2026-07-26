-- 0023: estimate revisions — the immutable edit chain behind the Estimate Card.
--
-- Was reserved as 0022, renumbered to 0023: `kimi` shipped 0022_signals_backtest first and theirs was already committed. Renaming an uncommitted file is cheaper than making a committed one move. Assigned here because the load-bearing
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
  created_at          timestamptz not null default now(),

  unique (estimate_id, revision_no)
);

create index if not exists estimate_revisions_estimate_idx
  on estimate_revisions (tenant_id, estimate_id, revision_no);
create index if not exists estimate_revisions_parent_idx
  on estimate_revisions (parent_revision_id);

alter table estimate_revisions enable row level security;
drop policy if exists tenant_isolation on estimate_revisions;
create policy tenant_isolation on estimate_revisions using (tenant_id = current_tenant_id());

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
  raise exception
    'estimate_revisions is append-only: revision % of estimate % cannot be modified',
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
  if new.revision_no <= p.revision_no then
    raise exception
      'revision % must come after its parent %', new.revision_no, p.revision_no
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists estimate_revisions_parent_scope_trg on estimate_revisions;
create trigger estimate_revisions_parent_scope_trg
  before insert on estimate_revisions
  for each row execute function estimate_revisions_parent_scope();
