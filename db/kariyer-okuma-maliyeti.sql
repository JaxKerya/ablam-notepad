-- Ablam Kariyer: what a scan's visual reads cost (scanned PDFs and image files read by
-- Claude, worker/kaynaklar/belge.ts). worker/ana.ts writes it on the scan's row and
-- worker/degerlendir.ts bugunkuHarcama adds the day's rows to the daily cap
-- (GUNLUK_MALIYET_USD). Until this is run the worker only logs the spend.
--
-- Safe to run more than once. No policy change: the table's existing rules apply.

alter table kariyer_taramalar
  add column if not exists okuma_maliyet numeric not null default 0;

comment on column kariyer_taramalar.okuma_maliyet is
  'USD spent on visual reads (scanned PDFs, image files) during this scan';

-- PostgREST caches the schema; without this the new column is unknown to the API for a while
notify pgrst, 'reload schema';
