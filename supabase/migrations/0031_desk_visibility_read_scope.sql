-- 0031: narrow who may READ desk_visibility (session `ui`, 2026-07-26).
--
-- Fixes a leak in my own 0027. Its policy scoped reads by TENANT while the
-- comment two lines above claimed it existed "so the UI can show the desk its
-- own setting". Those are not the same rule, and the gap is exactly the kind
-- this feature exists to prevent.
--
-- THE LEAK. `enabled_reason` is free text an owner writes about why one desk is
-- allowed to see another. The admin screen's own placeholder coaches them to
-- write the sensitive version of it — "handy and supra share a book under one
-- head, agreed with both desk heads". Under 0027 any analyst in the firm could
-- read every desk's reason: through /api/admin, which has no role check, or
-- straight through PostgREST (`GET /rest/v1/desk_visibility?select=*`), since
-- 0027 revoked only DML and left SELECT granted to `authenticated`.
--
-- In a product whose stated premise is that desks inside one firm COMPETE, an
-- owner's private note about desk B's commercial arrangements being readable by
-- desk A's staff is an intra-firm disclosure — a smaller instance of the same
-- boundary the table was created to defend.
--
-- THE RULE NOW: you may read the row for your OWN desk, and an owner may read
-- them all. Nothing else.

drop policy if exists tenant_read on desk_visibility;
create policy tenant_read on desk_visibility
  for select using (
    tenant_id = current_tenant_id()
    and desk_id in (select id from desks where tenant_id = current_tenant_id())
    and (
      -- your own desk's setting: you are entitled to know what your desk can see
      desk_id in (select desk_id from users where id = auth.uid() and tenant_id = current_tenant_id())
      -- or you run the firm, and the whole point of the admin screen is the
      -- firm-wide picture: which of our desks can currently see the others
      or exists (
        select 1 from users
        where id = auth.uid() and tenant_id = current_tenant_id() and role = 'owner'
      )
    )
  );

-- Two notes on the shape.
--
-- `auth.uid()` is new to this schema — every other policy uses
-- `current_tenant_id()`, which reads a JWT claim. It is safe: `users.id` IS the
-- auth user id (see the invite path in /api/admin), and /api/admin already
-- depends on that identity via `auth.getUser()`.
--
-- 0001 defines `current_desk_id()`, reading a `desk_id` JWT claim, and that
-- would be cheaper than this subquery. Deliberately not used: the claim exists
-- only if the access-token hook emits it, and `read-auth.ts` hard-fails on a
-- missing `tenant_id` but knows nothing about `desk_id` — so a desk claim that
-- silently stopped being minted would make this predicate quietly false and
-- then, one refactor later, quietly true. The users table is the record of who
-- sits on which desk, 0026 revoked its DML, and that is the thing to ask.
--
-- No recursion risk: this policy reads `users`, whose own policy (0026) is a
-- plain `tenant_id = current_tenant_id()` and does not read back.

comment on table desk_visibility is
  'Per-desk opt-in to the sibling layer. Readable by the desk itself and by '
  'firm owners only — `enabled_reason` is an owner''s private note about one '
  'desk''s arrangements and must not be readable by a competing desk in the '
  'same firm (0031). Writable only by the service role (0027).';
