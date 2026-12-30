#!/usr/bin/env bash
set -euo pipefail
: "${ZEN_PG_BIN:?path to a local PostgreSQL bin directory}"
: "${ZEN_POSTGREST:?path to the local PostgREST executable}"
"$ZEN_PG_BIN/postgres" --version
lab=$(mktemp -d)
trap 'if [[ -n "${auth_pid:-}" ]]; then kill "$auth_pid" 2>/dev/null || true; fi; if [[ -n "${next_pid:-}" ]]; then kill "$next_pid" 2>/dev/null || true; fi; if [[ -n "${rest_pid:-}" ]]; then kill "$rest_pid" 2>/dev/null || true; fi; "$ZEN_PG_BIN/pg_ctl" -D "$lab/data" -m immediate stop >/dev/null || true; rm -rf -- "$lab"' EXIT
"$ZEN_PG_BIN/initdb" -U postgres -D "$lab/data" --auth=trust --locale=C -E UTF8 >/dev/null
"$ZEN_PG_BIN/pg_ctl" -D "$lab/data" -l "$lab/database.log" -o "-p 56491 -c unix_socket_directories='' -h 127.0.0.1" start
export ZEN_LOCAL_DB=postgres://postgres@127.0.0.1:56491/postgres
export PGRST_JWT_SECRET=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
export ZEN_AGENT_HMAC=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
export ZEN_AGENT_DB=postgres://zen_agent@127.0.0.1:56491/postgres
export NEXT_PUBLIC_ZEN_AGENT_SETTINGS=1 ZEN_BLOG_CREATE_ENABLED=1 ZEN_TRASH_ENABLED=1 ZEN_CATALOG_ENABLED=1 R2_PUBLIC_DOMAIN=images.example.invalid ZEN_EDITOR_V1=1 ZEN_MANAGEMENT_ENABLED=1 ZEN_MCP_ENABLED=1 ZEN_PUBLISH_ENABLED=1
node --input-type=module <<'EOF'
import postgres from 'postgres'
import {readFileSync,readdirSync} from 'node:fs'
const db=postgres(process.env.ZEN_LOCAL_DB,{max:1,onnotice:()=>{}})
await db.unsafe(readFileSync('scripts/management-fixture.sql','utf8'))
for (const f of readdirSync('supabase/migrations').filter(x=>x.endsWith('.sql')).sort()){
 if(f.endsWith('_management_v1.sql')&&process.env.ZEN_SCHEMA_CONTRACT){
  const {compareContract}=await import('./scripts/management-contract.mjs')
  await compareContract(db,process.env.ZEN_SCHEMA_CONTRACT)
 }
 await db.unsafe(readFileSync('supabase/migrations/'+f,'utf8'))
}
const check=readFileSync('supabase/checks/management_runtime.sql','utf8')
await db.unsafe(check)
for(const grant of ['grant select(title) on public.posts to public','grant execute on function public.zen_credentials(text,jsonb) to public','grant zen_agent to zen_issuer']){
 let blocked=false
 try{await db.begin(async tx=>{await tx.unsafe(grant);await tx.unsafe(check)})}catch(e){if(e.code!=='P0001')throw e;blocked=true}
 if(!blocked)throw Error("Expected role audit failure")
}
await db.unsafe(check)
await db.unsafe('alter role zen_agent login; alter role zen_issuer login')
for(const role of ['zen_agent','zen_issuer']){
 const client=postgres('postgres://'+role+'@127.0.0.1:56491/postgres',{max:1})
 const [result]=await client`select current_user as actor,current_setting('statement_timeout') as statement,current_setting('lock_timeout') as lock,current_setting('idle_in_transaction_session_timeout') as idle,current_setting('search_path') as path`
 if(result.actor!==role||result.statement!=='6s'||result.lock!=='2s'||result.idle!=='8s'||result.path!=='pg_catalog')throw Error("Runtime role settings mismatch")
 await client.end()
}
console.log("NOLOGIN role checks, PUBLIC and membership rejection, statement/lock/idle timeouts passed")
await db.end()
EOF
if [[ -n "${ZEN_GOTRUE:-}" ]]; then source scripts/management-gotrue.sh; fi
# Simulate direct Vercel environment explicitly, only in these loopback fixtures.
export VERCEL=1 VERCEL_ENV=preview ZEN_PILOT_VERIFIED=direct-preview ZEN_PILOT_IPS=127.0.0.1
export PGRST_DB_URI=postgres://rest_login@127.0.0.1:56491/postgres PGRST_DB_ANON_ROLE=anon PGRST_SERVER_HOST=127.0.0.1 PGRST_SERVER_PORT=56492
"$ZEN_POSTGREST" >"$lab/rest.log" 2>&1 &
rest_pid=$!
for i in {1..100}; do if curl -sS http://127.0.0.1:56492/ >/dev/null 2>&1; then break; fi; sleep 0.1; done
kill -0 "$rest_pid" || { tail "$lab/rest.log"; exit 1; }
export ZEN_APP_ORIGIN=http://127.0.0.1:56493 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:56494 NEXT_PUBLIC_SUPABASE_ANON_KEY=fixture
export ZEN_OAUTH_DB=postgres://zen_issuer@127.0.0.1:56491/postgres
if [[ "${ZEN_TEST_LOGIN:-}" = 1 ]]; then
  export ZEN_OAUTH_ENABLED=1
  export ZEN_OAUTH_STATE_KEY=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
  export ZEN_OAUTH_JWKS=$(node -e 'process.stdout.write(JSON.stringify({keys:[require("node:crypto").generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"jwk"})]}))')
  export NODE_EXTRA_CA_CERTS="$lab/ca.crt" ZEN_TEST_CERT="$lab/server.crt" ZEN_TEST_TLS_KEY="$lab/server.key"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=TestCA -addext "basicConstraints=critical,CA:TRUE" -keyout "$lab/ca.key" -out "$NODE_EXTRA_CA_CERTS" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj /CN=127.0.0.1 -keyout "$ZEN_TEST_TLS_KEY" -out "$lab/server.csr" 2>/dev/null
  echo "subjectAltName=IP:127.0.0.1" > "$lab/extensions"
  openssl x509 -req -in "$lab/server.csr" -CA "$NODE_EXTRA_CA_CERTS" -CAkey "$lab/ca.key" -days 1 -CAcreateserial -out "$ZEN_TEST_CERT" -extfile "$lab/extensions" 2>/dev/null
