-- Stop all issuer and API workers first. Never restore these approvals.
begin;
drop function zen_management.run_oauth(text,text,text,uuid,text,jsonb,bigint,text);
alter role zen_issuer nologin;
revoke usage on schema zen_oidc from zen_issuer;
revoke execute on all functions in schema zen_oidc from zen_issuer;
alter schema zen_oidc rename to zen_oidc_retired;
commit;
