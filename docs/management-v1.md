# Management v1 candidate

Internal review only. The legacy SDK stays on /api/public. This candidate adds a
separate bearer API and a stateless Streamable HTTP MCP endpoint. No Supabase JWT
is issued to an agent. All switches default off. With ZEN_EDITOR_V1 unset, the
dashboard uses owner writes scoped to the blog and post ID without the RPC or
revision column. All agent mutations require ZEN_EDITOR_V1=1. Public queries
explicitly filter publication and deletion and ignore owner cookies.

Use [the release checklist](management-release.md) for disabled rollout, the
required server-side ingress configuration, role checks and stop conditions.

## Verify from a clean checkout

Use Node 24, npm 11, PostgreSQL 15.1 with initdb and pg_ctl, PostgREST 13 and curl.
Run as an unprivileged user on an isolated workstation with ports 56491–56501
free. The harness starts temporary services on loopback using synthetic identities,
a trusted local PostgreSQL listener and one-time random secrets. Use a disposable,
single-user environment. Do not point the harness at a running database or put real
app configuration in the checkout.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck -w web
ZEN_PG_BIN="$(pg_config --bindir)" ZEN_POSTGREST="$(command -v postgrest)" \
  ZEN_TEST_NEXT=1 bash scripts/management-test.sh
```

For the complete suite add Chromium, the Codex CLI, OpenSSL and the
[official Linux amd64 Auth v2.201.0 release](https://github.com/supabase/auth/releases/tag/v2.201.0).
Verify and extract the archive outside the repo. Keep its migrations directory
beside the binary. No Docker or remote Supabase connection is needed.
These versions were exercised with PostgREST 13.0.4, Chromium 141.0.7390.0
and codex-cli 0.172.0-alpha.2. Run typecheck separately from Next dev, which
recreates the generated types on startup.

```sh
# Build only in an isolated checkout without real environment files.
# The unrelated Stripe webhook imports require inert values during the build.
NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 \
  NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:56494 \
  NEXT_PUBLIC_SUPABASE_ANON_KEY=fixture NEXT_PUBLIC_API_URL=http://127.0.0.1:56493/api \
  SUPABASE_SERVICE_ROLE=unusable-fixture STRIPE_SECRET_KEY=unusable-fixture \
  npm run build:web -- --force --no-cache --env-mode=loose
