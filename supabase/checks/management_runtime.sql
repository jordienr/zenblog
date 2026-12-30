-- Pre-activation gate. Run as migration operator with both roles still NOLOGIN.
-- Only reads PostgreSQL catalogs. Fail instead of changing shared PUBLIC grants.
do $check$
declare actor name; ns name; expected text[]; actual text[];
begin
 foreach actor in array array['zen_agent','zen_issuer'] loop
   if not exists(select from pg_roles where rolname=actor and not
     (rolsuper or rolcreaterole or rolcreatedb or rolcanlogin or rolreplication or rolbypassrls or rolinherit)
     and rolconfig @> array['lock_timeout=2s','statement_timeout=6s','idle_in_transaction_session_timeout=8s','search_path=pg_catalog'])
     or exists(select from pg_auth_members where member=actor::regrole or roleid=actor::regrole)
     or has_database_privilege(actor,current_database(),'CREATE')
     or exists(select from pg_namespace n where n.nspname !~ '^pg_' and has_schema_privilege(actor,n.oid,'CREATE'))
     then raise exception 'Unexpected role settings, membership or DDL privileges for %',actor; end if;
   if exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname in ('public','auth','storage','zen_management','zen_oidc')
       and has_schema_privilege(actor,n.oid,'USAGE')
       and ((c.relkind in ('r','p','f','v','m') and
          (has_table_privilege(actor,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            or has_any_column_privilege(actor,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
         or (c.relkind='S' and has_sequence_privilege(actor,c.oid,'USAGE,SELECT,UPDATE'))))
     then raise exception 'Unexpected table, column or sequence privileges for %',actor; end if;
   if exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname not in ('pg_catalog','information_schema','zen_management','zen_oidc')
     and (p.prosecdef or p.proname in ('zen_editor_save','zen_credentials'))
     and has_schema_privilege(actor,n.oid,'USAGE') and has_function_privilege(actor,p.oid,'EXECUTE'))
     then raise exception 'External definer or owner RPC accessible by %, review PUBLIC grants',actor; end if;
   ns:=case actor when 'zen_agent' then 'zen_management' else 'zen_oidc' end;
   if not has_schema_privilege(actor,ns,'USAGE') or has_schema_privilege(actor,
     case actor when 'zen_agent' then 'zen_oidc' else 'zen_management' end,'USAGE')
     then raise exception 'Unexpected private schema access for %',actor; end if;
   expected:=case actor when 'zen_agent' then array['admit','run','run_oauth']
     else array['allow_request','consume','lookup','remove','save'] end;
   select array_agg(p.proname::text order by p.proname) into actual from pg_proc p
     join pg_namespace n on n.oid=p.pronamespace
     where n.nspname=ns and has_function_privilege(actor,p.oid,'EXECUTE');
   if actual is distinct from expected then raise exception 'Unexpected private function grants for %',actor; end if;
 end loop;
end $check$;
