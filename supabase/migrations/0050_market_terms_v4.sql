-- 0050: re-pin the participation gate to the agreement text that describes
-- the shipped terms_headline redaction (session `ui`, 2026-07-27).
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THE TEXT CHANGED
-- ─────────────────────────────────────────────────────────────────────────
-- 0044 withdrew a promise rather than let it stand unverified. The `.3` text
-- said, of the free-text headline line copied into `market_fixtures`:
--
--     "We are building the redaction. Until it ships we will not tell you the
--      line is clean, because we would be telling you something we have not
--      verified."
--
-- It has shipped — `lib/market/redact.ts`, applied at the single place that
-- writes the field (`lib/market/release.ts`, at release time only, so a desk's
-- own view of its own line is unchanged). Verified before this bump: that is
-- the only write path to `terms_headline` in the tree.
--
-- The section was REWRITTEN, not deleted. Deleting it would have restored the
-- promise `.3` withdrew, and that promise is still not fully true: the wall
-- catches MARKERS — commissions, `acct` / `a/c` / `c/o` / "for account of",
-- colon-led naming, emails, phones — and a party name written with no marker
-- has no marker to catch. "Cargill at 12.50" reads to a deterministic rule
-- exactly like a port or a vessel would. The redactor's own header says so,
-- and the agreement now says so too, in the same words a reader can check.
--
-- Net effect for a tenant: the line is materially safer than under `.3`, and
-- the residual is named rather than implied. The P&C escape hatch remains the
-- answer for a deal that cannot tolerate that residual.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THIS MIGRATION IS MANDATORY, NOT HOUSEKEEPING
-- ─────────────────────────────────────────────────────────────────────────
-- `market_participation_ok()` pins the accepted version. Bumping
-- MARKET_TERMS_VERSION in TypeScript WITHOUT this file means every tenant's
-- stored consent is superseded, the gate returns false, and the market plane
-- returns ZERO ROWS to everyone — while the UI reports the firm as
-- participating. `tests/migrations.test.ts` fails the build on a bump with no
-- matching migration, which is what produced this file. Do not weaken it.
--
-- ⚠️ CONSEQUENCE, STATED PLAINLY: every tenant who accepted `.3` must accept
-- `.4` before they read the market plane again. That is what a version pin is
-- for — consent is to a specific document, and this document makes a different
-- statement about what leaves their desk. `components/MarketTermsGate.tsx`
-- detects the superseded state and offers re-acceptance; the consent route
-- returns 409 on an acceptance of superseded text.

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
        and market_terms_version = 'market-terms-2026-07-27.4'
    )
    and exists (
      select 1 from channel_accounts
      where tenant_id = current_tenant_id()
        and status = 'active'
    );
$$;

comment on function market_participation_ok() is
  'X1.7 + X8.1 give-to-get gate: consent to the CURRENT agreement version AND at least one active ingesting inbox. The version literal must be bumped here in the same commit as MARKET_TERMS_VERSION — a bump without this file empties the market plane for every tenant while the UI still reports them as participating.';
