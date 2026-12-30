import { workers } from "./management-workers.mjs";
import { verifyCodex } from "./management-codex.mjs";
import postgres from "postgres";
import { createServer } from "node:http";
import { createHash, randomUUID, randomBytes, createHmac } from "node:crypto";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { strict as assert } from "node:assert";
import { chromium, request } from "playwright-core";

const env = process.env;
assert.equal(env.ZEN_LOCAL_DB, "postgres://postgres@127.0.0.1:56491/postgres");
assert.equal(env.ZEN_APP_ORIGIN, "http://127.0.0.1:56493");
const home = await mkdtemp(join(tmpdir(), "login-test-"));
const realAuth = !!env.ZEN_GOTRUE;
const authOrigin = "http://127.0.0.1:56501";
const account = {
  email: "qa-" + randomUUID() + "@example.invalid",
  password: randomBytes(32).toString("hex"),
};
async function registerLocal() {
  assert(env.ZEN_CHROMIUM);
  const res = await fetch(authOrigin + "/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(account),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert(data.user.id && data.user.email_confirmed_at);
  return data.user.id;
}
const owner = realAuth ? await registerLocal() : randomUUID(),
  blog = randomUUID(),
  other = randomUUID();
const sql = postgres(env.ZEN_LOCAL_DB);
const exp = Math.floor(Date.now() / 1000) + 1800;
let jwt = "",
  cookie = "",
  passwordLogin = false,
  userChecked = false;
if (!realAuth) {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const claims =
    b64({ alg: "HS256", typ: "JWT" }) +
    "." +
    b64({ role: "authenticated", sub: owner, exp });
  jwt =
    claims +
    "." +
    createHmac("sha256", env.PGRST_JWT_SECRET)
      .update(claims)
      .digest("base64url");
  cookie =
    "sb-127-auth-token=base64-" +
    b64({
      access_token: jwt,
      refresh_token: "fake",
      expires_at: exp,
      user: { id: owner },
    });
}
const gateway = createServer(async (req, res) => {
  if (realAuth && req.url.startsWith("/auth/v1/")) {
    res.setHeader("Access-Control-Allow-Origin", config.issuer);
    res.setHeader(
      "Access-Control-Allow-Headers",
      "apikey,authorization,content-type,x-client-info,x-supabase-api-version"
    );
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    const path = req.url.slice(8);
    const login =
      path === "/token?grant_type=password" && req.method === "POST";
    if (!login && !(req.method === "GET" && path === "/user")) {
      res.writeHead(404);
      return res.end();
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const current = await fetch(authOrigin + path, {
      method: req.method,
      headers: {
        "content-type": "application/json",
        authorization: req.headers.authorization ?? "",
      },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const data = await current.text();
    if (current.ok) {
      const payload = JSON.parse(data);
      if (login) {
        jwt = payload.access_token;
        passwordLogin = payload.user?.id === owner;
      } else if (payload.id === owner) userChecked = true;
    }
    res.writeHead(current.status, { "content-type": "application/json" });
    return res.end(data);
  }
  if (!jwt || req.headers.authorization !== "Bearer " + jwt) {
    res.writeHead(401);
    return res.end("{}");
  }
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/auth/v1/user")
    return res.end(JSON.stringify({ id: owner, role: "authenticated" }));
  if (!req.url.startsWith("/rest/v1/")) {
    res.writeHead(404);
    return res.end();
  }
  const body = [];
  for await (const c of req) body.push(c);
  const remote = await fetch("http://127.0.0.1:56492/" + req.url.slice(9), {
    method: req.method,
    headers: {
      authorization: req.headers.authorization,
      "content-type": "application/json",
    },
    body: body.length ? Buffer.concat(body) : undefined,
  });
  res.writeHead(remote.status);
  res.end(await remote.text());
});
const config = {
  issuer: "https://127.0.0.1:56495",
  resource: "https://127.0.0.1:56495/api/mcp",
};
let cluster;
const listen = (s, port) => new Promise((r) => s.listen(port, "127.0.0.1", r));
const stop = (s) =>
  new Promise((r) => {
    s.closeAllConnections();
    s.close(r);
  });
let client = await request.newContext({
  maxRedirects: 0,
  storageState: {
    origins: [],
    cookies: realAuth
      ? []
      : [
          {
            name: "sb-127-auth-token",
            value: cookie.split("=")[1],
            domain: "127.0.0.1",
            path: "/",
            expires: exp,
            httpOnly: false, // Supabase SSR browser client reads its own session cookie.
            secure: true,
            sameSite: "Lax",
          },
        ],
  },
});
let child, browser;
try {
  await sql`insert into auth.users values(${owner})`;
  await sql`insert into blogs(id,user_id,title,emoji) values(${blog},${owner},'Allow','X'),(${other},${owner},'Exclude','Y')`;
  await sql`insert into zen_management.pilot(owner_id,until_at) values(${owner},now()+interval '1 hour')`;
  await listen(gateway, 56494);
  cluster = await workers();
  const allowedIP = "192.0.2.18";
  const spoof = {
    "x-forwarded-for": allowedIP,
    "x-real-ip": allowedIP,
    "x-vercel-forwarded-for": allowedIP,
    forwarded: "for=" + allowedIP,
  };
  const paths = [
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/.well-known/oauth-protected-resource/api/mcp"],
    ["GET", "/api/management/v1/openapi.json"],
    ["POST", "/api/mcp"],
    ["POST", "/api/agent-credentials"],
    ["GET", "/api/mcp-auth/jwks"],
    ["POST", "/api/mcp-auth/reg"],
    ["GET", "/api/mcp-auth/auth"],
  ];
  for (const [method, path] of paths) {
    const denied = await fetch(config.issuer + path, {
      method,
      redirect: "manual",
    });
    assert.equal(denied.status, 404, path);
  }
  console.log(
    "Both production workers deny all pilot surfaces without an IP allowlist"
  );
  await cluster.restart();
  for (const [ip, alias] of [
    ["198.51.100.2", false],
    [allowedIP, true],
    [allowedIP + ", 198.51.100.2", false],
  ]) {
    cluster.edge(ip, alias);
    for (const [method, path] of paths) {
      const resp = await fetch(config.issuer + path, {
        method,
        headers: spoof,
        redirect: "manual",
      });
      assert.equal(resp.status, 404, path);
    }
  }
  cluster.edge(allowedIP);
  const discovery = await fetch(config.issuer + paths[0][1]);
  assert.equal(discovery.status, 200);
  assert.equal((await discovery.json()).issuer, config.issuer);
  await sql`update zen_management.ingress_budget set used=599,started=clock_timestamp()`;
  const responses = await Promise.all(
    paths.slice(0, 2).map(([, path]) => fetch(config.issuer + path))
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
  assert.deepEqual(
    responses.map((r) => r.headers.get("x-fixture-worker")).sort(),
    ["0", "1"]
  );
  assert.equal((await fetch(config.resource, { method: "POST" })).status, 429);
  await sql`update zen_management.ingress_budget set used=0`;
  console.log(
    "Synthetic Vercel overwrite, alias denial, route coverage and shared two-worker pre-auth budget passed"
  );
  const register = async (body) =>
    client.post(config.issuer + "/api/mcp-auth/reg", { data: body });
  const native = {
    redirect_uris: ["http://127.0.0.1:57578/callback"],
    token_endpoint_auth_method: "none",
  };
  assert.equal(
    (
      await register({
        ...native,
        redirect_uris: ["https://external.invalid/callback"],
      })
    ).status(),
    400
  );
  assert.equal(
    (
      await register({
        ...native,
        token_endpoint_auth_method: "client_secret_basic",
      })
    ).status(),
    400
  );
  assert.equal(
    (await register({ ...native, extra: "a".repeat(8300) })).status(),
    413
  );
  assert.equal(
    (
      await client.post(config.issuer + "/api/mcp-auth/token?b=1", { form: {} })
    ).status(),
    404
  );
  assert.equal(
    (
      await client.get(config.issuer + "/api/mcp-auth/continue?next=outside")
    ).status(),
    400
  );
  assert.equal(
    (
      await client.get(config.issuer + "/api/mcp-auth/continue", {
        headers: { cookie: "zen_mcp_resume=tampered" },
      })
    ).status(),
    400
  );
  const publicClient = await (await register(native)).json();
  assert(
    publicClient.client_id &&
      !publicClient.client_secret &&
      !publicClient.registration_access_token
  );
  assert.equal(
    (
      await client.post(config.issuer + "/api/mcp-auth/internal/resolve", {
        form: { token: "invalid" },
      })
    ).status(),
    404
  );
  const args = [
    "mcp",
    "login",
    "zenblog",
    "--no-browser",
    "--oauth-client-registration",
    "dcr",
    "--scopes",
    "blog:read,drafts:read,drafts:write",
    "-c",
    'mcp_servers.zenblog.url="https://127.0.0.1:56495/api/mcp"',
    "-c",
    'mcp_oauth_credentials_store="file"',
  ];
  child = spawn("codex", args, {
    cwd: home,
    env: {
      HOME: home,
      CODEX_HOME: home,
      TMPDIR: home,
      PATH: env.PATH,
      CODEX_CA_CERTIFICATE: env.NODE_EXTRA_CA_CERTS,
      SSL_CERT_FILE: env.NODE_EXTRA_CA_CERTS,
      HTTPS_PROXY: "http://127.0.0.1:1",
      HTTP_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "localhost,127.0.0.1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise((r) => child.on("exit", r));
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (c) => (output += c));
  for (
    let i = 0;
    i < 200 && !output.includes("/auth?") && child.exitCode === null;
    i++
  )
    await new Promise((r) => setTimeout(r, 100));
  const match = output.match(
    /https:\/\/127\.0\.0\.1:56495\/api\/mcp-auth\/auth\?[^\s]+/
  );
  if (!match) {
    console.log(
      "CLI status",
      child.exitCode,
      output
        .replace(/https?:\S+/g, "[endpoint]")
        .replace(/[-_a-zA-Z0-9]{24,}/g, "[redacted]")
        .slice(0, 800)
    );
    throw Error("No authorization URL");
  }
  let url = new URL(match[0]);
  const redirect = url.searchParams.get("redirect_uri");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), config.resource);
  if (env.ZEN_CHROMIUM) {
    browser = await chromium.launch({
      executablePath: env.ZEN_CHROMIUM,
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });
    const context = await browser.newContext({
      storageState: await client.storageState(),
      ignoreHTTPSErrors: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", async (route) => {
      const target = new URL(route.request().url());
      if (
        realAuth &&
        target.origin === env.NEXT_PUBLIC_SUPABASE_URL &&
        target.pathname.startsWith("/auth/v1/")
      )
        return route.continue();
      if (target.origin === config.issuer) {
        const response = await route.fetch({ maxRedirects: 0 });

        return route.fulfill({ response });
      }
      if (target.origin + target.pathname === redirect)
        return route.fulfill({
          body: "Return to Codex",
          contentType: "text/plain",
        });
      return route.abort();
    });
    const page = await context.newPage();

    await page.goto(url.href);
    if (realAuth) {
      await page.waitForURL(config.issuer + "/sign-in?mcp=1", {
        timeout: 12000,
      });
      await page.locator("input[name=email]").fill(account.email);
      await page.locator("input[name=password]").fill(account.password);
      await page.locator("button[type=submit]").click();
      await page
        .getByRole("button", { name: "Deny" })
        .waitFor({ timeout: 12000 });
      assert(passwordLogin && userChecked);
      const state = await context.storageState();
      const session = state.cookies.find((c) => c.name === "sb-127-auth-token");
      assert(session);
      cookie = session.name + "=" + session.value;
      await client.dispose();
      client = await request.newContext({
        storageState: state,
        maxRedirects: 0,
      });
      console.log(
        "Local GoTrue signup, Chromium password login from OAuth, server getUser and consent return passed"
      );
    }
    await page.getByLabel(/Allow \(/).check();
    assert(!(await page.getByLabel(/Exclude \(/).isChecked()));
    const returned = page.waitForResponse(
      (r) => r.headers().location?.startsWith(redirect + "?") === true,
      { timeout: 10000 }
    );
    await page
      .getByRole("button", { name: "Allow selected blogs" })
      .click({ noWaitAfter: true });
    url = new URL((await returned).headers().location);
    console.log("Chromium consent passed");
  } else
    for (let i = 0; i < 8 && url.origin === config.issuer; i++) {
      let res = await client.get(url.href, { maxRedirects: 0 });
      console.log("Authorization step", i, res.status());
      if (res.status() === 200) {
        const html = await res.text();
        const csrf = html.match(/name="csrf" value="([a-f0-9]+)"/)?.[1];
        assert(
          csrf && html.includes(other) && html.includes(blog),
          "Consent form missing"
        );
        res = await client.post(url.href, {
          headers: { origin: config.issuer },
          form: { csrf, blog, decision: "allow" },
          maxRedirects: 0,
        });
      }
      assert(
        [302, 303].includes(res.status()),
        "Bad interaction status " + res.status()
      );
      url = new URL(res.headers().location, config.issuer);
    }
  assert.equal(url.origin + url.pathname, redirect);
  assert(url.searchParams.has("code"));
  child.stdin.end(url.href + "\n");
  assert.equal(
    await Promise.race([
      exited,
      new Promise((r) => setTimeout(() => r(-1), 12000).unref()),
    ]),
    0
  );
  console.log("Codex OAuth login passed");
  const synthetic = cluster.token();
  assert(synthetic);
  const [storage] =
    await sql`select count(*) as total, count(*) filter(where position(convert_to(${synthetic},'utf8') in payload)>0 or position(convert_to(${owner},'utf8') in payload)>0) as leaks from zen_oidc.state`;
  assert(Number(storage.total) > 0 && Number(storage.leaks) === 0);
  assert(cluster.stats.every((n) => n > 0));
  await cluster.restart();
  await verifyCodex(undefined, blog, home, {
    wire: cluster.wire,
    async check(id, args) {
      const rows =
        await sql`select id,published,deleted from posts where blog_id=${blog} and slug=${args.body.slug}`;
      assert.deepEqual([...rows], [{ id, published: false, deleted: false }]);
      const receipts =
        await sql`select request_key from zen_management.receipts where blog_id=${blog} and operation='create_draft' and request_key=${args.idempotencyKey}`;
      assert.equal(receipts.length, 1);
    },
  });
  assert(
    synthetic && !synthetic.includes(".") && !synthetic.startsWith("zb1_")
  );
  const headers = {
    authorization: "Bearer " + synthetic,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const url of [
    "http://127.0.0.1:56492/posts",
    "http://127.0.0.1:56492/blogs",
    config.issuer + "/api/management/v1/blogs",
  ]) {
    assert.equal((await fetch(url, { headers })).status, 401);
  }
  const mcp = () =>
    fetch(config.resource, {
      headers,
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: { name: "list_blogs", arguments: {} },
      }),
    });
  const active = await mcp();
  assert.equal(active.status, 200);
  const visible = await active.text();
  assert(
    visible.includes(blog) &&
      !visible.includes(other) &&
      !visible.includes(synthetic)
  );
  const rows =
    await sql`select g.blog_id,g.credential_id from zen_management.grants g join zen_management.credentials c on c.id=g.credential_id where owner_id=${owner}`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].blog_id, blog);
  const revoke = await fetch("http://127.0.0.1:56492/rpc/zen_credentials", {
    method: "POST",
    headers: {
      authorization: "Bearer " + jwt,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      action: "revoke",
      payload: { id: rows[0].credential_id },
    }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await mcp()).status, 401);
  console.log("OAuth token confined to MCP, revoked session rejected");
  console.log("OAuth issuer restart and blog selection passed");
  async function authorize(decision) {
    const verifier = randomBytes(48).toString("base64url");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: publicClient.client_id,
      redirect_uri: native.redirect_uris[0],
      scope: "blog:read",
      state: randomUUID(),
      resource: config.resource,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const anon = await request.newContext({ maxRedirects: 0 });
    const redirect = async (res) => {
      assert(
        [302, 303].includes(res.status()),
        "Redirect status " + res.status()
      );
      return new URL(res.headers().location, config.issuer);
    };
    const approval = await redirect(
      await anon.get(config.issuer + "/api/mcp-auth/auth?" + params)
    );
    assert(approval.pathname.startsWith("/api/mcp-auth/approve/"));
    const login = await redirect(await anon.get(approval.href));
    assert.equal(login.pathname + login.search, "/sign-in?mcp=1");
    if (decision === "deny" && browser) {
      const pending = await anon.storageState();
      pending.cookies.push(
        (await client.storageState()).cookies.find(
          (c) => c.name === "sb-127-auth-token"
        )
      );
      const context = await browser.newContext({
        storageState: pending,
        ignoreHTTPSErrors: true,
        serviceWorkers: "block",
      });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === config.issuer
          ? route.continue()
          : route.abort()
      );
      const page = await context.newPage();
      await page.goto(login.href);
      await page
        .getByRole("button", { name: "Deny" })
        .waitFor({ timeout: 10000 });
      assert(page.url() === approval.href);
      await context.close();
      console.log(
        "Browser sign-in return with restored fixture session passed"
      );
    }
    const next = await redirect(
      await anon.get(config.issuer + "/api/mcp-auth/continue")
    );
    assert(next.href === approval.href);
    assert.equal(
      (await anon.get(config.issuer + "/api/mcp-auth/continue")).status(),
      400
    );
    const state = await anon.storageState();
    await anon.dispose();
    state.cookies.push(
      (await client.storageState()).cookies.find(
        (c) => c.name === "sb-127-auth-token"
      )
    );
    const signed = await request.newContext({
      storageState: state,
      maxRedirects: 0,
    });
    try {
      const html = await (await signed.get(approval.href)).text();
      const csrf = html.match(/name="csrf" value="([a-f0-9]+)"/)?.[1];
      assert(csrf);
      const form = { csrf, blog, decision };
      assert.equal(
        (
          await signed.post(approval.href, {
            headers: { origin: "https://external.invalid" },
            form,
          })
        ).status(),
        403
      );
      const resume = await redirect(
        await signed.post(approval.href, {
          headers: { origin: config.issuer },
          form,
        })
      );
      const callback = await redirect(await signed.get(resume.href));
      assert(callback.searchParams.get("state") === params.get("state"));
      if (decision === "deny") {
        assert.equal(callback.searchParams.get("error"), "access_denied");
        return;
      }
      const code = callback.searchParams.get("code");
      assert(code);
      return () =>
        client.post(config.issuer + "/api/mcp-auth/token", {
          form: {
            grant_type: "authorization_code",
            client_id: publicClient.client_id,
            redirect_uri: native.redirect_uris[0],
            code,
            code_verifier: verifier,
            resource: config.resource,
          },
        });
    } finally {
      await signed.dispose();
    }
  }
  await authorize("deny");
  console.log("Anonymous resume, origin checks and denial passed");
  const exchange = await authorize("allow");
  const results = await Promise.all([exchange(), exchange()]);
  assert.deepEqual(results.map((r) => r.headers()["x-fixture-worker"]).sort(), [
    "0",
    "1",
  ]);
  assert.deepEqual(results.map((r) => r.status()).sort(), [200, 400]);
  assert.equal((await exchange()).status(), 400);
  console.log("Concurrent cross-worker code exchange and replay passed");
  const fresh = await authorize("allow");
  const token = (await (await fresh()).json()).access_token;
  assert(token);
  headers.authorization = "Bearer " + token;
  assert.equal((await mcp()).status, 200);
  const rev = await client.post(config.issuer + "/api/mcp-auth/revoke", {
    form: { client_id: publicClient.client_id, token },
  });
  assert.equal(rev.status(), 200);
  assert.equal((await mcp()).status, 401);
  console.log("OAuth client revocation passed");
  cluster.checkLogs([
    account.email,
    account.password,
    owner,
    blog,
    other,
    synthetic,
    token,
    cookie,
    jwt,
    env.ZEN_OAUTH_STATE_KEY,
    env.ZEN_OAUTH_JWKS,
    env.ZEN_AGENT_HMAC,
    env.ZEN_RPC_AGENT_KEY,
    env.ZEN_RPC_CONTROL_KEY,
    env.ZEN_RPC_ISSUER_KEY,
  ]);
  console.log("Production worker stdout/stderr canary checks passed");
} finally {
  child?.kill();
  await browser?.close();
  await client.dispose();
  await cluster?.close();
  await stop(gateway);
  await sql.end();
  await rm(home, { recursive: true, force: true });
}
