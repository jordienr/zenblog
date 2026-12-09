-- Only server-side upload handlers may reserve space or look up another account.
create function public.media_storage_usage(account_id uuid)
returns table (used_bytes bigint, limit_bytes bigint)
language sql stable security invoker set search_path = ''
as $$
  with owned as (
    select id from public.blogs where user_id = account_id
  )
  select
    (select coalesce(sum(i.size_in_bytes), 0) from public.blog_images i
      join owned b on b.id = i.blog_id) +
    (select coalesce(sum((o.metadata->>'size')::bigint), 0) from storage.objects o
      join owned b on b.id::text = split_part(o.name, '/', 1) where o.bucket_id = 'images'),
    case when exists (
      select 1 from public.subscriptions where user_id = account_id
        and plan = 'pro' and status in ('active', 'trialing', 'past_due')
    ) then null::bigint else 800000000::bigint end;
$$;

create function public.reserve_media_upload(
  account_id uuid, target_blog uuid, object_name text, media_type text, byte_count bigint
) returns void
language plpgsql volatile security invoker set search_path = ''
as $$
declare
  usage record;
begin
  if byte_count is null or byte_count <= 0 or not exists (
    select 1 from public.blogs where id = target_blog and user_id = account_id
  ) then
    raise exception 'Invalid media reservation';
  end if;

  -- Hold the lock through insertion so two uploads cannot spend the same space.
  perform pg_advisory_xact_lock(hashtextextended(account_id::text, 0));
  select * into strict usage from public.media_storage_usage(account_id);
  if usage.limit_bytes is not null then
    if byte_count > 5242880 then
      raise exception using errcode = 'PZ005', message = 'Free uploads can be up to 5 MB each. Upgrade to Pro for larger files.';
    end if;
    if byte_count > usage.limit_bytes - usage.used_bytes then
      raise exception using errcode = 'PZ800', message = 'This upload would exceed your 800 MB of Free media storage. Upgrade to Pro to upload more.';
    end if;
  end if;
  insert into public.blog_images (blog_id, file_name, content_type, size_in_bytes, upload_status, is_video)
    values (target_blog, object_name, media_type, byte_count, 'pending', media_type like 'video/%');
end;
$$;

revoke all on function public.media_storage_usage(uuid),
  public.reserve_media_upload(uuid, uuid, text, text, bigint) from public, anon, authenticated;
grant execute on function public.media_storage_usage(uuid),
  public.reserve_media_upload(uuid, uuid, text, text, bigint) to service_role;