export ZEN_PG_BIN="$(pg_config --bindir)" ZEN_POSTGREST="$(command -v postgrest)"
export ZEN_CHROMIUM="$(command -v chromium)" ZEN_TEST_NEXT=1
test -x "$ZEN_CHROMIUM" && command -v codex
# AUTH_DIR is an absolute local directory outside the checkout.
test -x "$AUTH_DIR/auth"
printf '%s  %s\n' 6a2110cdb80b5931993e9def0c01c0e844d4aa5eef70753343d336c1dd87e63c "$AUTH_DIR/auth.tar.xz" | sha256sum --check
ZEN_GOTRUE="$AUTH_DIR/auth" ZEN_TEST_PROD=1 ZEN_TEST_LOGIN=1 ZEN_TEST_CODEX=1 bash scripts/management-test.sh
ZEN_TEST_PROD=1 ZEN_MIGRATED_OFF=1 bash scripts/management-test.sh
ZEN_TEST_PROD=1 ZEN_LEGACY=1 bash scripts/management-test.sh
ZEN_TEST_CODEX=1 ZEN_OIDC_PROVIDER="$PWD/node_modules/oidc-provider/lib/index.js" bash scripts/management-test.sh
```

Set ZEN_SCHEMA_CONTRACT to the coordinator's local schema-only contract path
for an optional comparison before the management migration. The comparator
pins its SHA256 and checks all 71 columns, 28 policies, 28 constraints and
160 grants in that snapshot. No remote database connection is made.
The fixture models supplied defaults, FKs, grants, an unfiltered invoker view,
owner policies, public joins, permissive post_tags UPDATE checks and the repo's
Pro and quota migrations. It approximates the view projection, legacy array
element type, unspecified constraints, grants and policies. There are no
custom post or association triggers before this migration. Classic editor tests use synthetic
cookies and a stub Auth gateway with real PostgreSQL and PostgREST. With
ZEN_GOTRUE the Codex authorization test instead starts the official Auth binary
in a separate temporary database on that cluster. It mirrors the generated
account ID into the fixture, signs in through Chromium with a throwaway
password and checks the real user endpoint, JWT and owner-scoped RPC.
SMTP is loopback-only and signup auto-confirmation is on. Never use this test
configuration in an actual deployment.
Chromium uses a local cover URL, a seeded inline image and mocked storage.
The production build leaves the client credential panel disabled. The development
run tests the panel. ZEN_MIGRATED_OFF leaves both migrations installed through
the classic dashboard test. ZEN_LEGACY runs both rollbacks first. Both cases
use the dashboard tabs to manage content. The direct category URL can return to
/blogs during initial hydration in both configurations. Verify the preexisting
session-loading redirect separately before relying on deep links.
This exercises the fallback in this checkout. Existing pre-upgrade browser
bundles can still write through old policies and must be drained before opening
agent writes. Avoid unscoped SDK tests that default to the public site.

Codex app-server runs in temporary homes with no model turn. ZEN_TEST_CODEX
tests PAT access. ZEN_TEST_LOGIN runs Codex CLI login using DCR and PKCE,
consent for one of two owned blogs, an issuer restart, scoped MCP calls, direct
PostgREST denial and dashboard RPC revocation. The separate ZEN_OIDC_PROVIDER
probe uses throwaway developer keys and an unrelated opaque token. See
[MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization),
[Codex MCP configuration](https://developers.openai.com/codex/mcp/)
and [Supabase OAuth RLS guidance](https://supabase.com/docs/guides/auth/oauth-server/token-security).

## API

The schema lives at /api/management/v1/openapi.json. Requests under that base
use Authorization with a Bearer PAT. Clients should use server-side secret storage.
Never send a PAT in a tool argument, URL or request body.

| Action | REST path under v1 | MCP operation | Permission on the selected blog |
| --- | --- | --- | --- |
| List grants | GET /blogs | list_blogs | Current owner and explicit grant |
| List or read posts | GET /blogs/{blogId}/posts and /posts/{postId} within the blog | list_posts, get_post | blog:read for live posts, drafts:read for drafts |
| Look up references | GET /blogs/{blogId}/{categories,tags,authors,media} | list_categories, list_tags, list_authors, list_media | blog:read |
| Blog details | GET or PATCH /blogs/{blogId} | get_blog, update_blog | blog:read, plus blog:admin and posts:publish for PATCH |
| Taxonomy | POST /blogs/{blogId}/{tags,categories}, PATCH with /{resourceId} | create_tag, update_tag, create_category, update_category | blog:read, taxonomy:write and posts:publish |
| Authors | POST /blogs/{blogId}/authors, PATCH with /{resourceId} | create_author, update_author | blog:read, authors:write and posts:publish |
| Draft cover | PATCH /blogs/{blogId}/posts/{postId}/cover | set_draft_cover | drafts:write and media:attach |
| Create blog | POST /blogs | create_blog | Separate account boolean createBlogs, current Pro |
| Upload image | POST /blogs/{blogId}/media | create_media | blog:read and media:upload |
| Edit live article | PATCH /blogs/{blogId}/posts/{postId}/published | update_published | blog:read, posts:write and posts:publish |
| Trash | POST /blogs/{blogId}/posts/{postId}/trash | trash_post | drafts:read and posts:trash, plus blog:read and posts:publish if live |
| List trash | GET /blogs/{blogId}/trash | list_trash | drafts:read and posts:restore |
| Restore as draft | POST /blogs/{blogId}/posts/{postId}/restore | restore_post | drafts:read, drafts:write and posts:restore |
| Create draft | POST /blogs/{blogId}/posts | create_draft | drafts:write |
| Edit draft | PATCH /blogs/{blogId}/posts/{postId} | update_draft | drafts:write |
| Change visibility | POST /blogs/{blogId}/posts/{postId}/{publish,unpublish} | publish_post, unpublish_post | posts:publish and both read scopes, plus publication flag |

After create_blog, use Account to refresh the blog list and explicitly select
the new blog and its scopes on a new token. The creating credential retains only
its previous grants. Revoke it separately if creation is no longer needed.

For POST and PATCH, supply Idempotency-Key with 8–100 letters, digits, underscores
or hyphens. For updates and state transitions, also supply the quoted revision in
If-Match. MCP takes idempotencyKey, ifMatch, blogId and postId as applicable.
Draft fields go in body for MCP and at the top level of the JSON request for REST.
For transitions use an empty HTTP body. A creation example follows.

```json
{
  "title": "First draft",
  "slug": "first-draft",
  "content": {
    "type": "doc",
    "content": [
      { "type": "paragraph", "content": [{ "type": "text", "text": "Hello" }] }
    ]
  }
}
```

Optional fields are excerpt, categoryId, tagIds and authorIds. Empty ID arrays
clear associations. Omitted fields are preserved on PATCH. The agent accepts
textual TipTap nodes only, derives HTML and never fetches URLs. HTML input,
embeds, remote imports and physical deletion are unsupported. Existing rich
documents can be read. Omit content for partial updates that preserve them.
Replacing content requires the full supported document. Dates, cover and
both metadata columns are returned on reads and preserved on editorial edits.
Only articles moved to trash by this API are restorable, with an unchanged
revision. Restoration always produces a draft and preserves associations. Publication requires a
current, server-rendered document. After a dashboard change, submit the complete
supported document again before publishing through the agent.

Blog updates accept title and description. Taxonomy and authors accept name
and slug. Tags also support description and authors support bio and twitter.
Creating a blog requires title and emoji, accepts description, and grants
no permissions on the new blog. Re-select it from Account. The Pro check
matches active, trialing and past_due and the app cap is 999. Existing Free
blogs remain accessible. The app has no editorial filter for blogs.active.
Ownership is checked on blogs. Agent reads/writes also conservatively require
the post user_id to match, so mismatched historical bylines need review.
For these public edits use a quoted 64-character hex ETag from the
resource or list item, passed as a plain string in MCP. The returned receipt
holds id and etag. Cross-blog associations block edits until reviewed.
For post and cover edits use a quoted integer revision, numeric in MCP.
Cover accepts a numeric mediaId or null to remove. Only uploaded files with
a supported raster extension, content type and canonical public R2 URL qualify.
Uploads take mime and base64, up to 180 KiB input, PNG/JPEG/WebP only.
The server decodes and re-encodes at most 4,194,304 pixels, caps output at
5 MiB and uses the existing reserve_media_upload function, object naming and
R2 client. A committed pending reservation protects quota. A second transaction
locks and reauthorizes through PUT, HEAD and settlement. A retry within 45
minutes uses the same key and object. Failures can leave a billed pending
reservation for the existing dashboard reconciler after one hour. Check R2 configuration, actual bucket and lost-confirmation reconciliation before
opening this path. Tests use a local S3 HTTP emulator with fake keys. Post receipts include id, revision
and published. A replay
returns that receipt only after live authorization and state checks. Re-read
before the next edit. Changed payloads conflict with 409, stale revisions with
412, missing preconditions with 428, invalid input with 422 and oversize input
with 413. JSON is capped at 256 KiB and 4096 chunks, or 32 KiB for
credential management. Transitions reject any bytes or 16 empty chunks. MCP
accepts a single request per message. A credential has 120 database dispatches
per 60 seconds including preflight for MCP and REST mutations. HTTP 429 carries
Retry-After. Invalid tokens have no PAT budget. Before exposure apply a
trusted edge IP limit, request deadline and header/body caps to all three
paths, including malformed requests. Verify 429 under distributed load and
redaction of headers, query strings and bodies before enabling traffic.
Do not trust client-supplied forwarding headers.

After approval of retention, the operator can schedule
`select zen_management.prune(interval '30 days')` in batches. Each call removes
at most 1000 older audit events and 1000 receipts whose credential expired
or was revoked over a day ago. Keep receipts for the entire active lifetime.
The same operation prunes up to 50 credentials inactive for seven days once
their receipts are gone. No scheduler or edge configuration is installed.

## Staging gates

1. Compare schema-only metadata with scripts/management-fixture.sql. Check the
   id types/defaults, post slug unique index, content columns, RLS, view grants,
   functions, foreign keys, update triggers and row locks. Verify authenticated
   owners can lock their own referenced rows. Test post, tag and author saves
   with the full policy set. Resolve historical inconsistent relationships
   explicitly. No existing rows are cleaned by this migration.
2. Apply supabase/migrations/20261230120000_management_v1.sql then
   supabase/migrations/20261230121000_mcp_issuer.sql in isolated staging. Confirm zen_management is absent from PostgREST exposed schemas.
   Private tables have RLS and no API grants. The two public RPCs are invokers.
   The editor RPC keeps the owner's existing browser authority. It must never
   be called with agent credentials. Limit elevated functions to private control, dispatch,
   admission and issuer operations with explicit grants. Regenerate Supabase types from the migrated
   project and replace the temporary RPC casts.
3. Provision a password for the new NOLOGIN role zen_agent through a secret
   manager and enable LOGIN for this role. It has schema usage and execution
   of zen_management.admit, run and run_oauth. Provision zen_issuer independently. Check database defaults and inherited PUBLIC
   privileges. Set ZEN_AGENT_DB to its server-only Postgres URI, without sslmode.
   Non-loopback connections enforce certificate verification. Test the pooler,
   TLS, connection caps and statement timeout. Set ZEN_AGENT_HMAC to 32 random
   bytes encoded as 64 lowercase hex characters. Replacing this global key
   invalidates all existing PATs. Rotate individual PATs through Account.
4. Set ZEN_APP_ORIGIN to the canonical HTTPS origin without a trailing slash.
   The server checks browser origins. Keep ZEN_MANAGEMENT_ENABLED, ZEN_MCP_ENABLED,
   ZEN_EDITOR_V1, ZEN_CATALOG_ENABLED, ZEN_MEDIA_ENABLED, ZEN_TRASH_ENABLED,
   ZEN_BLOG_CREATE_ENABLED, ZEN_OAUTH_ENABLED and ZEN_PUBLISH_ENABLED unset until
   each stage is approved. A value of 1
   enables each. NEXT_PUBLIC_ZEN_AGENT_SETTINGS=1 enables the account panel at
   build time. Check token masking, network capture exclusions and logs including
   observability vendors. Avoid recording bodies, authorization and cookies.
5. Smoke-test Account with two synthetic users, same slugs in three blogs,
   concurrent saves, revocation, paid and legacy accounts and an old browser tab.
   Check read-only access first. Enable the versioned editor and drain old tabs
   before draft writes. Test Codex remotely and verify Grok Bot separately.
   Enable ZEN_CATALOG_ENABLED for draft covers with R2_PUBLIC_DOMAIN set to the
   expected hostname. Enable publication last. Public catalog and blog edits
   require both switches in addition to their scopes.

See [pilot and issuer controls](management-pilot.md) for mandatory isolation,
OAuth configuration and stop conditions.

## Rollback

Inventory pending reservations and trashed articles. Restore any needed articles
as drafts before removing access. Disable every switch including OAuth and hide the account panel. Drain old requests and reload versioned tabs before running
supabase/rollback/mcp_issuer.sql then supabase/rollback/management_v1.sql. The legacy editor mode works without it.
Revoke LOGIN and drain existing agent connections through the database operator.
The SQL revokes entry points, removes the new triggers and revision column, and
archives private state as zen_management_retired. It does not delete posts or
reverse prior editorial actions. The disabled role and archived schema remain.
Review both before reapplying. Never re-enable old PATs automatically.
