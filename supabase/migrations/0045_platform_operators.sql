-- 0045: the operator trust boundary — `platform_operators` (session `ui`, 2026-07-27).
--
-- Market-Execution-SOW X11.1. Everything behind this table is read with the
-- SERVICE ROLE, which bypasses RLS entirely: one row here is standing,
-- cross-tenant read access to every desk on the platform. That inverts the
-- threat model of every other migration in this directory — 0026 through 0044
-- are about keeping tenant A out of tenant B; this one is about keeping
-- everyone out of the key that opens both. So it is written to the strictest
-- shape the repo has: service-role-only, deny by default, and nothing about it
-- inferable from a tenant JWT.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THE KEY IS `user_id` AND NOT AN EMAIL OR A DOMAIN
-- ─────────────────────────────────────────────────────────────────────────
-- An allowlist keyed on email is an allowlist keyed on a field the subject
-- controls: GoTrue lets a user change their own address, and a `@navore.ai`
-- domain rule would additionally be satisfiable by anyone who can receive mail
-- at a name we have not registered. The auth user id is issued by GoTrue, never
-- re-assigned, and is the value the JWT is verified against — so it is the only
-- identifier here that an applicant cannot supply for themselves.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THERE IS NO FOREIGN KEY TO `users`
-- ─────────────────────────────────────────────────────────────────────────
-- `users` is the tenant roster: `tenant_id` is NOT NULL on it. A platform
-- operator is deliberately NOT a member of any tenant — making them one would
-- put them inside a customer's RLS scope and inside that customer's `/api/admin`
-- roster, where an owner could then see (or, before 0026, edit) the operator
-- row. The two identities stay separate, and the price is that this table's
-- `user_id` is validated against GoTrue at authentication time rather than by a
-- constraint. `auth.users` is not referenced either: a public → auth FK ties
-- this file's apply order to GoTrue's own schema, and 0001 already declines that
-- coupling for `users.id` (`-- = auth.users.id`, no FK).

create table if not exists platform_operators (
  -- = auth.users.id. See the header: the one identifier the holder cannot mint.
  user_id     uuid primary key,
  -- Recorded, not resolved on demand. `auth.users` is reachable only through the
  -- service role, so without this an operator roster prints eight hex characters
  -- and nobody can answer "who held cross-tenant read in March" without a
  -- database connection — the same failure 0027's `enabled_by` had until
  -- /api/admin started resolving it.
  email       text,
  -- WHY this human holds it. Same teeth as 0030's `enabled_reason`: cross-tenant
  -- read is a confidentiality decision, and a decision with no recorded reason is
  -- indistinguishable later from an accident. Checked on the TRIMMED value,
  -- because eight spaces defeated exactly this rule once already (0030).
  note        text not null,
  -- The operator (or bootstrap) who granted it. Nullable only for the first row,
  -- which by construction has nobody above it.
  added_by    uuid,
  added_at    timestamptz not null default now(),
  -- SOFT revocation. A DELETE would erase the answer to "who could read this
  -- tenant last quarter" at exactly the moment someone is asking it — which is
  -- usually right after the access is withdrawn. The gate reads
  -- `revoked_at is null`; the history stays.
  revoked_at  timestamptz,
  constraint platform_operators_note_ck check (length(btrim(note)) >= 8)
);

alter table platform_operators enable row level security;

-- `revoke all`, not just DML — the repo idiom for a service-role-only table
-- (0010 for `audit_log`, 0029 for `connect_nonces`). RLS-with-no-policy already
-- default-denies every command for non-bypass roles; the revoke is belt to that
-- braces, so a future blanket re-grant on `public` cannot quietly open it.
--
-- AND NO SELECT POLICY, DELIBERATELY. Read access here would hand any
-- authenticated user the operator roster, by name and email — a target list for
-- the one set of accounts whose compromise reads every tenant on the platform.
-- Nothing in the product needs a tenant to be able to ask this question:
-- `authenticateOperator` runs on the service role, which bypasses both.
revoke all on platform_operators from anon, authenticated;

-- The gate's only lookup: `user_id = ? and revoked_at is null`. Partial, so a
-- revoked row costs nothing to keep.
create unique index if not exists platform_operators_active_idx
  on platform_operators (user_id) where revoked_at is null;

comment on table platform_operators is
  'X11.1 operator allowlist. A row is standing cross-tenant read via the service '
  'role, so: service-role writes only, no read policy (the roster is a target '
  'list), soft revocation only (the record outlives the access). Empty by design '
  'on a fresh schema — an empty allowlist must fail CLOSED, and lib/ops/auth.ts '
  'has no "bootstrap if nobody is enrolled" branch, which is the classic way a '
  'first-run convenience becomes an open door.';

comment on column platform_operators.revoked_at is
  'Set, never deleted. `authenticateOperator` requires it null; the row remains '
  'so an audit six months later can still say who held the key and when.';

-- ─────────────────────────────────────────────────────────────────────────
-- SEEDING
-- ─────────────────────────────────────────────────────────────────────────
-- X11.1 calls this a "seed migration". It ships with NO rows on purpose: a uuid
-- literal committed here is a standing cross-tenant grant in git, applied by
-- every clone of this schema — including preview branches and any local restore
-- of a production dump. The first operator is inserted by hand with the service
-- role, which is also the only credential that could have applied the seed:
--
--   insert into platform_operators (user_id, email, note, added_by)
--   values ('<auth.users.id>', '<addr>', 'founding operator — X11.1 rollout', null);
--
-- There is no ON CONFLICT clause to copy here because there is no statement to
-- copy: if this ever becomes a real seed, give it an explicit column target
-- (`on conflict (user_id) do nothing`) — a bare one cannot infer the partial
-- unique index above (42P10, and tests/migrations.test.ts fails the file).
