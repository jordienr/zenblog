# Pilot controls for Zenblog management v1

This candidate is for a fresh, isolated staging database and synthetic accounts.
Do not apply it to a shared development project. The SQL replaces the unshipped
candidate under the same filename. Compare the current schema before applying.
The owner and service credentials used by the local test fixtures have no place
in the running API, issuer or MCP transport.

Follow [the deployment checklist](management-release.md) before any of these
later pilot steps. Server gates require verified direct Vercel ingress, an
exact host and an operator-supplied IP allowlist. Every flag defaults off.

## Enrollment and rollback

1. Leave every switch in [management-v1.md](management-v1.md) unset. The
   migration creates an empty private `zen_management.pilot` table. Its
   owner_id references auth.users. An operator must enroll the exact UUID
   of each approved synthetic account with an explicit until_at. Use a
   short window. No domain, payment tier, user metadata or client-supplied
   identity confers access. No runtime role may write this table.
2. Verify an unenrolled account cannot list or create credentials through the
   HTTP route or direct authenticated RPC. The issuer also checks enrollment
   before showing blog titles. Removing enrollment blocks dispatch even on
   existing credentials. Revoke all outstanding credentials before re-enrollment.
   Revocation remains available to an owner after expiry or quota exhaustion.
3. Enable the account UI and read API only for pilot QA. With ZEN_EDITOR_V1 on,
   the editor checks the database pilot RPC and pins a save mode for that tab.
   Older tabs can still write without compare-and-swap. Reload them before
   enabling agents. The migration adds revision and same-blog triggers even
   when the switches are off. Those triggers refuse blog reassignment of posts,
   links and catalog records, and reject newly mismatched associations. Test
   existing admin workflows before accepting this change. Historical rows
   are preserved. No general RLS policies are altered.
4. Test drafts, then publication, reversible trash, media and blog creation in
   separate windows. Keep uploads off until the object-store check below passes.
   Stop on any unexpected 2xx, cross-blog effect, stale save, leaked secret,
   paid-plan mismatch or missed quota. Disable switches, disable issuer access,
   revoke credentials, drain traffic and follow the SQL rollback instructions.
   Restored drafts, uploaded objects and newly created blogs persist. Review
   outstanding tombstones before removing the restore path. The rollback
   archives the private schema and leaves the disabled role for review.

## Quotas and edge controls

The SQL control plane serializes issuance by owner and caps retained credentials
at 128, active credentials at 32, grants at 25 per credential and scopes at 12
per grant. Each owner has 60 successful list/create/rotate requests per minute.
A rejected transaction rolls back its counter. Revocation operates only once per
credential. Successful control writes, agent operations and authenticated denials
are audited without payloads. The runtime permits 600 database dispatches per
owner and 120 per credential per minute, including preflights and media steps.
These controls apply to RPC calls independently of the UI. Failed requests
before credential identification need edge enforcement.

Before any external traffic, configure and test these proposed starting limits.

- Use edge-verified client IPs. Reject conflicting authorization fields, oversized
  headers, compressed bodies, non-JSON bodies where JSON is required, and bearer
  credentials in query strings. Impose a 10-second request deadline, 16 KiB
  headers, 256 KiB REST/MCP and 32 KiB credential bodies.
- Cap malformed auth at 20/minute/IP, credential operations at 30/minute/IP,
  public client registrations at 5/minute/IP and token exchanges at 20/minute/IP.
  Apply gateway controls to the direct Supabase RPC as well. Return 429 with a
  retry delay and test across workers. Verify lock waits and connection limits.
- Drop query strings, Authorization, Cookie, Set-Cookie, Location, request and
  response bodies, OAuth state, codes and signed URLs before proxy, function,
  database and telemetry logs. Disable session capture on Account and consent.
  Record only a route template, duration, outcome and random request ID.
  Validate by searching synthetic canaries in every destination.
- Scope object access to an isolated bucket. Exercise PUT timeout, size/type
  mismatch, reconciliation, retry after ambiguous completion and account transfer.
  A network write cannot roll back with SQL. Check pending inventory and quota
  before and after retries. No destructive storage operation is exposed.

## Integrated MCP authorization

The Node 24 Pages API handler at `/api/mcp-auth/[...path]` owns only auth,
auth/{uid}, reg, token, revoke, jwks, approve/{uid} and continue. The App Router
serves `/.well-known/oauth-authorization-server`,
`/.well-known/oauth-protected-resource/api/mcp`, `/api/mcp` and management v1.
Existing public and v2 routing stays in place. Next passes the original stream
to oidc-provider 9.16.4 with bodyParser disabled and externalResolver enabled.
A canonical Host is required. The handler discards forwarded host and scheme
and derives both from ZEN_APP_ORIGIN. Deploy on exactly one HTTPS origin. Do not
redirect the issuer through preview aliases. Validate host preservation, request
lengths and cookies on Vercel before opening access.

