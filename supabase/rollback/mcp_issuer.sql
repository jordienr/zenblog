-- Stop all issuer and API workers first. Never restore these approvals.
begin;
drop function public.zen_bridge(text,text,text);
drop function zen_transport.dispatch(text,text,text);
revoke usage on schema zen_transport from anon;
delete from zen_transport.signers;
drop function zen_management.run_oauth(text,text,text,uuid,text,jsonb,bigint,text);
alter schema zen_oidc rename to zen_oidc_retired;
commit;
