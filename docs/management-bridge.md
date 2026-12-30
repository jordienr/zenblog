# Signed RPC boundary for the v6 candidate

Use only on an approved, fresh pre-management schema. These files replace the
unapplied v5 migrations. Never run v5 SQL or use the old pool credentials.

## Why there is no runtime login

PostgreSQL [combines privileges](https://www.postgresql.org/docs/15/sql-revoke.html)
from individual grants, membership and PUBLIC. A targeted REVOKE and NOINHERIT
cannot cancel PUBLIC USAGE and EXECUTE. The disposable test uses an inert fixture
function and catalog checks only. It leaves these grants in place throughout.
No managed extension function from pgsodium is called or altered.

The new runtime has no SQL login, general query interface, service key or JWT
signing key. Using a service key would grant access well beyond management and
could bypass RLS. The existing gateway uses its ordinary API roles. Its exposure
of any other privileged function is a separate risk that this change cannot fix.
No increase in those grants is needed.

## Trust and protocol

* Next signs exactly one operation after its normal validation. A PAT digest is
  computed on the server. OAuth resolves an opaque bearer internally and locks
  its state record within the dispatch transaction. The caller never supplies
  a digest, encoded operation or signature to be forwarded. Privileged writes
  retain the pilot, ownership, expiry, grant, revision and idempotency checks.
* Transport uses HTTPS POST to the fixed project's /rest/v1/rpc/zen_bridge,
  with the existing public apikey only. No cookies, redirects, user Authorization,
  Prefer header or caller-provided fetch options. The loopback override is only
  for the exact synthetic origin baked into the local QA build. Never deploy
  that build. No gateway emulation can certify a hosted environment.
* The public invoker calls a private fixed-path definer. Only the anon role
  without a subject may dispatch here. The two channels have disjoint static
  operation lists. No function accepts SQL, table names or arbitrary callbacks.
  The issuer channel handles encrypted state and its own bucket counters.
  The control channel uses a separate RPC with the authenticated owner's
  session. Creation and rotation require a signed action and matching auth.uid().
  The dashboard retains session-only enrollment check, list and self-revocation.
  Unauthorized clients cannot mint credentials by choosing a digest.
* HMAC-SHA256 covers the UTF-8 bytes of `zen-rpc-v1.<channel>.<message>`.
  The exact JSON string binds aud, op, data, UUID nonce and exp (Unix seconds).
  The verifier checks the MAC before taking a shared lock on the unchanged
  signer. It checks the audience, permitted operations and deadline, inserts
  the nonce once and rechecks time after the operation. Lifetime is 15 seconds,
  with a 16 second upper bound and no post-expiry grace. Keys must outlive
  each proof. Only successful transactions commit nonces. Dispatch errors
  inside the action savepoint retain the nonce. A rolled-back transaction
  cannot have committed the operation. Pruning removes up to 32 nonces more
  than one minute past expiry per verified request.
* On ambiguous network completion use a new proof with the original application
  idempotency key and identical body. Never replay a proof. Proofs are sensitive
  bearer capabilities until spent or expired. Redact the entire RPC request,
  response, auth headers and bind parameters throughout the stack.
* The control, agent and issuer secrets are independent. They restrict RPCs,
  but share a trusted application deployment. A compromised signing service
  could synthesize inputs within its channel. The agent signer is trusted for
  content rendering and digest provenance. Keep the operation lists narrow.
  A database administrator or backup reader could recover stored signing
  material. Keep backups private and rotate after any restore or disclosure.

## Stop conditions before migration

1. Check from metadata only that the verified target already has pgcrypto in
   extensions with its own [hmac(bytea,bytea,text)](https://www.postgresql.org/docs/15/pgcrypto.html).
   Stop on missing dependency, unexpected owner, schema write access by clients,
   conflicting RPC overloads, existing runtime identities or previous migrations.
   Never install or relocate an extension to make this pass on a managed project.
2. Verify gateway exposure from configuration. Exclude zen_transport,
   zen_management, zen_oidc, pgsodium and their aliases from exposed schemas.
   Review existing public RPCs for SQL execution or paths to privileged functions.
   Require deny-by-default transaction overrides (no Prefer tx=rollback),
   bounded statement timeouts, TLS and request/log policies. Do not change the
   existing global grants. Stop if isolation cannot be established. See
   [Supabase function security](https://supabase.com/docs/guides/database/functions)
   and [Data API hardening](https://supabase.com/docs/guides/database/hardening-data-api).
3. Follow [the release checklist](management-release.md). Apply both migrations
   only with separate authorization, then run the ACL audit before any keys or
   pilot rows exist. Check that no API role has private table access and that
   only the reviewed entry points execute. Confirm the gateway has reloaded
   the schema and that unsigned requests fail, even with a valid public apikey.
   Keep every switch off.

## Restricted rehearsal after separate approval

Use one isolated project per trust boundary. Do not share a signer between
Preview and Production. The primary key allows one live signer per channel.
Use an operator-only parameterized transaction with protected bind values to
insert `(channel, audience, secret, operations, expires_at)` into
`zen_transport.signers`. The audience must match NEXT_PUBLIC_SUPABASE_URL
exactly, an HTTPS project origin under supabase.co without a trailing slash.
Use 32 independent random bytes per channel as bytea in SQL and the corresponding
64 lowercase hex characters in the server-only secret manager. Set a short
absolute expiry within the approved window. Never use literal values in SQL,
migration files, shell arguments, deployment logs or a browser.

| Channel | Server variable | Initial permitted operations |
| --- | --- | --- |
| agent | ZEN_RPC_AGENT_KEY | admit, list_blogs, get_blog, list_posts, get_post |
| control | ZEN_RPC_CONTROL_KEY | create, rotate |
| issuer | ZEN_RPC_ISSUER_KEY | leave absent until OAuth approval, then allow, save, lookup, consume, remove |

Keep ZEN_AGENT_HMAC, ZEN_OAUTH_STATE_KEY and ZEN_OAUTH_JWKS independent per
[the pilot guide](management-pilot.md). Initially enroll one synthetic account
with an expiry. Use read scopes only. After editor validation, separately add
create_draft and update_draft to the agent allowlist and reissue scoped grants.
Keep all higher-risk operations closed. The old upload switch has no effect.

Validate actual gateway role and method handling with the public apikey, then
test user-session control, cross-owner denial, tampering, duplicate signed
writes, expired proofs during locks, revocation and stale workers. Use the
synthetic fixture only. Direct unsigned traffic to Supabase can still consume
gateway and database resources. Verify existing request limits, canary
redaction and capacity before approval. The application admission counter
covers Next traffic only. RPC lock timeout is 2 s on the dispatch and control
definers. The server aborts bridge fetches at 8.5 s. A network timeout does
not prove a rollback. Stop if regional latency or clock skew exceeds the budget.

To stop, close ingress, expire all signers and revoke pilot grants. Drain
workers and confirm all old proofs fail. Rotate with fresh key material and
new expiries only after reapproval. For SQL reversal run the issuer rollback
first and management rollback second. They delete transport keys and retire
the private schemas. Never reuse secrets or reactivate archived credentials.
