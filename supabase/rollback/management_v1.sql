-- Disable API + MCP and roll back the editor first. Preserve audit and revoked
-- credentials for recovery. Never recreate permissions from the archived schema.
begin;

drop function zen_management.admit();
revoke usage on schema zen_management from authenticated;
drop function public.zen_credentials(text,jsonb);
drop function zen_management.control(text,jsonb);
drop function public.zen_editor_save(uuid,text,bigint,jsonb);
drop trigger zen_link_guard on public.posts;
drop trigger zen_link_guard on public.post_authors;
drop trigger zen_link_guard on public.post_tags;
drop trigger zen_link_guard on public.authors;
drop trigger zen_link_guard on public.categories;
drop trigger zen_link_guard on public.tags;
drop function zen_management.same_blog();
drop trigger zen_tag_revision on public.post_tags;
drop trigger zen_author_revision on public.post_authors;
drop trigger zen_revision on public.posts;
drop function zen_management.run(text,text,uuid,text,jsonb,bigint,text);
drop function zen_management.dispatch(zen_management.credentials,text,uuid,text,jsonb,bigint,text);
drop function zen_management.catalog(uuid,text[],text,uuid,jsonb,text);
drop function zen_management.catalog_etag(text,text,text,jsonb);
drop function zen_management.prune(interval);
drop function zen_management.replace_links(public.posts,jsonb);
drop function zen_management.check_links(uuid,jsonb);
drop function zen_management.link_revision();
drop function zen_management.bump_revision();
alter table public.posts drop column revision;
alter schema zen_management rename to zen_management_retired;
delete from zen_transport.signers;
drop function zen_transport.verify(text,text,text);
alter schema zen_transport rename to zen_transport_retired;
commit;
