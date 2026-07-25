-- 0012: insurance_context baseline (SOW F8).
-- Indicative JWC war-risk AP rates per 7-day transit, dry-bulk desk grade.
-- Flagged assumed (source_ref 'navore-baseline-2026.1') until the desk's own
-- broker quotes and paid premiums accumulate as ground truth — those always
-- win at read time (latest quote_date first).

insert into insurance_context (jwc_area, war_risk_ap_pct, quote_date, source_ref, hull_value_band, per_transit_usd)
select v.area, v.ap, '2026-07-01', 'navore-baseline-2026.1 (assumed)', '25-30M', null
from (values
  ('red_sea',           0.3500),
  ('gulf_of_aden',      0.3000),
  ('indian_ocean_hra',  0.1500),
  ('persian_gulf',      0.2500),
  ('gulf_of_guinea',    0.2000),
  ('black_sea',         0.5000)
) as v(area, ap)
where not exists (
  select 1 from insurance_context i
  where i.jwc_area = v.area and i.source_ref like 'navore-baseline%'
);
