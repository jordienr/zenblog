-- The issuer can only operate on ciphertext via these private functions.
begin;
create role zen_issuer nologin noinherit nobypassrls;
alter role zen_issuer set lock_timeout='2s';
alter role zen_issuer set statement_timeout='6s';
alter role zen_issuer set idle_in_transaction_session_timeout='8s';
alter role zen_issuer set search_path=pg_catalog;
create schema zen_oidc;
revoke all on schema zen_oidc from public,anon,authenticated,service_role,zen_agent;
grant usage on schema zen_oidc to zen_issuer;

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
revoke all on all tables in schema zen_oidc from public,anon,authenticated,service_role,zen_agent,zen_issuer;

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
revoke all on all functions in schema zen_oidc from public,anon,authenticated,service_role,zen_agent,zen_issuer;
grant execute on function zen_oidc.allow_request(text),zen_oidc.save(text,bytea,text,text,int),
 zen_oidc.lookup(text,boolean),zen_oidc.consume(text),zen_oidc.remove(text,boolean) to zen_issuer;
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
revoke all on function zen_management.run_oauth(text,text,text,uuid,text,jsonb,bigint,text) from public,anon,authenticated,service_role,zen_issuer;
grant execute on function zen_management.run_oauth(text,text,text,uuid,text,jsonb,bigint,text) to zen_agent;
commit;
