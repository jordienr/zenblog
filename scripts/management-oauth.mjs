// Standalone local interoperability check. This provider is never bundled into Zenblog.
import { createHash, randomBytes } from "node:crypto";
import { strict as assert } from "node:assert";
import { request } from "playwright-core";
const { Provider, errors } = await import(process.env.ZEN_OIDC_PROVIDER);
const issuer = "http://127.0.0.1:56495";
const resource = "http://127.0.0.1:56493/api/mcp";
const redirect_uri = "http://127.0.0.1:56496/callback",
  client_id = "fixture-pkce";
const random = () => randomBytes(32).toString("base64url");
const idp = new Provider(issuer, {
  clients: [
    {
      client_id,
      redirect_uris: [redirect_uri],
      response_types: ["code"],
      grant_types: ["authorization_code"],
      token_endpoint_auth_method: "none",
    },
  ],
  cookies: { keys: [random()] },
  features: {
    resourceIndicators: {
      enabled: true,
      getResourceServerInfo(_ctx, uri) {
        if (uri !== resource) throw new errors.InvalidTarget();
        return {
          scope: "blog:read",
          audience: resource,
          accessTokenFormat: "opaque",
          accessTokenTTL: 120,
        };
      },
    },
  },
  pkce: { required: () => true },
});
const server = idp.listen(56495, "127.0.0.1");
const client = await request.newContext({ maxRedirects: 0 });
try {
  const discovery = await (
    await client.get(issuer + "/.well-known/openid-configuration")
  ).json();
  assert(discovery.code_challenge_methods_supported.includes("S256"));
  const verifier = random(),
    state = random();
  const query = {
    response_type: "code",
    client_id,
    redirect_uri,
    resource,
    scope: "openid blog:read",
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
  let url = new URL(
    discovery.authorization_endpoint + "?" + new URLSearchParams(query)
  );
  for (let i = 0; i < 12 && !url.href.startsWith(redirect_uri); i++) {
    assert.equal(url.origin, issuer);
    let res = await client.get(url.href, { maxRedirects: 0 });
    if (res.status() === 200) {
      const html = await res.text();
      const action = html.match(/<form[^>]*action="([^"]+)"/)?.[1];
      assert(action, "expected test login or consent");
      const submit = new URL(action, issuer);
      assert.equal(submit.origin, issuer);
      const form = html.includes('value="login"')
        ? { prompt: "login", login: "synthetic-owner", password: random() }
        : { prompt: "consent" };
      res = await client.post(submit.href, { form, maxRedirects: 0 });
    }
    assert(
      [302, 303].includes(res.status()),
      "provider rejected authorization, status " + res.status()
    );
    url = new URL(res.headers().location, issuer);
  }
  assert.equal(url.origin + url.pathname, redirect_uri);
  assert(
    url.searchParams.get("state") === state && url.searchParams.has("code"),
    "missing OAuth code"
  );
  const exchange = await client.post(discovery.token_endpoint, {
    form: {
      grant_type: "authorization_code",
      client_id,
      redirect_uri,
      resource,
      code: url.searchParams.get("code"),
      code_verifier: verifier,
    },
  });
  assert.equal(exchange.status(), 200);
  const { access_token } = await exchange.json();
  const token = await idp.AccessToken.find(access_token);
  assert.equal(token.aud, resource);
  assert(token.scope.split(" ").includes("blog:read"));
  assert(!access_token.includes("."));
  const headers = { Authorization: "Bearer " + access_token };
  for (const path of ["/posts", "/blogs", "/rpc/zen_credentials"]) {
    const endpoint = "http://127.0.0.1:56492" + path;
    const res = path.startsWith("/rpc")
      ? await client.post(endpoint, { headers, data: { action: "list" } })
      : await client.get(endpoint, { headers });
    assert.equal(res.status(), 401);
  }
  assert.equal(
    (
      await client.post(resource, { headers, data: { method: "tools/list" } })
    ).status(),
    401
  );
  assert.equal(
    (
      await client.get("http://127.0.0.1:56493/api/management/v1/blogs", {
        headers,
      })
    ).status(),
    401
  );
  await token.destroy();
  assert(!(await idp.AccessToken.find(access_token)));
  console.log(
    "OAuth PKCE passed: scoped opaque MCP audience, PostgREST and PAT-only routes reject, provider revocation passed"
  );
} finally {
  await client.dispose();
  server.closeAllConnections();
  server.close();
}
