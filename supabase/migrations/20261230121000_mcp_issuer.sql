-- The issuer can only operate on ciphertext via these private functions.
begin;
create schema zen_oidc;
revoke all on schema zen_oidc from public,anon,authenticated,service_role;

create table zen_oidc.state (
 k text primary key check(k ~ '^[a-f0-9]{64}$'),
 payload bytea not null check(octet_length(payload) between 28 and 65536),
 uid text check(uid ~ '^[a-f0-9]{64}$'),
 grant_key text check(grant_key ~ '^[a-f0-9]{64}$'),
 expires timestamptz not null,
 consumed bigint
);
create index on zen_oidc.state(expires);
create index on zen_oidc.state(uid) where uid is not null;
create index on zen_oidc.state(grant_key) where grant_key is not null;
create table zen_oidc.quota (
 kind text primary key,
 started timestamptz not null default clock_timestamp(),
 used integer not null default 0
);
insert into zen_oidc.quota(kind) values ('registration'),('token'),('authorization'),('consent'),('resolve'),('revocation');
alter table zen_oidc.state enable row level security;
alter table zen_oidc.quota enable row level security;
revoke all on all tables in schema zen_oidc from public,anon,authenticated,service_role;

-- Aggregate pilot budgets do not rely on client-supplied forwarding headers.
create function zen_oidc.allow_request(bucket text) returns boolean
language plpgsql security definer set search_path='' as $$
declare
 t timestamptz:=clock_timestamp();
 cap int:=case bucket when 'registration' then 15 when 'token' then 60
    when 'authorization' then 120 when 'consent' then 120 when 'revocation' then 60
    when 'resolve' then 600 else 0 end;
begin
 update zen_oidc.quota set
   started=case when started<=t-interval '1 minute' then t else started end,
   used=case when started<=t-interval '1 minute' then 1 else used+1 end
   where kind=bucket and (used<cap or started<=t-interval '1 minute');
 return found;
end $$;

create function zen_oidc.prune() returns integer
language plpgsql security definer set search_path='' as $$
declare n integer;
begin
 delete from zen_oidc.state where k in
    (select k from zen_oidc.state where expires<=clock_timestamp() order by expires limit 500 for update skip locked);
 get diagnostics n=row_count;
 return n;
end $$;

create function zen_oidc.save(key_hash text, ciphertext bytea, sid text, gid text, lifetime int)
returns void language plpgsql security definer set search_path='' as $$
begin
 if lifetime is null or lifetime not between 1 and 86400 then raise invalid_parameter_value; end if;
 -- Serialize capacity checks and avoid lost increments between serverless instances.
 perform pg_advisory_xact_lock(473812,1);
 perform zen_oidc.prune();
 if (select count(*) from zen_oidc.state)>=20000 and
    not exists(select from zen_oidc.state where k=key_hash) then
   raise exception using errcode='PT429',message='Issuer capacity reached';
 end if;
 insert into zen_oidc.state(k,payload,uid,grant_key,expires)
 values(key_hash,ciphertext,sid,gid,clock_timestamp()+make_interval(secs=>lifetime))
 on conflict(k) do update set payload=excluded.payload,uid=excluded.uid,grant_key=excluded.grant_key,
    expires=excluded.expires where zen_oidc.state.consumed is null;
 if not found then raise invalid_parameter_value; end if;
end $$;
create function zen_oidc.lookup(key_hash text, by_uid boolean)
returns table(k text,payload bytea,consumed bigint)
language sql security definer set search_path='' as $$
 select s.k,s.payload,s.consumed from zen_oidc.state s
 where (case when by_uid then s.uid else s.k end)=key_hash and s.expires>clock_timestamp()
 limit 1
