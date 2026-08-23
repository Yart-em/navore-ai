-- 0124 — X52.9 item 1 (X47.B.16): the summer_draft_m semantic lie, named at
-- the schema layer.
--
-- THE LIE: vessels.summer_draft_m reads as the registry summer (load-line)
-- draft. Every value in it is the AIS statics feed's draught_max — the
-- deepest draught the vendor ever OBSERVED her broadcast (0054's column,
-- 0094's statics stage, lib/ais/statics.ts). For most hulls the two are
-- close; for a hull that never reports full load they are not, and an intake
-- priced on "her marks" carried the difference silently.
--
-- THE SHAPE (the cheaper correct one of the two the SOW offers): the column
-- STAYS — too many readers (the pool, the lane, the ballast assessor, the
-- copilot) to rename under them. The honest NAME arrives as this VIEW ALIAS:
-- draught_max_observed_m is what the value IS. A registry-sourced summer
-- draft has no writer today; when one lands it earns its own column and the
-- readers migrate then. Recorded here so nobody "fixes" the lie by renaming
-- under load.
--
-- THE READ-PATH HALF (not SQL): the estimate intake (intakeAtDraft,
-- lib/engine/matching/cargo-spec.ts) flags the value ASSUMED on every basis
-- it prices until a registry summer draft lands.

create or replace view vessel_draught_observed as
select
  imo,
  summer_draft_m     as draught_max_observed_m,
  statics_checked_at as draught_observed_at
from vessels;

comment on view vessel_draught_observed is 'X52.9.1 (X47.B.16): the honest read of vessels.summer_draft_m — every value is the AIS statics feed''s draught_max (the deepest draught OBSERVED broadcast), NOT a registry summer draft. New readers take draught_max_observed_m from here; the physical column stays for the existing readers (renaming under them was the expensive shape, declined).';

comment on column vessel_draught_observed.draught_max_observed_m is 'AIS draught_max as observed (the statics vendor''s figure), aliased off vessels.summer_draft_m. ASSUMED as the summer marks at the estimate intake until a registry summer draft lands.';
comment on column vessel_draught_observed.draught_observed_at is 'When the statics stage last asked the vendor for this hull (0094''s statics_checked_at), hit or miss.';

alter view vessel_draught_observed set (security_invoker = true);

notify pgrst, 'reload schema';