fi
start_next() {
  local args=(dev --webpack)
  if [[ "${ZEN_TEST_PROD:-}" = 1 ]]; then args=(start); fi
  export NEXT_FONT_GOOGLE_MOCKED_RESPONSES="$lab/fonts.cjs"
  echo "module.exports=new Proxy({}, { get:()=> '@font-face { font-family: Fixture; src: local(Arial); }' });" > "$lab/fonts.cjs"
  export ZEN_APP_ORIGIN=http://127.0.0.1:56493 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:56494 NEXT_PUBLIC_SUPABASE_ANON_KEY=fixture NEXT_TELEMETRY_DISABLED=1 NEXT_IGNORE_INCORRECT_LOCKFILE=1
  (cd apps/web && exec ../../node_modules/.bin/next "${args[@]}" --hostname 127.0.0.1 --port 56493) > "$lab/next.log" 2>&1 &
  next_pid=$!
  for i in {1..120}; do
    kill -0 "$next_pid" || { tail -40 "$lab/next.log"; exit 1; }
    if curl -sS http://127.0.0.1:56493/api/management/v1/openapi.json >/dev/null 2>&1; then break; fi
    sleep 0.25
  done
}
legacy_test() {
  export ZEN_OAUTH_ENABLED=0 ZEN_MEDIA_ENABLED=0 NEXT_PUBLIC_ZEN_AGENT_SETTINGS=0 ZEN_BLOG_CREATE_ENABLED=0 ZEN_TRASH_ENABLED=0 ZEN_CATALOG_ENABLED=0 ZEN_EDITOR_V1=0 ZEN_MANAGEMENT_ENABLED=0 ZEN_MCP_ENABLED=0 ZEN_PUBLISH_ENABLED=0
  start_next
  node scripts/management-browser.mjs || { tail -20 "$lab/next.log"; exit 1; }
}
if [[ "${ZEN_MIGRATED_OFF:-}" = 1 ]]; then
 ZEN_LEGACY=1 legacy_test
elif [[ "${ZEN_TEST_WORKERS_ONLY:-}" = 1 ]]; then
 node scripts/management-login.mjs
elif [[ "${ZEN_LEGACY:-}" != 1 ]]; then
if [[ "${ZEN_TEST_NEXT:-}" = 1 ]]; then start_next; fi
node_modules/.bin/vitest run --config scripts/management.vitest.mts --silent || { if [[ -f "$lab/next.log" ]]; then tail -35 "$lab/next.log"; fi; exit 1; }
if [[ "${ZEN_TEST_LOGIN:-}" = 1 ]]; then node scripts/management-login.mjs; fi
if [[ -n "${ZEN_OIDC_PROVIDER:-}" ]]; then node scripts/management-oauth.mjs; fi
if [[ -n "${ZEN_CHROMIUM:-}" ]]; then node scripts/management-browser.mjs || { tail -20 "$lab/next.log"; exit 1; }; fi
fi
node --input-type=module <<'EOF'
import postgres from 'postgres'
import {readFileSync} from 'node:fs'
const db=postgres(process.env.ZEN_LOCAL_DB,{max:1})
await db.unsafe(readFileSync("supabase/rollback/mcp_issuer.sql","utf8"))
await db.unsafe(readFileSync("supabase/rollback/management_v1.sql","utf8"))
await db.end()
console.log('Rollback passed')
EOF

if [[ "${ZEN_LEGACY:-}" = 1 ]]; then legacy_test; fi
