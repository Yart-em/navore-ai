-- 0048: ops_incidents — the anomalies tab's state (Market-Execution-SOW X11.3
-- tab 5 + X11.4; session `copilot`, 2026-07-27).
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY A TABLE AT ALL, WHEN THE DETECTORS ARE PURE
-- ─────────────────────────────────────────────────────────────────────────
-- The detectors in `lib/ops/detect.ts` recompute the world every cycle and are
-- stateless by design. Three things cannot be recomputed and are the entire
-- reason this table exists:
--
--   first_seen     — "how long has this been true" is the first question anyone
--                    asks about an incident, and a stateless detector can only
--                    ever answer "since now".
--   acked_by/at    — an operator saying "seen, I am on it". Without it, a real
--                    incident is indistinguishable from an ignored one, and the
--                    tab re-shouts the same four rows every cycle until nobody
--                    reads it.
--   resolved_at    — the AUTO-RESOLVE half of X11 acceptance #1: "kill the
--                    cron → incident; restore → auto-resolves". A cockpit that
--                    can raise an alarm but not clear one accumulates a
--                    permanent wall of fixed problems, which is the same
--                    unreadable screen as no cockpit.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THE PRIMARY KEY IS `incident_key`, AND WHY THERE IS NO SURROGATE id
-- ─────────────────────────────────────────────────────────────────────────
-- An operator incident is a CONDITION THAT PERSISTS, not an event that
-- happened. `detect.ts` builds `incident_key = '<detector>:<subject>'` and holds
-- it stable across cycles precisely so that a worker dead over a weekend is ONE
-- row with count 2,880 rather than 2,880 rows burying the four incidents that
-- matter. A surrogate `id` with a UNIQUE index on `incident_key` would be the
-- same constraint wearing a costume — but it would also make it possible to
-- INSERT without naming the conflict target, and the day someone does, the
-- dedup guarantee is gone and the tab is a scroll. The key IS the identity, so
-- it is the key.
--
-- The fold itself (first/last seen, count, max-severity) is computed by
-- `foldIncidents()` in TypeScript, tested in `tests/ops-detect.test.ts`, and
-- written here as an already-decided shape. Deliberately NOT an upsert
-- expression with `greatest(...)`/`excluded.count + 1` scattered across it: SQL
-- nobody can execute in a unit test is where dedup rules go to rot.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THIS TABLE IS OPERATOR-ONLY, WITH NO POLICY AT ALL
-- ─────────────────────────────────────────────────────────────────────────
-- Its rows are a cross-tenant fault map: `subject` carries tenant ids and
-- channel-account ids, `facts` carries per-tenant extraction failure rates and
-- quarantine counts, and `title`/`note` say which desk is being targeted by an
-- injection campaign. Tenant A reading tenant B's quarantine spike is a
-- disclosure with no product justification whatsoever.
--
-- So: RLS on, ZERO policies (RLS-with-no-policy default-denies every command
-- for non-bypass roles), plus `revoke all` — the repo idiom for a
-- service-role-only table (0010 audit_log, 0029 connect_nonces, 0045
-- platform_operators, 0046 worker_runs). The revoke matters on its own, because
-- 0026's lesson is that RLS scopes ROWS while GRANTS scope COLUMNS and
-- PostgREST is a parallel door onto every table in `public`: a `for select`
-- policy added later by someone thinking "operators need to read it" would open
-- this to every authenticated tenant JWT, since a policy cannot tell an
-- operator from a broker — the operator gate lives in `lib/ops/auth.ts` and
-- runs on the service role, which bypasses both.
--
-- There is consequently no `create policy` statement in this file, so the house
-- rule that every one must be preceded by `drop policy if exists` (42710, and
-- `tests/migrations.test.ts` enforces it) is satisfied in its strongest form:
-- there is nothing to drop because there is nothing to create.
--
-- Every statement below is `if not exists` / `create or replace`-shaped: the
-- consolidated apply file is ONE transaction, and an unguarded statement here
-- would roll back every later migration in the paste (0039's two unguarded
-- `add constraint`s did exactly that to eight files). All constraints are
-- INLINE in the create-table body for the same reason — `alter table … add
-- constraint` has no `if not exists` in Postgres.

