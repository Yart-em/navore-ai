-- 0096 — X46.1(a): type-first discovery. The vendor's type= param is REJECTED
-- on probe evidence (60 false drops / 10 false keeps, 2026-07-29); the client
-- boundary on type_specific is probe-trustworthy. The tag persists on the
-- registry row so S3 and the statics buyer can gate without a vendor call.

alter table vessels add column if not exists type_text text;
alter table vessels add column if not exists type_specific text;
comment on column vessels.type_specific is 'X46.1(a): the vendor type_specific tag at discovery (null-fill only). The dry-cargo boundary reads it client-side — cruise/offshore hulls never again rank in a normal cohort or buy statics.';
