-- Ablam Kariyer: per-announcement extractions (12.12.2026).
--
-- Opus reads an announcement once, with all its site copies, and returns its posts and
-- conditions as structured data with verbatim quotes (lib/kariyer-cikarim.ts). The row
-- is keyed by a hash of the prompt version plus the exact text the model read, so a
-- re-score of the same text reuses it at no cost, and a changed text (a copy re-read,
-- a new copy joining) gets a fresh extraction. ilan_idler lists the ads it covers.
--
-- Until this file runs the worker still extracts and scores with the result; it only
-- cannot store it (it logs that once per run). Safe to run more than once.

create table if not exists kariyer_cikarimlar (
  metin_ozeti  text primary key,
  ilan_idler   uuid[] not null default '{}',
  cikarim      jsonb not null,
  surum        integer not null,
  model        text,
  maliyet_usd  numeric,
  sure_sn      integer,
  olusturuldu  timestamptz not null default now()
);

create index if not exists kariyer_cikarimlar_ilan_idler_idx on kariyer_cikarimlar using gin (ilan_idler);

-- RLS: same pattern as the other kariyer tables (db/kariyer.sql), behind the site gate
alter table kariyer_cikarimlar enable row level security;
drop policy if exists "kariyer_cikarimlar_public_all" on kariyer_cikarimlar;
create policy "kariyer_cikarimlar_public_all" on kariyer_cikarimlar for all using (true) with check (true);
