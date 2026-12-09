-- Upload handlers now write through the server after checking the account limit.
revoke insert, update, delete, truncate on public.blog_images from public, anon, authenticated;

-- The old bucket still serves existing images and allows owners to remove them.
-- All new uploads go through the metered media handlers.
create policy "Use the media uploader for new images" on storage.objects
  as restrictive for insert to anon, authenticated
  with check (bucket_id <> 'images');
