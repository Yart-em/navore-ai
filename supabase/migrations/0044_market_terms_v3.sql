-- 0044: re-pin the participation gate to the corrected agreement text
-- (session `ui`, 2026-07-27).
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THE TEXT CHANGED
-- ─────────────────────────────────────────────────────────────────────────
-- A round-5 review checked every claim in `lib/market/terms.ts` against the
-- code and found four that were not true of the system a tenant was signing
-- up to:
--
--   1. "commissions always stripped" — no stripping exists anywhere.
--      `lib/market/release.ts` copies `fixtures.terms.text`, an unconstrained
--      LLM free-text field, verbatim into `market_fixtures.terms_headline`,
--      which every participating tenant reads on release.
--   2. "counterparty names ... never leave your private plane" — same channel.
--   3. "its timestamp is bucketed to 15 minutes" — `releaseBucket` applies to
--      `released_at` only. `market_negos.levels[].occurred_at` and
--      `last_event_at` carry the real event time at full precision, with the
--      round number, which is a reconstructable per-counterparty timeline.
--   4. "released 12 hours from fixture time" — the clock starts at END OF DAY
--      UTC, so a real fixture releases between 12 and 36 hours later.
--
-- The text now describes what the code does. The redaction in (1) and (2) is
-- still wanted and is asked for in HANDOFF; when it lands, the caution section
-- comes out and the version bumps again — with a migration, like this one.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THIS MIGRATION IS MANDATORY, NOT HOUSEKEEPING
-- ─────────────────────────────────────────────────────────────────────────
-- `market_participation_ok()` pins the accepted version. Bumping
-- MARKET_TERMS_VERSION in TypeScript WITHOUT this file means every tenant's
-- stored consent is superseded, the gate returns false, and the market plane
-- returns ZERO ROWS to everyone — while the UI cheerfully reports the firm as
-- participating. A silent empty market is the exact failure 0036's header and
-- `lib/read-auth.ts` were both written to prevent, and it is why
-- `tests/migrations.test.ts` fails the build on a bump with no migration. That
-- test caught this bump. It is doing its job; do not weaken it.
--
-- Tenants who accepted `.2` must accept `.3`. That is the point of a version
-- pin: the previous text made promises this one withdraws, and consent to the
-- old wording is not consent to the new. `components/MarketTermsGate.tsx`
-- detects the superseded state and offers re-acceptance.

create or replace function market_participation_ok()
returns boolean
language sql
stable
as $$
  select
    exists (
      select 1 from tenants
      where id = current_tenant_id()
        and market_terms_accepted_at is not null
        and market_terms_version = 'market-terms-2026-07-27.3'
    )
    and exists (
      select 1 from channel_accounts
      where tenant_id = current_tenant_id()
        and status = 'active'
    );
$$;

comment on function market_participation_ok() is
  'X1.7 + X8.1 give-to-get gate: consent to the CURRENT agreement version AND at least one active ingesting inbox. The version literal must be bumped here in the same commit as MARKET_TERMS_VERSION — a bump without this file empties the market plane for every tenant while the UI still reports them as participating.';