Use the root lockfile with Node 24.x. The issuer needs no separate listener,
local database, writable volume, HTTP digest endpoint or administrator key.
Vercel can discard a worker at any time. Each process uses the same Postgres
state and deployment-wide keys. See [Vercel runtimes](https://vercel.com/docs/functions/runtimes),
[Node versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
and [Next API routes](https://nextjs.org/docs/pages/building-your-application/routing/api-routes).

### Provision only after review

1. Start with an isolated empty pilot, all switches unset and no clients. Apply
   `20261230120000_management_v1.sql` followed by `20261230121000_mcp_issuer.sql`.
   Both roles start NOLOGIN. Keep zen_management and zen_oidc outside exposed
   schemas. Check effective inherited PUBLIC privileges, database ownership,
   search paths, existing grants and schema-create privileges before enabling
   LOGIN. Fail closed if either runtime identity can access public content,
   control RPCs or unencrypted private records. No app role should be an admin
   role or member of anon, authenticated, service_role or any owner role.
2. For approved QA, use the operator's existing secret manager to set independent
   login credentials, short statement and lock timeouts and connection limits.
   Give zen_agent execute on admit, run and run_oauth. Give zen_issuer only schema
   usage and execute on save, lookup, consume, remove and allow_request. The
   issuer identity has no SQL access to the dashboard. Consent uses a validated
   dashboard session with the existing public Supabase configuration and owner
   RPC. Both private roles use parameterized, non-prepared connections suitable
   for transaction pooling. Allow at most four agent and two issuer connections
   per pool and check aggregate capacity across functions and workers.
3. Inject server-only ZEN_AGENT_DB, ZEN_AGENT_HMAC and ZEN_APP_ORIGIN as described
   in the main guide. For OAuth inject ZEN_OAUTH_DB with the zen_issuer pool URI
   without query parameters, ZEN_OAUTH_STATE_KEY with 32 independent random bytes
   as lowercase hex and ZEN_OAUTH_JWKS with a private RSA signing JWKS JSON
   document. Require verified database TLS. Never reuse a Supabase signing key,
   put values in build logs or grant preview access to production credentials. Use identical
   values across workers. Rotate by disabling OAuth, draining all deployments,
   invalidating approvals, replacing the keys and requiring fresh consent.
   Keep prior versions disabled to prevent old keys from reactivating grants.
4. Check disabled endpoints and the legacy editor first. Enroll one expiring
   synthetic UUID, enable read-only PAT, then versioned editor with draft-only
   permissions. Check a second excluded account. Enable MCP and OAuth only
   after the log and edge checks below. Rehearse rollback before opening the
   independent higher-risk switches. Never use real customer content.
5. Disable flags, remove pilot access and revoke credentials, drain workers
   and pooled connections. Run `supabase/rollback/mcp_issuer.sql` **first** and
   `supabase/rollback/management_v1.sql` second. Both roles return to NOLOGIN.
   Keep the retired schemas restricted pending operator review. Never restore
   active grants from archived state.

### Protocol and limits

- DCR permits one public native loopback callback with an optional bounded path
  suffix used by Codex. Only authorization code with S256 and the exact resource
  is supported. The browser sees a 5-minute signed return to the consent page.
  A user may deny or choose up to 25 owned blogs from the first 100. The issuer
  requires explicit consent on each new flow. Request blog:read, drafts:read or
  drafts:write. Codes last 60 seconds. Approval and bearer access last at most
  15 minutes. Log in again after expiry. There are no refresh grants. OAuth
  cannot publish, administer blogs or access REST as a PAT or Supabase JWT.
- Lookups use keyed identifiers and per-row AES-256-GCM with the record key
  as authenticated data. Token resolution is internal. SQL locks the access
  record through dispatch and checks its deadline before commit. Revocation
  via Account invalidates the underlying credential. Client revocation deletes
  the access record. A conditional update consumes each code once across workers.
- An issuer POST requires an explicit Content-Length up to 8192 bytes and the
  endpoint's expected JSON or URL-encoded form. Reject compression, chunked
  requests and query parameters on POST. PostgreSQL enforces per-minute global
  pilot ceilings of 15 registrations, 60 exchanges, 120 authorization requests,
  120 consent requests, 60 revocations and 600 resolutions. These are deliberate
  shared budgets. An abusive caller could exhaust them. Keep pilot ingress
  restricted until verified IP limits exist.
- The encrypted store caps each record at 64 KiB, at most 20,000 records and
  one day of life including DCR clients. Clients may need to re-register.
  Every save prunes up to 500 expired records. An operator can run
  `select zen_oidc.prune()` in bounded batches during low traffic. Review
  index usage, byte growth and capacity before increasing limits.
- Use only included IP blocking and custom deny rules to restrict the pilot
  paths to approved test networks. Include both metadata routes and the
  entire issuer prefix. Do not enable billable rate limits or managed rulesets.
  See [Vercel WAF pricing](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing).
  If existing controls cannot meet the proposed IP or logging gates, keep
  the public rollout closed. No WAF configuration is installed here.
- The TLS fixture routes requests alternately to two production Next workers,
  injects misleading forwarded headers and replaces both after CLI login.
  ZEN_GOTRUE enables an actual local Supabase Auth password flow with an
  isolated Auth database, a synthetic account and no outgoing mail. Other
  fixture paths use simulated identities. Chromium passes the callback to
  Codex no-browser mode. This does not verify hosted Supabase
  password or Google login, the deployment proxy, the live pooler, real object
  storage, third-party logging, other Codex versions or Grok Bot.
