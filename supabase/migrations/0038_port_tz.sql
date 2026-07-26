-- 0038: port-local calendars (Market-Execution-SOW X7.1) — the laytime
-- engine takes an IANA timezone from the port table; weekend/SATPM/holiday
-- walls are computed in PORT LOCAL time, never guessed from UTC. Ports left
-- NULL are honest: a wall basis at an unzoned port is a LaytimeError, not a
-- UTC answer.

alter table ports add column if not exists tz_name text;

-- Curated zones for the ports the beachhead lanes actually call (IANA names).
-- Extend as lanes grow — a wrong zone is worse than none (none throws loudly).
update ports set tz_name = 'Europe/Amsterdam' where unlocode in ('NLRTM', 'NLAMS');
update ports set tz_name = 'Europe/Brussels' where unlocode in ('BEANR');
update ports set tz_name = 'Europe/London'    where unlocode in ('GBLGP', 'GBFXT', 'GBIMM');
update ports set tz_name = 'Europe/Berlin'    where unlocode in ('DEHAM', 'DEBRV');
update ports set tz_name = 'Europe/Paris'     where unlocode in ('FRLEH', 'FRDKK');
update ports set tz_name = 'Europe/Madrid'    where unlocode in ('ESALG', 'ESBIO', 'ESBCN');
update ports set tz_name = 'Europe/Gibraltar' where unlocode in ('GIGIB');
update ports set tz_name = 'Europe/Rome'      where unlocode in ('ITGOA', 'ITRAN');
update ports set tz_name = 'Europe/Istanbul'  where unlocode in ('TRISK', 'TRIST', 'TRCAN');
update ports set tz_name = 'Europe/Athens'    where unlocode in ('GRPIR', 'GRTHS');
update ports set tz_name = 'Europe/Helsinki'  where unlocode in ('FIHEL');
update ports set tz_name = 'Europe/Stockholm' where unlocode in ('SEGOT', 'SESTO');
update ports set tz_name = 'Europe/Copenhagen' where unlocode in ('DKAAR', 'DKCPH', 'DKSKA');
update ports set tz_name = 'Europe/Oslo'      where unlocode in ('NOMOL');
update ports set tz_name = 'Europe/Riga'      where unlocode in ('LVVNT', 'LVRIX');
update ports set tz_name = 'Europe/Tallinn'   where unlocode in ('EETLL');
update ports set tz_name = 'Europe/Warsaw'    where unlocode in ('PLGDY');
update ports set tz_name = 'Europe/Volgograd' where unlocode in ('RULED', 'RUVRZ');
update ports set tz_name = 'Asia/Singapore'   where unlocode in ('SGSIN');
update ports set tz_name = 'Asia/Dubai'       where unlocode in ('AEFUJ', 'AEJEA', 'AEAUH');
update ports set tz_name = 'Asia/Kolkata'     where unlocode in ('INNSA', 'INBOM', 'INCCU', 'INVTZ', 'INENR', 'INKND');
update ports set tz_name = 'Asia/Shanghai'    where unlocode in ('CNSHA', 'CNNGB', 'CNTAO', 'CNDLC', 'CNXMN', 'CNYTN');
update ports set tz_name = 'Asia/Tokyo'       where unlocode in ('JPYOK', 'JPKOB', 'JPCHB');
update ports set tz_name = 'Asia/Seoul'       where unlocode in ('KRPUS', 'KRINC');
update ports set tz_name = 'Asia/Jakarta'     where unlocode in ('IDJKT', 'IDSUB');
update ports set tz_name = 'Asia/Ho_Chi_Minh' where unlocode in ('VNSGN', 'VNHPH', 'VNVUT');
update ports set tz_name = 'Australia/Sydney' where unlocode in ('AUSYD', 'AUNTL');
update ports set tz_name = 'Australia/Perth'  where unlocode in ('AUFRE', 'AUKWI', 'AUDAM');
update ports set tz_name = 'America/Sao_Paulo' where unlocode in ('BRSSZ', 'BRRIO', 'BRPNG', 'BRRIG', 'BRSUA', 'BRITQ');
update ports set tz_name = 'America/Argentina/Buenos_Aires' where unlocode in ('ARBUE', 'ARROS', 'ARSFE');
update ports set tz_name = 'America/Santiago' where unlocode in ('CLVAP', 'CLSAI');
update ports set tz_name = 'America/Lima'     where unlocode in ('PECLL');
update ports set tz_name = 'America/Guayaquil' where unlocode in ('ECGYE');
update ports set tz_name = 'America/Bogota'   where unlocode in ('COBAQ', 'COCTG');
update ports set tz_name = 'America/Caracas'  where unlocode in ('VELAG');
update ports set tz_name = 'America/Mexico_City' where unlocode in ('MXVER', 'MXATM');
update ports set tz_name = 'America/New_York' where unlocode in ('USNYC', 'USBAL', 'USNOR', 'USSAV', 'USPHI');
update ports set tz_name = 'America/Chicago'  where unlocode in ('USHOU', 'USMSY', 'USMOB', 'USCRP', 'USTBO', 'USGLS');
update ports set tz_name = 'America/Los_Angeles' where unlocode in ('USLAX', 'USLGB', 'USOAK', 'USSEA', 'USPDX', 'USVAN');
update ports set tz_name = 'America/Halifax'  where unlocode in ('CAHAL');
update ports set tz_name = 'America/St_Johns' where unlocode in ('CASJF');
update ports set tz_name = 'Africa/Cairo'     where unlocode in ('EGALY', 'EGSUZ', 'EGPSD');
update ports set tz_name = 'Africa/Casablanca' where unlocode in ('MACAS');
update ports set tz_name = 'Africa/Algiers'   where unlocode in ('DZALG');
update ports set tz_name = 'Africa/Lagos'     where unlocode in ('NGLOS', 'NGPHC');
update ports set tz_name = 'Africa/Johannesburg' where unlocode in ('ZACPT', 'ZADUR', 'ZARCB');
update ports set tz_name = 'Africa/Dar_es_Salaam' where unlocode in ('TZDAR');
update ports set tz_name = 'Africa/Nairobi' where unlocode in ('KEMBA');

-- Black Sea basin + MEG (the 0009 beachhead lanes call these; unzoned would
-- throw on first wall-basis use — fail-closed, but the lane dies anyway)
update ports set tz_name = 'Europe/Moscow' where unlocode in ('RUROV', 'RUNVS');
update ports set tz_name = 'Europe/Kiev' where unlocode in ('UAODS', 'UAYUZ');
update ports set tz_name = 'Europe/Sofia' where unlocode in ('BGVAR');
update ports set tz_name = 'Europe/Bucharest' where unlocode in ('ROCND');
update ports set tz_name = 'Asia/Dubai' where unlocode in ('AERUW');
update ports set tz_name = 'Asia/Riyadh' where unlocode in ('SADMM', 'SAJED', 'SAJUB', 'SAYNB');
update ports set tz_name = 'Asia/Baghdad' where unlocode in ('IQUQR');
update ports set tz_name = 'Asia/Kolkata' where unlocode in ('INMAA');

comment on column ports.tz_name is
  'IANA zone for port-local laytime calendars (X7.1). NULL = unzoned: wall '
  'bases throw LaytimeError rather than a UTC guess.';
