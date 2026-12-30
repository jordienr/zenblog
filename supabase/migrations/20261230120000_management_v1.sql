-- Additive. Run before enabling the API. No production secrets are provisioned here.
begin;
-- Use the existing pgcrypto extension. Never change the extension or PUBLIC ACLs.
do $$ begin
 if not exists(select from pg_catalog.pg_extension where extname='pgcrypto' and extnamespace='extensions'::regnamespace)
   or not exists (
     select from pg_catalog.pg_depend d join pg_catalog.pg_extension e on d.refobjid=e.oid
     where e.extname='pgcrypto' and d.deptype='e' and d.refclassid='pg_extension'::regclass
       and d.classid='pg_proc'::regclass and d.objid=to_regprocedure('extensions.hmac(bytea,bytea,text)')) then
   raise exception 'Expected pgcrypto in extensions';
 end if;
end $$;
create schema zen_transport;
revoke all on schema zen_transport from public,anon,authenticated,service_role;
create table zen_transport.signers (
 channel text primary key check(channel in ('agent','issuer','control')),
 audience text not null check(length(audience) between 8 and 200),
 secret bytea unique not null check(octet_length(secret)=32),
 operations text[] not null check(cardinality(operations) between 1 and 48 and array_position(operations,null) is null),
 expires_at timestamptz not null
);
create table zen_transport.used (
 channel text not null,
 nonce uuid not null,
 expires_at timestamptz not null,
 primary key(channel,nonce)
);
create index on zen_transport.used(expires_at);
alter table zen_transport.signers enable row level security;
alter table zen_transport.used enable row level security;
revoke all on all tables in schema zen_transport from public,anon,authenticated,service_role;

-- Authenticate the exact UTF-8 message before parsing it. Domain, signer,
-- audience, operation and all inputs are covered. Never interpolate SQL.
create function zen_transport.verify(kind text, message text, proof text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare signer zen_transport.signers; doc jsonb; expected bytea; deadline timestamptz;
begin
 -- Never honor a caller's attempt to roll back nonce consumption.
 if current_setting('request.method',true) is distinct from 'POST'
   or current_setting('request.headers',true) is null
   or lower(coalesce(current_setting('request.headers',true)::jsonb->>'prefer','')) like '%tx%'
   or kind is null or message is null or proof is null or proof !~ '^[0-9a-f]{64}$'
   or octet_length(message)>1048576 then raise insufficient_privilege; end if;
 select * into signer from zen_transport.signers where channel=kind;
 if not found or signer.expires_at<=clock_timestamp() then raise insufficient_privilege; end if;
 expected:=extensions.hmac(convert_to('zen-rpc-v1.'||kind||'.'||message,'UTF8'),signer.secret,'sha256');
 -- Blind both MACs before bytea comparison.
 if extensions.hmac(expected,signer.secret,'sha256')<>extensions.hmac(decode(proof,'hex'),signer.secret,'sha256')
 then raise insufficient_privilege; end if;
 -- Only valid MACs may take a row lock. Fence key rotation, revocation and
 -- scope changes through the action. Never use the secret as a query parameter.
 perform from zen_transport.signers s where s.channel=kind and s=signer for share;
 if not found then raise insufficient_privilege; end if;
 doc:=message::jsonb;
 deadline:=to_timestamp((doc->>'exp')::bigint);
 if doc->>'aud' is distinct from signer.audience or doc->>'nonce' is null
   or doc->>'op' is null or not ((doc->>'op')=any(signer.operations))
   or jsonb_typeof(doc->'data') is distinct from 'object'
   or deadline is null or deadline<=clock_timestamp() or deadline>clock_timestamp()+interval '16 seconds'
   or deadline>signer.expires_at then raise insufficient_privilege; end if;
 delete from zen_transport.used where ctid in (
   select ctid from zen_transport.used where expires_at<clock_timestamp()-interval '1 minute'
   order by expires_at limit 32 for update skip locked);
 insert into zen_transport.used values(kind,(doc->>'nonce')::uuid,deadline) on conflict do nothing;
 if not found or deadline<=clock_timestamp() then raise insufficient_privilege; end if;
 return doc;
end $$;
revoke all on function zen_transport.verify(text,text,text) from public,anon,authenticated,service_role;

create schema zen_management;
revoke all on schema zen_management from public, anon, authenticated, service_role;
alter table public.posts add column revision bigint not null default 1;

create function zen_management.bump_revision() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then new.revision := 1;
  else new.revision := old.revision + 1; end if;
  return new;
end $$;
create trigger zen_revision before insert or update on public.posts
for each row execute function zen_management.bump_revision();

-- Existing policies check independent keys. Validate new edges at ALL entry
-- points, including direct dashboard writes. Never scan or repair old rows.
create function zen_management.same_blog() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='UPDATE' and new.blog_id is distinct from old.blog_id then
    raise check_violation using message='Cross-blog move is unsupported';
  end if;
  if tg_table_name='posts' then
    if new.category_id is null or (tg_op='UPDATE' and new.category_id is not distinct from old.category_id) then return new; end if;
    perform from public.categories where id=new.category_id and blog_id=new.blog_id for share;
    if not found then raise check_violation; end if;
  elsif tg_table_name in ('post_tags','post_authors') then
    perform from public.posts where id=new.post_id and blog_id=new.blog_id for share;
    if not found then raise check_violation; end if;
    if tg_table_name='post_tags' then
      perform from public.tags where id=new.tag_id and blog_id=new.blog_id for share;
    else
      perform from public.authors where id=new.author_id and blog_id=new.blog_id for share;
    end if;
    if not found then raise check_violation; end if;
  end if;
  return new;
end $$;
create trigger zen_link_guard before insert or update of category_id,blog_id on public.posts for each row execute function zen_management.same_blog();
create trigger zen_link_guard before insert or update of blog_id,post_id,tag_id on public.post_tags for each row execute function zen_management.same_blog();
create trigger zen_link_guard before insert or update of blog_id,post_id,author_id on public.post_authors for each row execute function zen_management.same_blog();
create trigger zen_link_guard before update of blog_id on public.categories for each row execute function zen_management.same_blog();
create trigger zen_link_guard before update of blog_id on public.tags for each row execute function zen_management.same_blog();
create trigger zen_link_guard before update of blog_id on public.authors for each row execute function zen_management.same_blog();

-- Changes made by old clients also invalidate outstanding ETags.
create function zen_management.link_revision() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op='UPDATE' and new is not distinct from old then return null; end if;
  if tg_op <> 'INSERT' then
    update public.posts set revision = revision where id = old.post_id and blog_id = old.blog_id;
  end if;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and (new.post_id,new.blog_id) is distinct from (old.post_id,old.blog_id)) then
    update public.posts set revision = revision where id = new.post_id and blog_id = new.blog_id;
  end if;
  return null;
