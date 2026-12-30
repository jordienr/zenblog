#!/usr/bin/env bash
# Source only from the throwaway cluster harness before starting PostgREST.
# No hosted Auth connection, external SMTP, or live credentials.
"$ZEN_PG_BIN/createdb" -h 127.0.0.1 -p 56491 -U postgres authfixture
"$ZEN_PG_BIN/psql" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 56491 -U postgres -d authfixture -qc "
create role auth_fixture login noinherit;
create schema auth authorization auth_fixture;
alter role auth_fixture set search_path=auth,public;"
(
 cd "$(dirname "$ZEN_GOTRUE")"
 exec env -i PATH="$PATH" HOME="$lab" GOTRUE_DB_DRIVER=postgres \
 GOTRUE_DB_DATABASE_URL="postgres://auth_fixture@127.0.0.1:56491/authfixture?sslmode=disable" \
 GOTRUE_DB_NAMESPACE=auth GOTRUE_API_HOST=127.0.0.1 GOTRUE_API_PORT=56501 \
 API_EXTERNAL_URL=http://127.0.0.1:56494/auth/v1 GOTRUE_SITE_URL=https://127.0.0.1:56495 \
 GOTRUE_JWT_SECRET="$PGRST_JWT_SECRET" GOTRUE_JWT_AUD=authenticated GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated \
 GOTRUE_MAILER_AUTOCONFIRM=true GOTRUE_EXTERNAL_EMAIL_ENABLED=true \
 GOTRUE_SMTP_HOST=127.0.0.1 GOTRUE_SMTP_PORT=1 GOTRUE_SMTP_ADMIN_EMAIL=no-reply@example.invalid \
 "$ZEN_GOTRUE"
) > "$lab/gotrue.log" 2>&1 &
auth_pid=$!
for i in {1..120}; do
 if curl -fsS http://127.0.0.1:56501/health >/dev/null 2>&1; then break; fi
 if ! kill -0 "$auth_pid" 2>/dev/null; then break; fi
 sleep 0.1
done
curl -fsS http://127.0.0.1:56501/health >/dev/null || { echo "Local Auth startup failed"; exit 1; }
echo "Local GoTrue ready (SMTP loopback only)"
