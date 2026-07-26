-- 0030: desk_visibility invariants in the database (session `ui`, 2026-07-26).
--
-- 0027 shipped the gate; the admin route now writes it. This closes the gap
-- between the two: everything the route validates in zod is re-validated here,
-- because the route is not the only writer. `desk_visibility` DML is revoked
-- from `authenticated`, which leaves the SERVICE ROLE — and the service role
-- bypasses RLS AND grants AND, if we let it, every rule that lives only in
-- TypeScript. A background job, a repair script or a future session's route
-- can write this table without ever loading `app/api/admin/route.ts`.
--
-- The rule being protected is a confidentiality rule, so "the one caller we
-- have today validates it" is not good enough.

-- ============================================================
-- The coarsening floor. `lib/desk/coarsen.ts` exports HARD_MIN_ROWS = 2 and
-- clamps up to it, so a row with min_rows = 0 or 1 does not actually loosen
-- anything — it just makes the admin screen display a floor the engine never
-- honours. Reject it at the door rather than silently correcting it, so the
-- number a human reads is the number that is enforced.
--
-- Upper bound 50 mirrors the route: a firm has 2-5 desks, so a floor in the
-- hundreds is a typo, and a typo here fails CLOSED (everything withheld) —
-- quiet, and indistinguishable from "there was no signal".
-- ============================================================
alter table desk_visibility drop constraint if exists desk_visibility_min_rows_sane;
alter table desk_visibility add constraint desk_visibility_min_rows_sane
  check (min_rows >= 2 and min_rows <= 50);

-- ============================================================
-- Attribution. Enabling the sibling layer is a confidentiality decision about
-- a firm's internal walls; a decision with no recorded author and no recorded
-- reason is indistinguishable, six months later, from an accident or a
-- migration artefact. If sibling_layer is true, both must be present.
--
-- Deliberately one-directional: turning it OFF requires nothing, because the
-- safe state must never be harder to reach than the unsafe one.
-- ============================================================
alter table desk_visibility drop constraint if exists desk_visibility_enable_attributed;
alter table desk_visibility add constraint desk_visibility_enable_attributed
  check (
    sibling_layer = false
    or (enabled_by is not null and enabled_reason is not null and length(btrim(enabled_reason)) >= 8)
  );

-- ============================================================
-- Tenant coherence. 0027's primary key is `desk_id` alone, and the row also
-- carries `tenant_id` — two facts that can disagree. They must not: the whole
-- gate is "may THIS desk see its siblings", and siblings are defined by
-- tenant. A row claiming desk D belongs to tenant A while `desks` says B would
-- point the sibling query at the wrong firm.
--
-- Postgres cannot express this as a plain CHECK (it would have to read another
-- table), so it becomes a composite FK — which requires a unique key on the
-- referenced side. `desks(id)` is already unique, so (id, tenant_id) is unique
-- for free, and the added index is the one a tenant-scoped desk lookup wants
-- anyway.
-- ============================================================
create unique index if not exists desks_id_tenant_uniq on desks (id, tenant_id);

alter table desk_visibility drop constraint if exists desk_visibility_desk_tenant_fk;
alter table desk_visibility add constraint desk_visibility_desk_tenant_fk
  foreign key (desk_id, tenant_id) references desks (id, tenant_id);

comment on constraint desk_visibility_desk_tenant_fk on desk_visibility is
  'The desk must belong to the tenant named on the same row. Without this, a '
  'service-role write could point one firm''s gate at another firm''s desk — '
  'the same class of bug 0011 closed for watch_prefs and 0026 for '
  'flip_conditions/client_profiles.';