create table if not exists ops_incidents (
  -- '<detector>:<subject>' from `incidentKeyOf()`. Parsed by splitting on the
  -- FIRST colon: a subject may itself contain colons (a provider-qualified
  -- account id), the detector name never does.
  incident_key text primary key,

  -- Denormalised out of the key on purpose. The tab filters by detector and an
  -- operator greps by subject; deriving either with `split_part(incident_key,
  -- ':', 1)` in every query is a STABLE expression in a WHERE clause and, worse,
  -- puts the key's grammar in a dozen places instead of one.
  detector     text not null,
  subject      text not null,

  -- operational | security | contractual. Not decoration: `security` is an
  -- active attempt against the system and `contractual` means we are in breach
  -- of an embargo ladder a desk signed. The tab sorts on it so neither can be
  -- filed next to a queue-depth blip.
  kind         text not null default 'operational',

  -- 1 thin evidence · 2 solid single observation · 3 sustained or unambiguous.
  -- Stored as the HIGHEST ever observed for this incident (the fold's rule): an
  -- incident that escalated to 3 and then briefly reads 2 must not quietly
  -- de-escalate itself back below the paging line.
  severity     smallint not null,

  -- Whether this incident is in X11.4's paging set AND cleared the severity
  -- floor. Persisted rather than re-derived so the record says what was decided
  -- at the time, not what today's `PAGING_DETECTORS` would decide.
  pages        boolean not null default false,

  -- The LATEST observation's wording. An operator opening the tab needs the
  -- CURRENT state ("silent 41h"), never the first one ("silent 21m").
  title        text not null,
  note         text not null,

  -- Typed facts for deterministic rendering, and the provenance behind them.
  -- NEVER message bodies or extracted evidence payloads — X11.1's redaction
  -- rule binds this table exactly as it binds the views, and this is the one
  -- ops table a worker writes unattended, so nothing here is reviewed by a
  -- human before it lands.
  facts        jsonb not null default '{}'::jsonb,
  source_refs  jsonb not null default '{}'::jsonb,

  first_seen   timestamptz not null,
  last_seen    timestamptz not null,
  -- Detection CYCLES that observed the condition — not observations of a
  -- thing. 2,880 here is one dead cron over a weekend, not 2,880 faults.
  count        integer not null default 1,

  -- = auth.users.id of the operator, matching platform_operators.user_id. No FK,
  -- for 0045's reason: an operator is deliberately not a row in `users`, and a
  -- public → auth FK ties this file's apply order to GoTrue's schema.
  acked_by     uuid,
  acked_at     timestamptz,

  -- Set by the DETECTOR CYCLE when the condition stops firing, or by an
  -- operator through POST /api/ops/anomalies. Cleared — along with the ack — if
  -- the same condition fires again, because a recurrence is a new incident that
  -- nobody has yet looked at, and inheriting a stale acknowledgement is how a
  -- flapping fault becomes invisible.
  resolved_at  timestamptz,

  updated_at   timestamptz not null default now(),

  constraint ops_incidents_severity_ck check (severity between 1 and 3),
  constraint ops_incidents_count_ck    check (count >= 1),
  constraint ops_incidents_kind_ck     check (kind in ('operational', 'security', 'contractual')),
  -- An incident cannot end before it began, and cannot be resolved before it
  -- was first seen. Both have been produced by clock skew between a serverless
  -- region and Postgres, and a negative duration renders as a nonsense age in
  -- the tab rather than as an error anyone notices.
  constraint ops_incidents_window_ck   check (last_seen >= first_seen),
  constraint ops_incidents_resolve_ck  check (resolved_at is null or resolved_at >= first_seen),
  -- An ack without an acker (or the reverse) is a half-written state that reads
  -- to the tab as "someone has this" while naming nobody.
  constraint ops_incidents_ack_ck      check ((acked_by is null) = (acked_at is null))
);

-- THE tab query: open incidents, worst first. Partial on `resolved_at is null`
-- because a healthy platform accumulates resolved rows forever (they are the
-- record of what broke and when — never deleted) and the open set stays small.
create index if not exists ops_incidents_open_idx
  on ops_incidents (severity desc, last_seen desc) where resolved_at is null;

-- The detector cycle's own read: "which incidents for this detector are open",
-- which is what auto-resolve is computed against.
create index if not exists ops_incidents_detector_idx
  on ops_incidents (detector, resolved_at, last_seen desc);

-- "What was open on this desk last Tuesday" — the postmortem access path, over
-- resolved rows too, hence not partial.
create index if not exists ops_incidents_subject_idx
  on ops_incidents (subject, last_seen desc);

alter table ops_incidents enable row level security;

-- See the header: no policy, and the revoke is the belt to RLS's braces. If RLS
-- is ever disabled by accident, or a blanket re-grant on `public` lands (the
-- Supabase default that 0026 spent a whole migration undoing), this still holds.
revoke all on ops_incidents from anon, authenticated;

comment on table ops_incidents is
  'X11.3 tab 5 / X11.4: one row per operator INCIDENT (a condition that '
  'persists), keyed on detector:subject so a worker dead over a weekend is one '
  'row with a count rather than 2,880 rows. Written only by the detector cycle '
  'in GET /api/ops/anomalies and by operator acks in POST; read only through '
  'the X11.1 operator gate, which runs on the service role. Cross-tenant fault '
  'data — tenant ids, per-desk failure rates, which desk is under an injection '
  'campaign — so: RLS on, no policies, all grants revoked.';

comment on column ops_incidents.resolved_at is
  'Auto-resolve (X11 acceptance #1): the detector cycle sets this when the '
  'condition no longer fires, so a fixed cron clears its own alarm. Set ONLY '
  'when that cycle actually determined the condition — a detector whose inputs '
  'could not be read leaves its incidents open, because failing to determine a '
  'state is not the same as observing a healthy one, and a cockpit that '
  'confuses the two goes green during exactly the outage it exists for.';

comment on column ops_incidents.count is
  'Detection cycles that have observed this condition, from foldIncidents(). '
  'Not a count of faults and not a count of rows — the whole point of the fold '
  'is that those are different numbers.';

comment on column ops_incidents.facts is
  'Typed facts for deterministic rendering (X11.1: metadata and actions, never '
  'content). No message bodies, no evidence payloads, no audit_log.tool_call. '
  'Nothing counted here may include rows excluded by the P&C rule (X8.2): a '
  'count is a disclosure, and "3 rows withheld" tells an operator the desk has '
  'claimed P&C on a live deal just as loudly as showing them would.';
