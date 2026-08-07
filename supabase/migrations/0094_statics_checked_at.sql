-- 0094 — X42.34(S2): the statics trigger widens to ANY-missing-static, and the
-- checked marker keeps vendor-miss hulls from being re-pounded every run.
--
-- The Mundra session proved summer_draft_m never fills for already-sized
-- hulls (the X42.33b trigger fired only on dwt null) — every candidate priced
-- on assumed design draft and no port-draft check ever ran. The statics stage
-- now fires on any missing static (dwt / summer_draft_m / built_year) for a
-- hull NEVER checked, stamps statics_checked_at on every completed
-- vessel_info call (hit OR miss), and re-checks a dwt-less hull only after
-- 30 days (dwt is load-bearing; a vendor that gains her later fills her).

alter table vessels add column if not exists statics_checked_at timestamptz;
comment on column vessels.statics_checked_at is 'X42.34(S2): when vessel_info last answered for this hull (hit or miss). NULL = never checked — the statics-on-sight trigger. A miss stamps it too: no re-pounding vendor-empty hulls.';
