# Zenblog management v1 deployment checklist

Internal operator instructions for a separately approved release. No command in
this runbook has been executed against hosted infrastructure. Use only existing
included capacity. Stop if a step would incur cost. Never target the shared
development database, even for a smoke test. It already has four users, three
blogs, twenty posts and a media record. Do not reset, seed or migrate it.

## First release with all features off

1. Review the bundle SHA, tree, root lockfile, migrations and the rollback pair.
   Record the existing healthy production deployment ID and git SHA. Use a clean
   checkout at the approved SHA, linked to the existing Zenblog Vercel project
   and team. Verify the project and root directory in the dashboard. Do not use
   an automatic deploy on push, create a project or run billing/webhook scripts.
   Confirm Node 24.x and the expected regions fra1, sfo1 and iad1. Keep existing
   project settings unrelated to this release unchanged.
2. Check names and environment scopes in the project, team, branch overrides
   and build settings without printing values. In **both** Preview and Production
   leave the following switches absent or set to 0. Rebuild after any change to
   the NEXT_PUBLIC switch.

   - NEXT_PUBLIC_ZEN_AGENT_SETTINGS, ZEN_MANAGEMENT_ENABLED, ZEN_MCP_ENABLED
   - ZEN_OAUTH_ENABLED, ZEN_EDITOR_V1, ZEN_CATALOG_ENABLED, ZEN_TRASH_ENABLED
   - ZEN_PUBLISH_ENABLED, ZEN_MEDIA_ENABLED, ZEN_BLOG_CREATE_ENABLED

   Leave ZEN_PILOT_IPS, ZEN_PILOT_VERIFIED, ZEN_APP_ORIGIN, ZEN_AGENT_DB,
   ZEN_AGENT_HMAC, ZEN_OAUTH_DB, ZEN_OAUTH_STATE_KEY and ZEN_OAUTH_JWKS absent.
   Never put a real secret in a CLI argument, shell trace, log or test fixture.
   The first application deployment works with no management migration installed.
3. From the linked repo root verify `git rev-parse HEAD` and a clean
   `git status --porcelain`. Run `vercel deploy` for Preview only after
   authorization. Cancel if prompted to create/link a project. Do not copy
   production secrets into Preview. Use an existing isolated configuration
   only. If unavailable, remain on the local release rehearsal.
4. Verify the deployed commit and build logs. Exercise the closed-surface probe
   below after any existing deployment protection. An upstream protection page
   cannot prove application-level 404. Check the public SDK and normal sign-in
   page with synthetic fixtures in isolation. Do not exercise writes or inspect
   customer records in a shared environment.