$$;
create function zen_oidc.consume(key_hash text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update zen_oidc.state set consumed=floor(extract(epoch from clock_timestamp()))::bigint
 where k=key_hash and consumed is null and expires>clock_timestamp();
 return found;
end $$;
create function zen_oidc.remove(key_hash text, by_grant boolean) returns void
language plpgsql security definer set search_path='' as $$
begin
 if by_grant then
   delete from zen_oidc.state where grant_key=key_hash;
 else
   delete from zen_oidc.state where k=key_hash;
 end if;
end $$;
revoke all on all functions in schema zen_oidc from public,anon,authenticated,service_role;
-- Recheck and lock the exact access-token row for the entire dispatch. An
-- OAuth revocation, expiry or concurrent cleanup must also fence writes that
-- already finished token resolution in another function instance.
create function zen_management.run_oauth(access_key text,token_digest text,op text,b uuid,pid text,args jsonb,expected bigint,request_id text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare deadline timestamptz; result jsonb;
begin
  select expires into deadline from zen_oidc.state where k=access_key and consumed is null for share;
  if deadline is null or clock_timestamp()>=deadline then return '{"status":401}'; end if;
  begin
    result:=zen_management.run(token_digest,op,b,pid,args,expected,request_id);
    if clock_timestamp()>=deadline then raise exception using errcode='PZ401'; end if;
  exception when sqlstate 'PZ401' then return '{"status":401}';
  end;
  return result;
end $$;
revoke all on function zen_management.run_oauth(text,text,text,uuid,text,jsonb,bigint,text) from public,anon,authenticated,service_role;
-- PostgREST exposes a scalar invoker shim. The definer has no dynamic SQL,
-- no table-valued return, and no user-selectable schema or function name.
create function zen_transport.dispatch(kind text, message text, proof text)
returns jsonb language plpgsql security definer set search_path='' set lock_timeout='2s' as $$
declare doc jsonb; d jsonb; op text; value jsonb; status int;
begin
 if current_setting('role',true) is distinct from 'anon' or kind not in ('agent','issuer')
   or auth.uid() is not null then raise insufficient_privilege; end if;
 doc:=zen_transport.verify(kind,message,proof);
 d:=doc->'data'; op:=doc->>'op';
 begin
  if kind='agent' then
    if op='admit' then value:=to_jsonb(zen_management.admit());
    elsif op in ('list_blogs','get_blog','update_blog','create_blog','list_posts','get_post','list_tags','list_categories',
      'list_authors','list_media','create_tag','update_tag','create_category','update_category','create_author','update_author',
      'create_draft','update_draft','set_draft_cover','update_published','publish_post','unpublish_post','trash_post','restore_post','list_trash') then
      if d?'accessKey' then
        value:=zen_management.run_oauth(d->>'accessKey',d->>'digest',op,(d->>'blogId')::uuid,d->>'postId',d->'args',
          (d->>'ifMatch')::bigint,d->>'idempotencyKey');
      else
        value:=zen_management.run(d->>'digest',op,(d->>'blogId')::uuid,d->>'postId',d->'args',
          (d->>'ifMatch')::bigint,d->>'idempotencyKey');
      end if;
    else raise insufficient_privilege; end if;
  elsif kind='issuer' then
    case op
     when 'allow' then value:=to_jsonb(zen_oidc.allow_request(d->>'bucket'));
     when 'save' then perform zen_oidc.save(d->>'key',decode(d->>'payload','base64'),d->>'uid',d->>'grant',(d->>'ttl')::int);
     when 'lookup' then
       select jsonb_build_object('k',r.k,'payload',encode(r.payload,'base64'),'consumed',r.consumed) into value
         from zen_oidc.lookup(d->>'key',(d->>'byUid')::boolean) r;
     when 'consume' then value:=to_jsonb(zen_oidc.consume(d->>'key'));
     when 'remove' then perform zen_oidc.remove(d->>'key',(d->>'byGrant')::boolean);
     else raise insufficient_privilege;
    end case;
  end if;
  if to_timestamp((doc->>'exp')::bigint)<=clock_timestamp() then raise insufficient_privilege; end if;
 exception when others then
   -- Roll back the action, retain the nonce, never send raw database errors.
   return '{"ok":false}'::jsonb;
 end;
 return jsonb_build_object('ok',true,'result',value);
end $$;
revoke all on function zen_transport.dispatch(text,text,text) from public,anon,authenticated,service_role;
grant usage on schema zen_transport to anon;
grant execute on function zen_transport.dispatch(text,text,text) to anon;
create function public.zen_bridge(kind text,message text,proof text)
returns jsonb language sql security invoker set search_path='' as $$
 select zen_transport.dispatch(kind,message,proof);
$$;
revoke all on function public.zen_bridge(text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.zen_bridge(text,text,text) to anon;
commit;
