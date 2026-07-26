-- 0030: desk attribution on the deal tables — the first domino of the desk
-- visibility model (HANDOFF 2026-07-26, Artem's decision).
--
-- The desk boundary is a DISCLOSURE boundary, not an access wall: the model
-- may reason across the whole firm, but what it may SAY differs by layer —
-- own desk verbatim, sibling desks coarsened. Neither layer is possible until
-- "which desk owns this row?" is answerable, and today it is not: only users,
-- client_profiles, chat_threads, proactive_updates, watch_prefs and
-- flip_conditions carry desk_id. This migration makes the question answerable
-- on the nine deal tables.
--
-- THE BACKFILL DECISION (per the HANDOFF split): existing rows get NULL —
-- "unattributed", NEVER guessed. A wrong desk_id is worse than none: Layer 1
-- would quote a sibling's position back to it as its own, which is the exact
-- leak the model exists to prevent. Rows are attributed from the moment the
-- write paths stamp them (secret-gated routes take an optional, tenant-
-- validated desk_id — lib/desk/attribute.ts; the F12 thread surface resolves
-- the acting user's desk and passes it down).
--
-- What deliberately does NOT happen here:
--   - No RLS change. The disclosure boundary lives in retrieval (coarsen at
--     retrieval, never at render), not in row security. Tenant isolation
--     policies are untouched.
--   - No stamping rule for ingest-derived rows (messages/evidence/fixtures).
--     Their desk is knowable only once channel_accounts maps to a user/desk —
--     that mapping belongs to the channels work, not bolted on here.
--
-- Column convention matches users.desk_id / chat_threads.desk_id: nullable
-- uuid references desks(id), no ON DELETE clause. Indexes are partial: the
-- retrieval query is "sibling desks' rows in my tenant", which never wants
-- the (initially: all) NULL rows.

alter table cargo_orders   add column if not exists desk_id uuid references desks(id);
alter table fixtures       add column if not exists desk_id uuid references desks(id);
alter table estimates      add column if not exists desk_id uuid references desks(id);
alter table negotiations   add column if not exists desk_id uuid references desks(id);
alter table evidence       add column if not exists desk_id uuid references desks(id);
alter table messages       add column if not exists desk_id uuid references desks(id);
alter table outreach_log   add column if not exists desk_id uuid references desks(id);
alter table laytime_calcs  add column if not exists desk_id uuid references desks(id);
alter table sof_documents  add column if not exists desk_id uuid references desks(id);

create index if not exists cargo_orders_desk_idx  on cargo_orders  (tenant_id, desk_id) where desk_id is not null;
create index if not exists fixtures_desk_idx      on fixtures      (tenant_id, desk_id) where desk_id is not null;
create index if not exists estimates_desk_idx     on estimates     (tenant_id, desk_id) where desk_id is not null;
create index if not exists negotiations_desk_idx  on negotiations  (tenant_id, desk_id) where desk_id is not null;
create index if not exists evidence_desk_idx      on evidence      (tenant_id, desk_id) where desk_id is not null;
create index if not exists messages_desk_idx      on messages      (tenant_id, desk_id) where desk_id is not null;
create index if not exists outreach_log_desk_idx  on outreach_log  (tenant_id, desk_id) where desk_id is not null;
create index if not exists laytime_calcs_desk_idx on laytime_calcs (tenant_id, desk_id) where desk_id is not null;
create index if not exists sof_documents_desk_idx on sof_documents (tenant_id, desk_id) where desk_id is not null;

comment on column evidence.desk_id is
  'Owning desk; NULL = unattributed, never guessed. Stamped at write by the '
  'creator (tenant-validated via lib/desk/attribute.ts). The disclosure '
  'boundary is enforced at RETRIEVAL by lib/desk/coarsen.ts, not by RLS.';
