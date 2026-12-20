-- New blogs require Pro. No policy for reading, editing, or deleting existing
-- blogs or posts is changed. Existing subscription rows and terms are unchanged.
do $$
begin
  if not (select relrowsecurity from pg_catalog.pg_class where oid = 'public.blogs'::regclass) then
    raise exception 'blog insert guard requires row-level security';
  end if;
end
$$;

-- The verified Stripe webhook uses service_role. Browser sessions only read
-- subscription rows; billing state must remain controlled by the server.
revoke insert, update, delete, truncate on public.subscriptions
  from public, anon, authenticated;

-- Restrictive: existing permissive ownership policies are still required.
create policy "Require Pro for new blogs" on public.blogs
  as restrictive for insert to anon, authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.subscriptions
      where subscriptions.user_id = (select auth.uid())
        and subscriptions.plan = 'pro'
        and subscriptions.status in ('active', 'trialing', 'past_due')
    )
  );
