-- 0042: port-tz data corrections (bug-bounty batch G) — for databases that
-- applied 0038 BEFORE its zone strings were fixed. 0038 itself carries the
-- corrected data; this file repairs applied state. All statements are
-- idempotent plain UPDATEs.
--
--   1. Asia/Ho_Chi_Minh_City never existed in the IANA tzdb (every wall-basis
--      calc at VN ports threw LaytimeError — loud, but the lane was dead).
--   2. Three mis-keyed UN/LOCODEs that silently matched zero rows and left
--      Antwerp / Mombasa / Richards Bay unzoned.
--   3. The Black Sea basin + MEG beachhead lanes, unzoned in the first pass.

update ports set tz_name = 'Asia/Ho_Chi_Minh' where tz_name = 'Asia/Ho_Chi_Minh_City';
update ports set tz_name = 'Asia/Ho_Chi_Minh' where unlocode in ('VNSGN', 'VNHPH', 'VNVUT') and tz_name is null;

update ports set tz_name = 'Europe/Brussels' where unlocode = 'BEANR' and tz_name is null;
update ports set tz_name = 'Africa/Nairobi' where unlocode = 'KEMBA' and tz_name is null;
update ports set tz_name = 'Africa/Johannesburg' where unlocode = 'ZARCB' and tz_name is null;

update ports set tz_name = 'Europe/Moscow' where unlocode in ('RUROV', 'RUNVS') and tz_name is null;
update ports set tz_name = 'Europe/Kiev' where unlocode in ('UAODS', 'UAYUZ') and tz_name is null;
update ports set tz_name = 'Europe/Sofia' where unlocode = 'BGVAR' and tz_name is null;
update ports set tz_name = 'Europe/Bucharest' where unlocode = 'ROCND' and tz_name is null;
update ports set tz_name = 'Asia/Dubai' where unlocode = 'AERUW' and tz_name is null;
update ports set tz_name = 'Asia/Riyadh' where unlocode in ('SADMM', 'SAJED', 'SAJUB', 'SAYNB') and tz_name is null;
update ports set tz_name = 'Asia/Baghdad' where unlocode = 'IQUQR' and tz_name is null;
update ports set tz_name = 'Asia/Kolkata' where unlocode = 'INMAA' and tz_name is null;
