-- 0013: CP clause library seed (SOW F11).
-- Our standard positions for the beachhead CP forms (Gencon/Synacomex class),
-- each with a fallback ladder (negotiation margin) and room for the dispute
-- history the desk accumulates. tenant_id NULL = library default; a tenant's
-- own rows override per slot at compose time.

insert into cp_clauses (tenant_id, clause_text, our_position, fallbacks, dispute_history)
select null, v.clause_text, v.our_position, v.fallbacks::jsonb, '[]'::jsonb
from (values
  ('Laycan / cancelling',
   'Vessel to arrive and tender NOR at {{load_port}} within {{laycan_from}} to {{laycan_to}}. Charterer may cancel if NOR not tendered by cancelling date.',
   '["narrow the window to 3 days", "cancelling +48h with 24h notice"]'),
  ('NOR / notice of readiness',
   'NOR tenderable at any time day or night, berth or anchorage, when vessel is in all respects ready. Turn time {{turn_time_hours}} hours after NOR.',
   '["turn time 6h for handysize", "NOR at berth only if congestion under 24h"]'),
  ('Laytime / handling rates',
   'Laytime for loading and discharging to run at {{rate_mt_day}} metric tons per weather working day of 24 consecutive hours, {{rate_basis_label}}.',
   '["{{rate_mt_day_alt}} mt/day against revised DA", "SHINC at both ends for lumpsum trips"]'),
  ('Demurrage / despatch',
   'Demurrage at USD {{demurrage_per_day}} per day or pro rata, despatch at half demurrage, payable day by day. Demurrage limited to 30 running days.',
   '["despatch free of demurrage claims under $10k with full SoF docs", "limit 45 days against pre-advice"]'),
  ('Freight & payment',
   'Freight at USD {{freight_rate}} per metric ton FIOST, 95% within {{bank_days}} banking days of signed B/L, balance within 30 days of completion with laytime calculations.',
   '["100% on B/L for first-time counterparties", "freight tax for charterer''s account"]'),
  ('Address commission',
   'Address commission {{addcom_pct}}% on gross freight, deductible on payment.',
   '["down to 1.25% for direct owner", "flat fee instead of percentage"]'),
  ('War risk',
   'BIMCO CONWARTIME 2013 (voyage) / VOYWAR 2013 (TC) incorporated. Additional war-risk premiums for JWC-listed transits to be evidenced and borne as per {{war_risk_terms}}.',
   '["owner evidences AP invoice; charterer reimburses 50%", "cap at 0.5% hull per transit"]'),
  ('EU ETS / FuelEU allocation',
   'EU ETS allowances and FuelEU Maritime costs for the voyage to be allocated and settled per BIMCO ETS/FuelEU clauses 2023: charterer to procure and surrender allowances attributable to the voyage.',
   '["owner surrenders, recharge at EUA spot +2%", "annual reconciliation for period trips"]'),
  ('Speed & consumption / CII',
   'BIMCO CII Operations Clause (TC 2022 / Voyage 2023): charterer may request speed/RPM adjustment for CII compliance; vessel warranted capable of {{lad_kn_full}} kn at {{lad_fo_full}} mt/day in good weather.',
   '["eco-speed default with full-speed option at +$0.5k/day", "AIS-verified performance review quarterly"]'),
  ('Sanctions / OFAC',
   'Vessel, owners, managers and cargo to remain free of sanctions per UN/EU/US/UK lists. Mutual right to refuse any port, cargo or party that would expose either side.',
   '["refusal costs split 50/50 when triggered by post-fixture listings"]'),
  ('Strike / labour',
   'General Strike Clause: neither party liable for delay from strikes or lockouts, laytime not to count against charterer for strike periods after NOR.',
   '["demurrage runs at 50% during port strikes"]'),
  ('Deviation / ice',
   'Deviation for saving life and property permitted; ice clause per Gencon 1994 line 108-111.',
   '[]'),
  ('Arbitration / law',
   'This Charter Party to be governed by English law, disputes to London arbitration under LMAA terms, three arbitrators, small-claims track for claims under USD 100,000.',
   '["NY arbitration with AAA", "Singapore SCMA for Far East fixtures"]'),
  ('Agent / broker',
   'Port agents at both ends appointed by owners after consultation with charterer. Brokerage {{brokerage_pct}}% on gross freight to {{broker_name}}.',
   '["brokerage shared on 50/50 for repeat business"]')
) as v(clause_text, our_position, fallbacks)
where not exists (
  select 1 from cp_clauses c where c.tenant_id is null and c.clause_text = v.clause_text
);