end $$;
create trigger zen_tag_revision after insert or update of blog_id,post_id,tag_id or delete on public.post_tags
for each row execute function zen_management.link_revision();
create trigger zen_author_revision after insert or update of blog_id,post_id,author_id or delete on public.post_authors
for each row execute function zen_management.link_revision();

-- No default enrollment. Only an operator can add an expiring pilot account.
create table zen_management.pilot (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  until_at timestamptz not null,
  control_window timestamptz not null default now(), control_calls integer not null default 0,
  agent_window timestamptz not null default now(), agent_calls integer not null default 0
);
alter table zen_management.pilot enable row level security;
create table zen_management.credentials (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  create_blogs boolean not null default false,
  name text not null check (length(name) between 1 and 120),
  digest text not null unique check (digest ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null, revoked_at timestamptz,
  created_at timestamptz not null default now(),
  window_start timestamptz not null default now(), calls int not null default 0,
  check (expires_at > created_at and expires_at <= created_at + interval '366 days')
);
create table zen_management.grants (
  credential_id uuid references zen_management.credentials on delete cascade,
  blog_id uuid references public.blogs(id) on delete cascade,
  scopes text[] not null,
  primary key (credential_id,blog_id),
  check (cardinality(scopes) between 1 and 12 and scopes <@
    array['blog:read','drafts:read','drafts:write','posts:publish','taxonomy:write','authors:write','media:attach','blog:admin','posts:write','posts:trash','posts:restore'])
);
create table zen_management.blog_receipts (
  credential_id uuid references zen_management.credentials on delete cascade,
  request_key text, fingerprint bytea not null, created_blog uuid not null,
  primary key(credential_id,request_key)
);
alter table zen_management.blog_receipts enable row level security;
create table zen_management.trash (
  post_id uuid primary key references public.posts on delete cascade,
  blog_id uuid not null references public.blogs on delete cascade,
  removed_at timestamptz not null default now(), revision bigint not null
);
alter table zen_management.trash enable row level security;
create table zen_management.receipts (
  credential_id uuid references zen_management.credentials on delete cascade,
  blog_id uuid references public.blogs(id) on delete cascade,
  operation text, request_key text, fingerprint bytea not null,
  result jsonb not null, created_at timestamptz not null default now(),
  primary key(credential_id,blog_id,operation,request_key)
);
create table zen_management.audit (
  at_time timestamptz not null default clock_timestamp(), credential_id uuid,
  operation text, blog_id uuid, post_id text, status int
);
alter table zen_management.credentials enable row level security;
alter table zen_management.grants enable row level security;
alter table zen_management.receipts enable row level security;
alter table zen_management.audit enable row level security;
create index on zen_management.audit (credential_id,at_time);
create index on zen_management.audit (at_time);
-- Operator only. Keep every receipt during its credential's entire useful life.
create function zen_management.prune(keep_audit interval) returns void
language plpgsql security invoker set search_path='' as $$
begin
  if keep_audit is null or keep_audit<=interval '0 days' then raise invalid_parameter_value; end if;
  delete from zen_management.receipts where ctid in (
    select r.ctid from zen_management.receipts r join zen_management.credentials c on c.id=r.credential_id
    where least(c.expires_at,c.revoked_at)<now()-interval '1 day' limit 1000);
  delete from zen_management.credentials where id in (
    select id from zen_management.credentials where least(expires_at,revoked_at)<now()-interval '7 days'
    and not exists(select from zen_management.receipts r where r.credential_id=credentials.id) limit 50);
  delete from zen_management.audit where ctid in (
    select a.ctid from zen_management.audit a where at_time<now()-keep_audit order by at_time limit 1000);
end $$;
-- Fixed global pre-auth budget shared by regions, surfaces and cold starts.
-- The single row contains no IP, credential, request body or client metadata.
create table zen_management.ingress_budget (
 singleton boolean primary key check(singleton),
 started timestamptz not null default clock_timestamp(),
 used int not null default 0
);
insert into zen_management.ingress_budget(singleton) values(true);
alter table zen_management.ingress_budget enable row level security;
create function zen_management.admit() returns boolean
language plpgsql security definer set search_path='' as $$
declare t timestamptz:=clock_timestamp();
begin
 update zen_management.ingress_budget
 set started=case when started<=t-interval '60 seconds' then t else started end,
     used=case when started<=t-interval '60 seconds' then 1 else used+1 end
 where singleton and (used<600 or started<=t-interval '60 seconds');
 return found;
end $$;
revoke all on all tables in schema zen_management from public,anon,authenticated,service_role;

-- Session-only control plane. The application generates the HMAC, never the browser.
create function zen_management.control(action text, payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout='2s' as $$
declare
  actor uuid := auth.uid();
  signed_request jsonb;
  cid uuid;
  item jsonb;
  pilot_until timestamptz;
begin
  if actor is null or auth.jwt()->>'client_id' is not null then raise insufficient_privilege; end if;
  if action in ('create','rotate') then
    if payload->>'kind' is distinct from 'control' then raise insufficient_privilege; end if;
    signed_request:=zen_transport.verify('control',payload->>'message',payload->>'proof');
    if signed_request->>'op' is distinct from action or signed_request->'data'->>'actor' is distinct from actor::text
      then raise insufficient_privilege; end if;
    payload:=signed_request->'data'->'payload';
  end if;
  if action='pilot' then
    perform from zen_management.pilot where owner_id=actor and until_at>clock_timestamp() for share;
    return to_jsonb(found);
  end if;
  if action is distinct from 'revoke' then
    update zen_management.pilot set
      control_calls=case when control_window<=clock_timestamp()-interval '60 seconds' then 1 else control_calls+1 end,
      control_window=case when control_window<=clock_timestamp()-interval '60 seconds' then clock_timestamp() else control_window end
      where owner_id=actor and until_at>clock_timestamp()
        and (control_calls<60 or control_window<=clock_timestamp()-interval '60 seconds')
      returning until_at into pilot_until;
    if not found then
      if exists(select from zen_management.pilot where owner_id=actor and until_at>clock_timestamp())
        then raise exception using errcode='PT429',message='Control limit'; end if;
      raise insufficient_privilege;
    end if;
  end if;
  if action = 'list' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'createBlogs',c.create_blogs,
      'expiresAt',c.expires_at,'revokedAt',c.revoked_at,'grants',
      (select jsonb_object_agg(g.blog_id,g.scopes) from zen_management.grants g where g.credential_id=c.id))), '[]')
      from zen_management.credentials c where owner_id=actor);
  elsif action in ('revoke','rotate') then
    update zen_management.credentials set revoked_at=clock_timestamp()
      where id=(payload->>'id')::uuid and owner_id=actor and revoked_at is null returning id into cid;
    if not found then raise insufficient_privilege; end if;
    insert into zen_management.audit(credential_id,operation,status) values(cid,'revoke',200);
    if action='revoke' then return '{}'::jsonb; end if;
  elsif action is distinct from 'create' then raise invalid_parameter_value;
  end if;
  if octet_length(payload::text)>32768 or (select count(*) from zen_management.credentials
      where owner_id=actor and revoked_at is null and expires_at>clock_timestamp())>=32 or
      (select count(*) from zen_management.credentials where owner_id=actor)>=128
    then raise exception using errcode='PT429',message='Credential limit'; end if;
  if jsonb_typeof(payload->'name') is distinct from 'string' or jsonb_typeof(payload->'expiresAt') is distinct from 'string' or jsonb_typeof(payload->'grants') is distinct from 'array' or
    (payload?'createBlogs' and jsonb_typeof(payload->'createBlogs')<>'boolean') or
    jsonb_array_length(payload->'grants')>25 or
    (jsonb_array_length(payload->'grants')=0 and not coalesce((payload->>'createBlogs')::boolean,false)) then raise invalid_parameter_value; end if;
  insert into zen_management.credentials(owner_id,create_blogs,name,digest,expires_at)
    values(actor,coalesce((payload->>'createBlogs')::boolean,false),payload->>'name',payload->>'digest',(payload->>'expiresAt')::timestamptz)
    returning id into cid;
  for item in select value from jsonb_array_elements(payload->'grants') order by value->>'blogId' loop
    if jsonb_typeof(item->'scopes') is distinct from 'array' or
      exists(select from jsonb_array_elements(item->'scopes') v where jsonb_typeof(v)<>'string')
      then raise invalid_parameter_value; end if;
    perform 1 from public.blogs where id=(item->>'blogId')::uuid and user_id=actor for share;
    if not found then raise insufficient_privilege; end if;
    insert into zen_management.grants values(cid,(item->>'blogId')::uuid,
      array(select jsonb_array_elements_text(item->'scopes')));
  end loop;
  if clock_timestamp()>=least(pilot_until,(payload->>'expiresAt')::timestamptz,to_timestamp((signed_request->>'exp')::bigint)) then raise insufficient_privilege; end if;
  insert into zen_management.audit(credential_id,operation,status) values(cid,action,200);
  return jsonb_build_object('id',cid);
