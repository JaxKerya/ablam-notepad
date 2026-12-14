-- Ablam Kariyer: copies of announcement PDFs whose source has no lasting per-ad link.
-- Kamu İlan (kamuilan.sbb.gov.tr) issues a new `kod` link on every page load and serves
-- the PDF only to a request coming from its own page, so a stored link could only be the
-- home page. The worker (worker/kaynaklar/belgedepo.ts) copies the PDF it already
-- downloads here and stores the copy's address as the ad's url.
-- The files are public official announcements (no personal data); like the "youtube"
-- bucket, the bucket is publicly readable and written with the anon key. Only PDFs, at
-- most 20 MB each. The worker deletes a copy 60 days after its ad's deadline (never
-- one of an ad she applied to).
-- Run once in the Supabase SQL editor.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('kariyer-belgeler', 'kariyer-belgeler', true, 20971520, array['application/pdf'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Files are named after their content (kamuilan/<id>-<hash>.pdf) and never replaced, so
-- there is no update policy: nobody can swap the content behind a stored link. Deleting is
-- allowed only for files older than 30 days (the clean-up removes copies of long-expired ads).
drop policy if exists "kariyer_belgeler_read"   on storage.objects;
drop policy if exists "kariyer_belgeler_write"  on storage.objects;
drop policy if exists "kariyer_belgeler_update" on storage.objects;
drop policy if exists "kariyer_belgeler_delete" on storage.objects;
create policy "kariyer_belgeler_read"   on storage.objects for select using (bucket_id = 'kariyer-belgeler');
create policy "kariyer_belgeler_write"  on storage.objects for insert with check (bucket_id = 'kariyer-belgeler' and name like 'kamuilan/%.pdf');
create policy "kariyer_belgeler_delete" on storage.objects for delete
  using (bucket_id = 'kariyer-belgeler' and name like 'kamuilan/%' and created_at < now() - interval '30 days');
