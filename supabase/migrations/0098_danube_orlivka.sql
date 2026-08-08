-- 0098 — the Ukrainian Danube grain berth the gazetteer was missing.
--
-- Found by running a real desk order end to end (2026-08-09): "Min 6300 upto
-- FCC of bulk wheat, 1-2 SB Orlivka, Ukraine, 6.5 m FW or in chopt 7 m max
-- sailing allowed draft, laycan Sulina 16-18 Aug". The order registered with
-- load_port NULL, which means no reachability circle, no sweep and no
-- candidates — a live cargo the system could not work at all.
--
-- Orlivka is a real Danube loading point on the Ukrainian bank opposite
-- Isaccea (Romania), on the same river reach as Izmail (UAIZM, 12 nm
-- downstream) and Reni (UARNI, upstream). The whole reach is already curated
-- at a 7.0 m maximum draft and Orlivka works to the same limit, which is
-- exactly what this order states ("7 m max sailing allowed draft").
--
-- PROVENANCE, stated plainly: this row is CURATED, not a UNECE gazetteer
-- import like its neighbours. The code follows the UN/LOCODE convention for
-- the place (UA + ORL) and the coordinates are the berth's own. If a later
-- UNECE refresh carries an authoritative Orlivka row, it should win —
-- `on conflict do nothing` here means the refresh will simply keep this one,
-- so a refresh that changes the code must reconcile by hand.

insert into ports (unlocode, name, country, geo, max_draft_m)
values ('UAORL', 'Orlivka', 'UA', point(28.4800, 45.3000), 7.0)
on conflict (unlocode) do nothing;

comment on table ports is 'UNECE gazetteer (X42.27b, 17.5k rows) plus curated additions — see 0038 (tz), 0098 (Orlivka). A curated row carries the same shape; its provenance lives in the migration that added it.';
