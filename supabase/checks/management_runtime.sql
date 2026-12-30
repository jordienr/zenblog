-- Preflight before provisioning. Only inspect ACLs, never call extension functions.
-- This design does not create database roles, grant memberships or provide a DSN.
do $check$
declare actor name;
begin
 if exists(select from pg_roles where rolname in ('zen_agent','zen_issuer')) then
   raise exception 'Previous runtime roles found. Stop and review the unshipped migration history';
 end if;
 if exists(select from zen_transport.signers) then raise exception 'Expected empty signer set before provisioning'; end if;
 if exists(select from zen_management.pilot) then raise exception 'Expected empty pilot'; end if;
 if exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname in ('zen_transport','zen_management','zen_oidc') and c.relkind in ('r','p')
       and not c.relrowsecurity) then raise exception 'Missing private RLS'; end if;
 foreach actor in array array['anon','authenticated','service_role'] loop
   if exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname in ('zen_transport','zen_management','zen_oidc')
       and c.relkind in ('r','p','f','v','m') and
          (has_table_privilege(actor,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            or has_any_column_privilege(actor,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
     then raise exception 'Unexpected private relation grant for %',actor; end if;
   if exists(select from pg_namespace n where n.nspname in ('zen_transport','zen_management','zen_oidc')
     and (has_schema_privilege(actor,n.oid,'CREATE') or
       has_schema_privilege(actor,n.oid,'USAGE') is distinct from
        ((actor='anon' and n.nspname='zen_transport') or (actor='authenticated' and n.nspname='zen_management'))))
     then raise exception 'Unexpected private schema grants for %',actor; end if;
   if exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where (n.nspname in ('zen_transport','zen_management','zen_oidc')
       or (n.nspname='public' and p.proname in ('zen_bridge','zen_credentials','zen_editor_save')))
     and has_function_privilege(actor,p.oid,'EXECUTE') is distinct from
      ((actor='anon' and p.oid in ('public.zen_bridge(text,text,text)'::regprocedure,'zen_transport.dispatch(text,text,text)'::regprocedure))
       or (actor='authenticated' and p.oid in ('public.zen_credentials(text,jsonb)'::regprocedure,'public.zen_editor_save(uuid,text,bigint,jsonb)'::regprocedure,
         'zen_management.control(text,jsonb)'::regprocedure,'zen_management.check_links(uuid,jsonb)'::regprocedure,
         'zen_management.replace_links(public.posts,jsonb)'::regprocedure))))
     then raise exception 'Unexpected management functions for %',actor; end if;
 end loop;
 if exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('zen_transport','zen_management','zen_oidc') and p.prosecdef and
      not coalesce(p.proconfig @> array['search_path=""'],false)) then
    raise exception 'Unfixed search path';
 end if;
end $check$;