5. After approval for production use the same clean SHA and
   `vercel deploy --prod --skip-domain`. Check the resulting unaliased production
   deployment with the switches still off. Confirm no unexpected environment
   inheritance or redirects. Only then may the coordinator run
   `vercel promote "$STAGED_DEPLOYMENT_URL"`. Repeat the closed-surface probe at
   the canonical host, keeping the previous healthy deployment available.
   See [Vercel deploy](https://vercel.com/docs/cli/deploy) and
   [promotion](https://vercel.com/docs/cli/promote).

### Closed-surface probe

Set BASE to the exact authorized HTTPS origin without a trailing slash.
Use no cookie or Authorization header. Do not follow redirects or log responses.

```sh
set -eu
case "$BASE" in https://*) ;; *) exit 1 ;; esac
probe() {
  status=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X "$1" "$BASE$2")
  test "$status" = 404 || { printf '%s %s %s\n' "$1" "$2" "$status"; exit 1; }
}
probe GET /api/management/v1/openapi.json
probe GET /api/management/v1/blogs
probe POST /api/management/v1/blogs
probe POST /api/mcp
probe POST /api/agent-credentials
probe GET /.well-known/oauth-authorization-server
probe GET /.well-known/oauth-protected-resource/api/mcp
probe GET /api/mcp-auth/jwks
probe GET /api/mcp-auth/auth
probe POST /api/mcp-auth/reg
probe POST /api/mcp-auth/token
probe POST /api/mcp-auth/revoke
probe GET /api/mcp-auth/continue
```

## Separate database change

Rehearse on a fresh, isolated PostgreSQL 15 database with the equivalent
pre-management schema. Do not apply an old candidate and then this one.
Review actual metadata, dependencies, table locks, role ownership and recovery
before any separately authorized production DDL. Use the migration operator
through a direct verified TLS connection. Supply PG* credentials via the
operator's secure environment and confirm the exact database first. Neither
migration provisions passwords or enrolls a pilot.

```sh
set -eu
export PGOPTIONS='-c lock_timeout=2s -c statement_timeout=30s'
psql -X -v ON_ERROR_STOP=1 -f supabase/migrations/20261230120000_management_v1.sql
psql -X -v ON_ERROR_STOP=1 -f supabase/migrations/20261230121000_mcp_issuer.sql
psql -X -v ON_ERROR_STOP=1 -f supabase/checks/management_runtime.sql
```

Keep both roles NOLOGIN. Check that pilot enrollment is empty and that neither
private schema is exposed by PostgREST. The first migration activates revision
and cross-blog triggers even while endpoints are closed. Test normal owner
edits and cascades with disposable accounts before proceeding. The second
migration adds no public table triggers. The read-only catalog check rejects
unexpected role membership, CREATE privileges, application relation grants
including column-only access, exposed security definer functions and deviations
from the private function allowlist. PUBLIC privileges apply to NOINHERIT
roles too. If it fails, stop, audit grants and dependencies and request a
targeted fix. Never revoke PUBLIC broadly or change existing RLS to force a pass.

## Later pilot only after a separate decision

- Require standard direct Vercel ingress with no upstream CDN, custom Trusted
  Proxy, redirect, external rewrite or alternative direct function origin.
  [Vercel request headers](https://vercel.com/docs/headers/request-headers#x-forwarded-for)
  documents platform overwrite of X-Forwarded-For. Only use this value under
  that contract. A client-supplied XFF on a generic Node server is untrusted.
  The handler requires VERCEL=1 and the actual VERCEL_ENV. Never set those
  system variables manually outside the isolated harness. It checks Host
  against the exact ZEN_APP_ORIGIN and does not consult X-Real-IP, Forwarded,
  X-Vercel-Forwarded-For, forwarded host or a cookie for IP identity.
- Prove the contract on the target with a restricted isolated preview using
  only synthetic accounts and independent deployment protection. Verify from
  two distinct network exits. Test the real allowed exit, an excluded exit,
  forged single and chained XFF, X-Real-IP and X-Vercel-Forwarded-For, and
  the preview alias with a forged forwarded host. Check all paths above.
  Only the actual allowed exit through the exact host may get past ingress.
  Verify managed proxies cannot substitute a common allowlisted address.
  Repeat per target and region. A local proxy simulation is insufficient.
  Without an independently protected test path or if any result is uncertain,
  keep the verification switch absent. No public pilot is authorized.
- For that restricted rehearsal only, set server-only ZEN_APP_ORIGIN to the
  exact HTTPS origin, ZEN_PILOT_IPS to 1–16 explicit verified egress addresses
  separated by commas without spaces, ranges, CIDR or zones, and
  ZEN_PILOT_VERIFIED to direct-preview. The production value direct-production
  requires fresh verification and authorization. Missing or malformed values
  fail closed. Deployment aliases fail the host check. Changing an address,
  origin, region or network path requires revalidation. Never put IPs in logs,
  source or the database. WAF IP blocking or custom deny rules within existing
  entitlements can add defense in depth. Avoid billable rate limits or managed
  rules. [WAF pricing](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing).
- Follow the independent secret provisioning and staged scopes in
  [management-pilot.md](management-pilot.md). A restricted rehearsal must have
  its own secrets. Never share production values with Preview. Grant LOGIN only
  after each identity and password have been provisioned through the approved
  secret manager. Check Supavisor transaction pooling on the supplied host,
  database and port, with usernames zen_agent.<project-ref> and
  zen_issuer.<project-ref>. URL-encode passwords and omit query parameters.
  Both pools require verified TLS outside loopback and disable prepared
  statements. Do not disable certificate validation. Use an approved CA trust
  chain. Verify identity, pool reuse, SELECT/EXECUTE denials and role settings
  with separate connections from every configured region. Require
  `show lock_timeout` = 2s, `show statement_timeout` = 6s,
  `show idle_in_transaction_session_timeout` = 8s and
  `show search_path` = pg_catalog. Stop if the pool overrides them. Confirm
  aggregate capacity across workers. See [Supabase connections](https://supabase.com/docs/guides/database/connecting-to-postgres)
  and [timeouts](https://supabase.com/docs/guides/database/postgres/timeouts).
- An aggregate pre-auth counter permits 600 admitted requests per 60 seconds
  across management, MCP, metadata, issuer and control. No caller-supplied
  keys, IPs or tokens are stored. The SQL update precedes auth and is shared by
  workers. An exhausted budget returns 429 and Retry-After. The app rejects
  headers over 16 KiB, URLs over 8192 bytes and encoded bodies. Before auth it
  checks declared sizes and bounds undeclared REST/MCP/control streams to
  4096 chunks and 10 seconds. Caps are 256 KiB REST/MCP, 32 KiB control and
  8 KiB issuer. Existing per-credential and issuer quotas remain in force.
  This is application admission control. Network traffic, direct authenticated
  Supabase RPCs and function invocation costs require separate monitoring.
  The SQL pilot and owner limits still apply directly at PostgREST.
- Rehearse denied cross-account and cross-blog access, a read-only PAT, draft
  writes, stale revisions, replay after response loss, owner and client
  revocation and expiry. Check redaction with synthetic canaries including
  Vercel request logs, database logs and analytics. Keep higher-risk flags off.

## Rollback

Restore needed trashed items as drafts with the operator's approval before
removing their restore path. Stop admission, remove pilot grants, revoke
credentials and disable all switches. Rebuild the panel off. Shift traffic
back to the recorded healthy deployment and restrict or retire older pilot
aliases. Drain queued requests, tabs and database pools. Confirm NOLOGIN on
both roles and terminate only their remaining sessions through the operator.
Do not assume a code rollback invalidates the other deployment URLs.
For SQL rollback after both migrations run the following on the confirmed
target. If only the first transaction committed, run only its rollback.

```sh
psql -X -v ON_ERROR_STOP=1 -f supabase/rollback/mcp_issuer.sql
psql -X -v ON_ERROR_STOP=1 -f supabase/rollback/management_v1.sql
```

Verify archived schemas remain private, both roles remain disabled, owner saves
and public reads still work and all pilot surfaces return 404. Preserve audit
evidence. SQL rollback does not undo editorial changes or external uploads.