end $$;
create function public.zen_credentials(action text, payload jsonb default '{}')
returns jsonb language sql security invoker set search_path='' as $$
  select zen_management.control(action,payload);
$$;
revoke all on function public.zen_credentials(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.zen_credentials(text,jsonb) to authenticated;

-- Locks each selected relation in its own blog, including the category.
create function zen_management.check_links(b uuid, body jsonb) returns boolean
language plpgsql security invoker set search_path='' as $$
declare v text;
begin
  if body->>'categoryId' is not null then
    perform 1 from public.categories where id=(body->>'categoryId')::bigint and blog_id=b for share;
    if not found then return false; end if;
  end if;
  for v in select jsonb_array_elements_text(body->'tagIds') order by 1 loop
    perform 1 from public.tags where id::text=v and blog_id=b for share;
    if not found then return false; end if;
  end loop;
  for v in select jsonb_array_elements_text(body->'authorIds') order by 1 loop
    perform 1 from public.authors where id=v::bigint and blog_id=b for share;
    if not found then return false; end if;
  end loop;
  return true;
end $$;

create function zen_management.replace_links(p public.posts, body jsonb) returns void
language plpgsql security invoker set search_path='' as $$
begin
  if body ? 'tagIds' then
    delete from public.post_tags where post_id=p.id and blog_id=p.blog_id;
    insert into public.post_tags(blog_id,post_id,tag_id)
      select p.blog_id,p.id,id from public.tags where blog_id=p.blog_id
        and id::text in (select jsonb_array_elements_text(body->'tagIds'));
  end if;
  if body ? 'authorIds' then
    delete from public.post_authors where post_id=p.id and blog_id=p.blog_id;
    insert into public.post_authors(blog_id,post_id,author_id)
      select p.blog_id,p.id,id from public.authors where blog_id=p.blog_id
        and id::text in (select jsonb_array_elements_text(body->'authorIds'));
  end if;
end $$;

-- Owner editor uses exactly one statement and a pinned revision for an entire save.
create function public.zen_editor_save(b uuid, pid text, expected bigint, body jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare actor uuid:=auth.uid(); p public.posts;
begin
  if actor is null or auth.jwt()->>'client_id' is not null then raise insufficient_privilege; end if;
  if not (public.zen_credentials('pilot')::boolean) then raise insufficient_privilege; end if;
  perform 1 from public.blogs where id=b and user_id=actor for share;
  if not found then raise insufficient_privilege; end if;
  select * into p from public.posts where id::text=pid and blog_id=b and user_id=actor and not deleted for update;
  if not found or p.revision is distinct from expected then raise exception 'stale revision' using errcode='PZ412'; end if;
  if not zen_management.check_links(b,body) then raise invalid_parameter_value; end if;
  if jsonb_typeof(body) is distinct from 'object' or (body?'content')<>(body?'html_content')
     or (body?'tagIds' and jsonb_typeof(body->'tagIds')<>'array')
     or (body?'authorIds' and jsonb_typeof(body->'authorIds')<>'array') then raise invalid_parameter_value; end if;
  update public.posts set title=coalesce(body->>'title',title),slug=coalesce(body->>'slug',slug),
    content=coalesce(body->'content',content),html_content=coalesce(body->>'html_content',html_content),
    excerpt=coalesce(body->>'excerpt',excerpt),
    category_id=case when body?'categoryId' then (body->>'categoryId')::bigint else category_id end,
    cover_image=case when body?'cover_image' then body->>'cover_image' else cover_image end,
    meta=coalesce(body->'metadata',meta),published=coalesce((body->>'published')::boolean,published),
    published_at=case when body?'published_at' then (body->>'published_at')::timestamptz else published_at end,
    updated_at=clock_timestamp()
    where id=p.id and blog_id=b;
  if not found then raise insufficient_privilege; end if;
  perform zen_management.replace_links(p,body);
  if not (public.zen_credentials('pilot')::boolean) then raise insufficient_privilege; end if;
  return (select jsonb_build_object('revision',revision) from public.posts where id=p.id and blog_id=b);
end $$;
revoke all on function public.zen_editor_save(uuid,text,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.zen_editor_save(uuid,text,bigint,jsonb) to authenticated;
-- Only server-rendered revisions are eligible for agent publication.
create table zen_management.rendered (blog_id uuid references public.blogs on delete cascade,
  post_id text, revision bigint not null, checksum bytea not null, primary key(blog_id,post_id));
alter table zen_management.rendered enable row level security;
revoke all on zen_management.rendered from public,anon,authenticated,service_role;

-- Catalog writes change publicly visible records even if a post is still a
-- draft. Require both resource-specific and publication rights. No URL fields.
create function zen_management.catalog_etag(rid text, label text, detail text,extra jsonb default null)
returns text language sql immutable security invoker set search_path='' as $$
 select encode(sha256(convert_to(jsonb_build_array(rid,label,detail,extra)::text,'UTF8')),'hex');
$$;

create function zen_management.catalog(cid uuid, permissions text[], op text, b uuid, args jsonb, request_id text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  rid text:=args->>'resourceId';
  label text;
  detail text; extra jsonb;
  prior zen_management.receipts;
  fp bytea:=sha256(convert_to(args::text,'UTF8'));
  result jsonb;
  version text;
  required_scope text:=case
    when op='update_blog' then 'blog:admin'
    when op in ('create_author','update_author') then 'authors:write'
    else 'taxonomy:write' end;
begin
  if not ('blog:read'=any(permissions)) then return '{"status":403}'; end if;
  if op='get_blog' then
    select title,description into label,detail from public.blogs where id=b;
    return jsonb_build_object('status',200,'data',jsonb_build_object('id',b,'title',label,
      'description',detail,'etag',zen_management.catalog_etag(b::text,label,detail)));
  end if;
  if not (required_scope=any(permissions) and 'posts:publish'=any(permissions)) then return '{"status":403}'; end if;
  if request_id is null or request_id !~ '^[A-Za-z0-9_-]{8,100}$' then return '{"status":422}'; end if;
  select * into prior from zen_management.receipts where credential_id=cid and blog_id=b
    and operation=op and request_key=request_id;
  if found then
    if prior.fingerprint<>fp then return '{"status":409}'; end if;
    return prior.result;
  end if;
  if starts_with(op,'update_') then
    case op
      when 'update_blog' then
        rid:=b::text;
        select title,description into label,detail from public.blogs where id=b for update;
      when 'update_category' then
        select name,slug into label,detail from public.categories where id::text=rid and blog_id=b for update;
      when 'update_tag' then
        select name,slug,jsonb_build_object('description',description) into label,detail,extra from public.tags where id::text=rid and blog_id=b for update;
      when 'update_author' then
        select name,slug,jsonb_build_object('bio',bio,'twitter',twitter) into label,detail,extra from public.authors where id::text=rid and blog_id=b for update;
      else return '{"status":422}';
    end case;
    if not found then return '{"status":404}'; end if;
    -- Legacy single-column FKs allow a resource to be referenced from another
    -- blog. Refuse to mutate that resource, including on behalf of a multi-blog PAT.
    if (op='update_category' and exists(
          select 1 from public.posts p where p.category_id::text=rid and p.blog_id is distinct from b))
       or (op='update_tag' and exists(
          select 1 from public.post_tags k join public.posts p on p.id=k.post_id
          where k.tag_id::text=rid and (p.blog_id is distinct from b or k.blog_id is distinct from b)))
       or (op='update_author' and exists(
          select 1 from public.post_authors k join public.posts p on p.id=k.post_id
          where k.author_id::text=rid and (p.blog_id is distinct from b or k.blog_id is distinct from b)))
       then return '{"status":409}'; end if;
    if zen_management.catalog_etag(rid,label,detail,extra) is distinct from args->>'ifMatch' then return '{"status":412}'; end if;
  end if;
  if op='update_blog' then
    update public.blogs set updated_at=clock_timestamp(),title=coalesce(args->>'title',title),description=coalesce(args->>'description',description)
      where id=b returning title,description into label,detail;
  else
    label:=coalesce(args->>'name',label);
    detail:=coalesce(args->>'slug',detail);
    case op
      when 'create_category' then insert into public.categories(blog_id,name,slug) values(b,label,detail) returning id::text into rid;
      when 'create_tag' then insert into public.tags(blog_id,name,slug,description) values(b,label,detail,args->>'description') returning id::text into rid;
      when 'create_author' then insert into public.authors(blog_id,name,slug,bio,twitter) values(b,label,detail,args->>'bio',args->>'twitter') returning id::text into rid;
      when 'update_category' then update public.categories set name=label,slug=detail where id::text=rid and blog_id=b;
      when 'update_tag' then update public.tags set name=label,slug=detail,updated_at=clock_timestamp(),description=case when args?'description' then args->>'description' else description end where id::text=rid and blog_id=b;
      when 'update_author' then update public.authors set name=label,slug=detail,updated_at=clock_timestamp(),
        bio=case when args?'bio' then args->>'bio' else bio end,
        twitter=case when args?'twitter' then args->>'twitter' else twitter end where id::text=rid and blog_id=b;
      else return '{"status":422}';
    end case;
  end if;
  if op in ('create_tag','update_tag') then
    select jsonb_build_object('description',description) into extra from public.tags where blog_id=b and id::text=rid;
  elsif op in ('create_author','update_author') then
    select jsonb_build_object('bio',bio,'twitter',twitter) into extra from public.authors where blog_id=b and id::text=rid;
  end if;
  version:=zen_management.catalog_etag(rid,label,detail,extra);
  result:=jsonb_build_object('status',case when starts_with(op,'create_') then 201 else 200 end,
    'data',jsonb_build_object('id',rid,'etag',version));
  insert into zen_management.receipts values(cid,b,op,request_id,fp,result);
  return result;
end $$;

create function zen_management.dispatch(c zen_management.credentials, op text, b uuid,
  pid text, args jsonb, expected bigint, request_id text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  permissions text[];
  created_blog_id uuid; saved_fp bytea;
  p public.posts;
  result jsonb;
  fp bytea;
  prior zen_management.receipts;
  publishing boolean := op in ('publish_post','unpublish_post');
  can_read boolean;
  can_draft boolean;
  validated boolean:=false;
  cover_url text;
begin
  if op='list_blogs' then
    select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'title',x.title,'scopes',g.scopes) order by x.id),'[]')
      into result from zen_management.grants g join public.blogs x on x.id=g.blog_id
      where g.credential_id=c.id and x.user_id=c.owner_id;
    return jsonb_build_object('status',200,'data',result,'createBlogs',c.create_blogs);
  end if;
  if op='create_blog' then
    if not c.create_blogs then return '{"status":403}'; end if;
    if request_id is null or request_id !~ '^[A-Za-z0-9_-]{8,100}$' or b is not null then return '{"status":422}'; end if;
    fp:=sha256(convert_to(args::text,'UTF8'));
    select created_blog,fingerprint into created_blog_id,saved_fp from zen_management.blog_receipts
      where credential_id=c.id and request_key=request_id;
    if found then
      if saved_fp<>fp then return '{"status":409}'; end if;
      perform from public.blogs where id=created_blog_id and user_id=c.owner_id for share;
      if not found then return '{"status":409}'; end if;
    else
      -- Match the existing restrictive policy, including trialing and past_due.
      perform from public.subscriptions where user_id=c.owner_id and plan='pro'
        and status in ('active','trialing','past_due') for share;
      if not found then return '{"status":403}'; end if;
      if (select count(*) from public.blogs where user_id=c.owner_id)>=999 then return '{"status":409}'; end if;
      insert into public.blogs(user_id,title,emoji,description)
        values(c.owner_id,args->>'title',args->>'emoji',coalesce(args->>'description','')) returning id into created_blog_id;
      insert into zen_management.blog_receipts values(c.id,request_id,fp,created_blog_id);
    end if;
    return jsonb_build_object('status',201,'data',jsonb_build_object('id',created_blog_id));
  end if;

  -- Avoid a share-to-exclusive lock upgrade for competing metadata writes.
  if op='update_blog' then
    perform 1 from public.blogs x join zen_management.grants g on g.blog_id=x.id
      where x.id=b and g.credential_id=c.id and x.user_id=c.owner_id for update of x;
  end if;
  select g.scopes into permissions from public.blogs x join zen_management.grants g on g.blog_id=x.id
    where x.id=b and g.credential_id=c.id and x.user_id=c.owner_id for share of x,g;
  if not found then return '{"status":404}'; end if;
  can_read := 'blog:read'=any(permissions);
  can_draft := 'drafts:read'=any(permissions);
  if op in ('get_blog','update_blog','create_category','update_category','create_tag','update_tag','create_author','update_author') then
    return zen_management.catalog(c.id,permissions,op,b,args,request_id);
  end if;
  if op='list_trash' then
    if not (can_draft and 'posts:restore'=any(permissions)) then return '{"status":403}'; end if;
    select coalesce(jsonb_agg(t),'[]') into result from (
      select x.id,x.title,x.slug,x.revision,r.removed_at as "removedAt"
        from public.posts x join zen_management.trash r on r.post_id=x.id and r.blog_id=x.blog_id and r.revision=x.revision
        where x.blog_id=b and x.user_id=c.owner_id and x.deleted and not x.published
        order by r.removed_at desc,x.id limit least(100,coalesce((args->>'limit')::int,20))
        offset coalesce((args->>'offset')::int,0)
    ) t;
    return jsonb_build_object('status',200,'data',result);
  end if;
  if op='list_posts' then
    if not (can_read or can_draft) then return '{"status":403}'; end if;
    select coalesce(jsonb_agg(t),'[]') into result from (
      select id,title,slug,published,revision from public.posts
      where blog_id=b and user_id=c.owner_id and not deleted
        and ((published and can_read) or (not published and can_draft))
      order by created_at desc,id limit least(100,coalesce((args->>'limit')::int,20))
      offset coalesce((args->>'offset')::int,0)
    ) t;
    return jsonb_build_object('status',200,'data',result);
  end if;
  if op in ('list_categories','list_tags','list_authors','list_media') then
    if not can_read then return '{"status":403}'; end if;
    select coalesce(jsonb_agg(t),'[]') into result from (
      select id::text,name,slug,zen_management.catalog_etag(id::text,name,slug) as etag,null::text as description,null::text as bio,null::text as twitter from public.categories where op='list_categories' and blog_id=b
      union all select id::text,name,slug,zen_management.catalog_etag(id::text,name,slug,jsonb_build_object('description',description)),description,null,null from public.tags where op='list_tags' and blog_id=b
      union all select id::text,name,slug,zen_management.catalog_etag(id::text,name,slug,jsonb_build_object('bio',bio,'twitter',twitter)),null,bio,twitter from public.authors where op='list_authors' and blog_id=b
      union all select id::text,file_name,null,null,null,null,null from public.blog_images
        where op='list_media' and blog_id=b and upload_status='uploaded'
      order by 1 limit least(100,coalesce((args->>'limit')::int,20))
      offset coalesce((args->>'offset')::int,0)
    ) t;
    return jsonb_build_object('status',200,'data',result);
  end if;
  if op='get_post' then
    select jsonb_build_object('id',x.id,'title',x.title,'slug',x.slug,'revision',x.revision,
      'createdAt',x.created_at,'updatedAt',x.updated_at,'publishedAt',x.published_at,
      'coverImage',x.cover_image,'meta',x.meta,'metadata',x.metadata,
      'published',x.published,'content',x.content,'excerpt',x.excerpt,'categoryId',(select y.id from public.categories y where y.id=x.category_id and y.blog_id=b),
      'tagIds',array(select t.tag_id from public.post_tags t join public.tags y on y.id=t.tag_id and y.blog_id=b where t.blog_id=b and t.post_id=x.id),
      'authorIds',array(select a.author_id from public.post_authors a join public.authors y on y.id=a.author_id and y.blog_id=b where a.blog_id=b and a.post_id=x.id))
    into result from public.posts x where x.id::text=pid and x.blog_id=b and x.user_id=c.owner_id
      and not x.deleted and ((x.published and can_read) or (not x.published and can_draft));
    if not found then return '{"status":404}'; end if;
    return jsonb_build_object('status',200,'data',result);
  end if;

  if op not in ('create_draft','update_draft','update_published','trash_post','restore_post','set_draft_cover','publish_post','unpublish_post')
      or op is null or request_id is null or request_id !~ '^[A-Za-z0-9_-]{8,100}$' then return '{"status":422}'; end if;
  if publishing then
    if not ('posts:publish'=any(permissions) and can_read and can_draft) then return '{"status":403}'; end if;
  elsif op='update_published' then
    if not (can_read and 'posts:write'=any(permissions) and 'posts:publish'=any(permissions)) then return '{"status":403}'; end if;
  elsif op='trash_post' then
    if not (can_draft and 'posts:trash'=any(permissions)) then return '{"status":403}'; end if;
  elsif op='restore_post' then
    if not (can_draft and 'posts:restore'=any(permissions) and 'drafts:write'=any(permissions)) then return '{"status":403}'; end if;
  elsif not ('drafts:write'=any(permissions)) then return '{"status":403}'; end if;
  if op='set_draft_cover' and not ('media:attach'=any(permissions)) then return '{"status":403}'; end if;
  if op <> 'create_draft' then
    select * into p from public.posts where id::text=pid and blog_id=b and user_id=c.owner_id and (not deleted or op in ('restore_post','trash_post')) for update;
    if not found then return '{"status":404}'; end if;
    if op='update_published' and not p.published then return '{"status":409}'; end if;
    if op='trash_post' and p.published and not (can_read and 'posts:publish'=any(permissions)
       and coalesce(args->>'allowPublished','false')='true') then return '{"status":403}'; end if;
    if not publishing and op not in ('trash_post','update_published') and p.published then return '{"status":403}'; end if;
  end if;
  -- The credential row serializes duplicate requests. Never replay content.
  fp:=sha256(convert_to(jsonb_build_array(pid,args,expected)::text,'UTF8'));
  select * into prior from zen_management.receipts r where r.credential_id=c.id
    and r.blog_id=b and r.operation=op and r.request_key=request_id;
  if clock_timestamp()>=c.expires_at then return '{"status":401}'; end if;
  if found then
    if prior.fingerprint<>fp then return '{"status":409}'; end if;
    perform 1 from public.posts where id::text=prior.result->'data'->>'id' and blog_id=b
      and user_id=c.owner_id and deleted=(op='trash_post') and published=(prior.result->'data'->>'published')::boolean;
    if not found then return '{"status":409}'; end if;
    return prior.result;
  end if;
  if op<>'create_draft' and p.deleted<>(op='restore_post') then return '{"status":409}'; end if;
  if op<>'create_draft' and (expected is null or p.revision<>expected) then return '{"status":412}'; end if;

  if op in ('update_published','publish_post','update_draft','set_draft_cover','trash_post','restore_post') then
    -- Refuse ambiguous historical relationships, even on partial edits.
    if exists(select from public.post_tags k join public.tags y on y.id=k.tag_id
              where k.post_id=p.id and (k.blog_id<>b or y.blog_id<>b))
       or exists(select from public.post_authors k join public.authors y on y.id=k.author_id
              where k.post_id=p.id and (k.blog_id<>b or y.blog_id<>b))
       or exists(select from public.categories y where y.id=p.category_id and y.blog_id<>b)
       then return '{"status":409}'; end if;
    validated:=exists (select 1 from zen_management.rendered d where
      d.post_id=pid and d.blog_id=b and d.revision=p.revision
      and d.checksum=sha256(convert_to(jsonb_build_array(p.content,p.html_content)::text,'UTF8')));
  end if;
  if op in ('trash_post','restore_post') then
    if op='restore_post' then
      delete from zen_management.trash where post_id=p.id and blog_id=b and revision=p.revision;
      if not found then return '{"status":409}'; end if;
    end if;
    update public.posts set deleted=(op='trash_post'),published=false,updated_at=clock_timestamp()
      where id=p.id and blog_id=b returning * into p;
    if op='trash_post' then
      insert into zen_management.trash(post_id,blog_id,revision) values(p.id,b,p.revision);
    end if;
  elsif publishing then
    if p.published=(op='publish_post') then return '{"status":409}'; end if;
    if op='publish_post' then
      if not validated then return '{"status":409}'; end if;
      if exists(select 1 from public.post_tags where post_id=p.id and blog_id<>b)
         or exists(select 1 from public.post_authors where post_id=p.id and blog_id<>b)
         or not zen_management.check_links(b,jsonb_build_object(
           'categoryId',p.category_id,
           'tagIds',array(select tag_id from public.post_tags where post_id=p.id),
           'authorIds',array(select author_id from public.post_authors where post_id=p.id)
         )) then return '{"status":422}'; end if;
    end if;
    update public.posts set updated_at=clock_timestamp(),published=(op='publish_post'),
      published_at=case when op='publish_post' then clock_timestamp() else null end
      where id=p.id and blog_id=b returning * into p;
  else
    if not zen_management.check_links(b,args) then return '{"status":422}'; end if;
    if clock_timestamp()>=c.expires_at then return '{"status":401}'; end if;
    if op='set_draft_cover' and args->>'mediaId' is not null then
      -- No URL, path or bytes are supplied by the agent. Accept existing, confirmed R2 images only.
      select file_url into cover_url from public.blog_images
        where blog_id=b and id=(args->>'mediaId')::bigint and upload_status='uploaded'
        and file_name ~* '^[a-zA-Z0-9_-]+[.](png|jpg|jpeg|webp|gif|avif)$'
        and content_type in ('image/png','image/jpeg','image/webp','image/gif','image/avif')
        and file_url='https://'||(args->>'mediaHost')||'/'||file_name for share;
      if not found then return '{"status":422}'; end if;
    end if;
    -- The existing (slug,user_id,blog_id) unique index arbitrates concurrent writes.
    if op='create_draft' then
      insert into public.posts(blog_id,user_id,title,slug,excerpt,content,html_content,
        category_id,published,published_at,deleted)
      values(b,c.owner_id,args->>'title',args->>'slug',coalesce(args->>'excerpt',''),
        args->'content',args->>'html',(args->>'categoryId')::bigint,false,null,false)
      returning * into p;
    else
      update public.posts set updated_at=clock_timestamp(),title=coalesce(args->>'title',title),slug=coalesce(args->>'slug',slug),
        excerpt=coalesce(args->>'excerpt',excerpt),content=coalesce(args->'content',content),
        html_content=coalesce(args->>'html',html_content),
        cover_image=case when op='set_draft_cover' then cover_url else cover_image end,
        category_id=case when args?'categoryId' then (args->>'categoryId')::bigint else category_id end
        where id=p.id and blog_id=b returning * into p;
    end if;
    perform zen_management.replace_links(p,args);
    select * into p from public.posts x where x.id=p.id and x.blog_id=b;
  end if;
    if validated or args?'content' then
      insert into zen_management.rendered values(b,p.id::text,p.revision,
          sha256(convert_to(jsonb_build_array(p.content,p.html_content)::text,'UTF8')))
        on conflict(blog_id,post_id) do update set revision=excluded.revision,checksum=excluded.checksum;
    end if;
  result:=jsonb_build_object('status',case when op='create_draft' then 201 else 200 end,
    'data',jsonb_build_object('id',p.id,'revision',p.revision,'published',p.published,'deleted',p.deleted));
  insert into zen_management.receipts values(c.id,b,op,request_id,fp,result);
  return result;
end $$;

create function zen_management.run(token_digest text, op text, b uuid, pid text, args jsonb, expected bigint, request_id text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c zen_management.credentials; result jsonb; pilot_until timestamptz;
begin
  select * into c from zen_management.credentials where digest=token_digest;
  if not found or c.revoked_at is not null or c.expires_at<=clock_timestamp() then return '{"status":401}'; end if;
  update zen_management.pilot set
    agent_calls=case when agent_window<=clock_timestamp()-interval '60 seconds' then 1 else agent_calls+1 end,
    agent_window=case when agent_window<=clock_timestamp()-interval '60 seconds' then clock_timestamp() else agent_window end
    where owner_id=c.owner_id and until_at>clock_timestamp()
      and (agent_calls<600 or agent_window<=clock_timestamp()-interval '60 seconds')
    returning until_at into pilot_until;
  if not found then
    if exists(select from zen_management.pilot where owner_id=c.owner_id and until_at>clock_timestamp())
      then return '{"status":429}'; end if;
    return '{"status":401}';
  end if;
  select * into c from zen_management.credentials where digest=token_digest for update;
  if not found or c.revoked_at is not null or c.expires_at<=clock_timestamp() then return '{"status":401}'; end if;
  if c.window_start+interval '60 seconds'<=clock_timestamp() then
    c.window_start:=clock_timestamp(); c.calls:=0;
  end if;
  if c.calls>=120 then return '{"status":429}'; end if;
  update zen_management.credentials set window_start=c.window_start,calls=c.calls+1 where id=c.id;
  begin
    result:=zen_management.dispatch(c,op,b,pid,args,expected,request_id);
    if least(pilot_until,c.expires_at)<=clock_timestamp() then raise exception using errcode='PZ401'; end if;
  exception
    when sqlstate 'PZ005' or sqlstate 'PZ800' then result:='{"status":413}';
    when sqlstate 'PZ401' then result:='{"status":401}';
    when unique_violation or serialization_failure or deadlock_detected then result:='{"status":409}';
    when check_violation or foreign_key_violation or data_exception then result:='{"status":422}';
  end;
  insert into zen_management.audit(credential_id,operation,blog_id,post_id,status)
    values(c.id,op,b,coalesce(pid,result->'data'->>'id'),(result->>'status')::int);
  return result;
end $$;
revoke all on all functions in schema zen_management from public,anon,authenticated,service_role;
-- Only these helpers are callable by the dashboard. The link helpers run with
-- the owner's normal RLS and privileges. Never expose this schema to PostgREST.
grant usage on schema zen_management to authenticated;
grant execute on function zen_management.control(text,jsonb),
  zen_management.check_links(uuid,jsonb), zen_management.replace_links(public.posts,jsonb) to authenticated;
commit;
