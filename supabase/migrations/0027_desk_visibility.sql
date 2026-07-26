-- 0027: desk visibility — the toggle and its RLS (session `ui`, 2026-07-26).
--
-- Artem's decision (HANDOFF, this date): the desk boundary is a DISCLOSURE
-- boundary, not an access wall. The model may reason across the whole firm, but
-- what it may SAY differs by layer:
--   Layer 1  own desk      — fully open, quotable verbatim, named.
--   Layer 2  sibling desks — de-identified, reasoning + pointers only.
--
-- THIS MIGRATION SHIPS ONLY THE GATE, DELIBERATELY. Layer 2 cannot be built
-- yet: the deal tables (cargo_orders, fixtures, estimates, negotiations,
-- evidence, messages, outreach_log) carry no `desk_id`, so "which desk owns
-- this fixture?" is unanswerable. The gate lands first so that when the
-- retrieval half arrives it has something to ask, and so the safe default is
-- already in the database rather than in someone's memory.
--
-- WHY DEFAULT OFF. The SOW says desks inside one firm often compete and calls
-- the boundary a feature. Some desks are Chinese-walled by contract or
-- regulation; for those clients a "hint" derived from a sibling desk is still
-- a leak. A firm must opt IN, per desk, with a human recording why.

create table if not exists desk_visibility (
  tenant_id       uuid not null references tenants(id),
  -- The desk being GRANTED the sibling layer (the reader), not the source.
  desk_id         uuid not null references desks(id),
  -- OFF until a human turns it on. Never default true, and never infer it.
  sibling_layer   boolean not null default false,
  /*
   * The floor beneath which a coarsened signal is withheld entirely.
   *
   * Cross-tenant k-anonymity (k>=3 distinct contributors) does NOT transfer
   * here: a firm has 2-5 desks, so k>=3 either blocks everything or, at
   * exactly 3, is attributable anyway. With two desks "another desk is working
   * ECSA supra at ~$33" IS that desk's number. So this is a ROW floor over the
   * underlying facts, not a contributor floor — and it is a coarsening
   * parameter, not a claim of anonymity.
   */
  min_rows        smallint not null default 5,
  -- Recorded, not inferred: who enabled it and the reason they gave.
  enabled_by      uuid references users(id),
  enabled_reason  text,
  updated_at      timestamptz not null default now(),
  primary key (desk_id)
);

alter table desk_visibility enable row level security;

-- Readable by the owning tenant so the UI can show the desk its own setting;
-- writable ONLY by the service role, so enabling the sibling layer must go
-- through the admin route (which checks the owner role) and cannot be done by
-- a tenant JWT straight through PostgREST. Same lesson as 0026: RLS scopes
-- rows, grants scope writes.
drop policy if exists tenant_read on desk_visibility;
create policy tenant_read on desk_visibility
  for select using (
    tenant_id = current_tenant_id()
    and desk_id in (select id from desks where tenant_id = current_tenant_id())
  );
revoke insert, update, delete on desk_visibility from anon, authenticated;

/*
 * The predicate the retrieval layer must call. Returns TRUE only when the
 * reader desk has been explicitly opted in by a human.
 *
 * It is a function rather than a raw join so there is exactly ONE definition
 * of "may this desk see sibling signals" in the system. Two copies of a
 * confidentiality rule drift, and the one that drifts is the one that leaks.
 */
create or replace function desk_sees_siblings(p_desk_id uuid)
returns boolean
language sql
stable
as $$
  select coalesce(
    (select sibling_layer from desk_visibility where desk_id = p_desk_id),
    false                                    -- absent row = OFF, never open
  );
$$;

comment on function desk_sees_siblings(uuid) is
  'Desk visibility Layer 2 gate. FALSE unless a human opted this desk in. '
  'Retrieval must consult this BEFORE fetching sibling rows — sibling data is '
  'anonymised at retrieval, never at render: raw values must never enter the '
  'context window and rely on the model to withhold them.';
