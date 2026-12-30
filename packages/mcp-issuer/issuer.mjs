import { signOperation } from "./transport.mjs";
import { Provider, errors } from "oidc-provider";
import { createServerClient, parseCookieHeader } from "@supabase/ssr";

import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { store } from "./store.mjs";

const bytes = () => randomBytes(32).toString("hex");
const same = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
async function read(req) {
  let data = "";
  for await (const part of req) {
    data += part.toString();
    if (data.length > 8192) throw Error();
  }
  return new URLSearchParams(data);
}
const rights = ["blog:read", "drafts:read", "drafts:write"];
const validOrigin = (s) =>
  new URL(s).origin === s &&
  (s.startsWith("https://") || new URL(s).hostname === "127.0.0.1");
const prefix = "/api/mcp-auth";
const routes = {
  authorization: prefix + "/auth",
  registration: prefix + "/reg",
  token: prefix + "/token",
  revocation: prefix + "/revoke",
  jwks: prefix + "/jwks",
};
export function discovery(origin) {
  return {
    issuer: origin,
    authorization_endpoint: origin + routes.authorization,
    registration_endpoint: origin + routes.registration,
    token_endpoint: origin + routes.token,
    revocation_endpoint: origin + routes.revocation,
    jwks_uri: origin + routes.jwks,
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: rights,
  };
}
let instance;
export function issuerFor(issuer) {
  if (instance?.origin === issuer) return instance;
  if (!validOrigin(issuer)) throw Error("Invalid origin");
  const resource = issuer + "/api/mcp";
  const stateKey = process.env.ZEN_OAUTH_STATE_KEY;
  const jwks = JSON.parse(process.env.ZEN_OAUTH_JWKS ?? "{}");
  if (!/^[a-f0-9]{64}$/.test(stateKey ?? "") || !jwks?.keys?.length)
    throw Error("Issuer configuration");
  const { Adapter, allow } = store(Buffer.from(stateKey, "hex"));
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL,
    anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secure = issuer.startsWith("https:");
  const approvals = new Adapter("Approval");
  const sign = (s) => createHmac("sha256", stateKey).update(s).digest("hex");
  const provider = new Provider(issuer, {
    jwks,
    routes,
    // Never silently reuse a previous blog selection after dashboard account changes.
    async loadExistingGrant(ctx) {
      const id = ctx.oidc.result?.consent?.grantId;
      if (id) return ctx.oidc.provider.Grant.find(id);
    },
    adapter: Adapter,
    cookies: {
      keys: [sign("cookies")],
      short: { sameSite: "lax", secure },
      long: { sameSite: "lax", secure },
    },
    responseTypes: ["code"],
    clientAuthMethods: ["none"],
    clientDefaults: {
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    interactions: { url: (_ctx, i) => prefix + "/approve/" + i.uid },
    findAccount: async (_ctx, accountId) => ({
      accountId,
      claims: async () => ({ sub: accountId }),
    }),
    ttl: {
      Interaction: 300,
      Session: 900,
      AuthorizationCode: 60,
      AccessToken: 900,
      Grant: 900,
    },
    pkce: { required: () => true },
    features: {
      pushedAuthorizationRequests: { enabled: false },
      userinfo: { enabled: false },
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      registration: {
        enabled: true,
        issueRegistrationAccessToken: false,
        idFactory(ctx) {
          const data = ctx.oidc.body;
          const redirects = data.redirect_uris;
          if (
            data.token_endpoint_auth_method !== "none" ||
            !Array.isArray(redirects) ||
            redirects.length !== 1 ||
            !/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}\/callback(?:\/[a-zA-Z0-9_-]{8,64})?$/.test(
              redirects[0]
            )
          )
            throw new errors.InvalidClientMetadata(
              "Public loopback client required"
            );
          // Preserve only the native redirect. No external client metadata, JWKS,
          // registration token, refresh grant or secret.
          ctx.oidc.body = {
            redirect_uris: redirects,
            application_type: "native",
            token_endpoint_auth_method: "none",
            response_types: ["code"],
            grant_types: ["authorization_code"],
          };
          return bytes();
        },
      },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, uri) {
          if (uri !== resource) throw new errors.InvalidTarget();
          return {
            scope: rights.join(" "),
            audience: resource,
            accessTokenFormat: "opaque",
            accessTokenTTL: 900,
          };
        },
      },
    },
  });
  // Koa only sees a reconstructed Host and scheme, never forwarded client headers.
  provider.proxy = true;
  const callback = provider.callback();
  async function resolve(value) {
    if (!/^[-_a-zA-Z0-9]{20,256}$/.test(value)) return null;
    if (!(await allow("resolve"))) return "rate_limited";
    const token = await provider.AccessToken.find(value);
    if (
      !token ||
      token.aud !== resource ||
      !token.grantId ||
      !(await provider.Grant.find(token.grantId))
    )
      return null;
    const approved = await approvals.find(token.grantId);
    if (
      !approved ||
      approved.client !== token.clientId ||
      approved.owner !== token.accountId ||
      approved.scopes.some((s) => !token.scope.split(" ").includes(s))
    )
      return null;
    return {
      digest: approved.digest,
      accessKey: new Adapter("AccessToken").key(value),
    };
  }
  const handler = async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const deny = (status = 403) => {
      res.writeHead(status);
      res.end("Access denied");
    };
    try {
      const canonical = new URL(issuer);
      if (
        req.headers.host !== canonical.host ||
        !req.url.startsWith(prefix + "/") ||
        Buffer.byteLength(req.url) > 8192
      )
        return deny(400);
      const url = new URL(req.url, issuer);
      if (
        url.origin !== issuer ||
        req.url.split("?")[0] !== url.pathname ||
        url.searchParams.has("access_token")
      )
        return deny(400);
      for (const k of Object.keys(req.headers))
        if (
          k === "forwarded" ||
          k.startsWith("x-forwarded-") ||
          k === "x-original-url" ||
          k === "x-rewrite-url"
        )
          delete req.headers[k];
      req.headers.host = canonical.host;
      req.headers["x-forwarded-proto"] = canonical.protocol.slice(0, -1);
      const path = url.pathname.slice(prefix.length);
      const get = req.method === "GET",
        post = req.method === "POST";
      const approve = /^\/approve\/[A-Za-z0-9_-]{16,128}$/.test(path);
      const bucket =
        get && /^\/auth(?:\/[A-Za-z0-9_-]{16,128})?$/.test(path)
          ? "authorization"
          : post && path === "/reg"
          ? "registration"
          : post && path === "/token"
          ? "token"
          : post && path === "/revoke"
          ? "revocation"
          : ((get || post) && approve) || (get && path === "/continue")
          ? "consent"
          : null;
      if (get && path === "/jwks" && !url.search)
        return await callback(req, res);
      if (!bucket || (post && url.search)) return deny(404);
      if (get && path !== "/auth" && url.search) return deny(400);
      if (post) {
        const type = req.headers["content-type"]
          ?.split(";")[0]
          ?.trim()
          .toLowerCase();
        const length = req.headers["content-length"];
        if (
          req.headers["content-encoding"] ||
          type !==
            (path === "/reg"
              ? "application/json"
              : "application/x-www-form-urlencoded")
        )
          return deny(415);
        if (
          req.headers["transfer-encoding"] ||
          !length ||
          !/^\d+$/.test(length)
        )
          return deny(411);
        if (Number(length) > 8192) return deny(413);
      }
      if (!(await allow(bucket))) {
        res.setHeader("Retry-After", "60");
        return deny(429);
      }
      const resumePath = prefix + "/continue";
      const redirect = (location) => {
        res.writeHead(303, { Location: location });
        res.end();
      };
      const resumeCookie = (value, maxAge) =>
        `zen_mcp_resume=${value}; Path=${resumePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${
          secure ? "; Secure" : ""
        }`;
      if (path === "/continue") {
        const saved =
          parseCookieHeader(req.headers.cookie ?? "").find(
            (c) => c.name === "zen_mcp_resume"
          )?.value ?? "";
        res.setHeader("Set-Cookie", resumeCookie("", 0));
        const match =
          /^([A-Za-z0-9_-]{16,128})\.([0-9]{13})\.([a-f0-9]{64})$/.exec(saved);
        if (
          !match ||
          Date.now() > Number(match[2]) ||
          !same(match[3], sign("resume:" + match[1] + "." + match[2]))
        )
          return deny(400);
        return redirect(prefix + "/approve/" + match[1]);
      }
      if (!approve) return await callback(req, res);
      const { uid, params } = await provider.interactionDetails(req, res);
      if (
        path !== "/approve/" + uid ||
        params.resource !== resource ||
        params.code_challenge_method !== "S256"
      )
        return deny();
      if (
        !/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}\/callback(?:\/[a-zA-Z0-9_-]{8,64})?$/.test(
          params.redirect_uri
        )
      )
        return deny();
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; form-action 'self' ${params.redirect_uri}; frame-ancestors 'none'; base-uri 'none'`
      );
      const scopes = rights.filter((s) =>
        String(params.scope).split(" ").includes(s)
      );
      if (!scopes.length) return deny();
      const sb = createServerClient(supabaseUrl, anonKey, {
        cookies: {
          getAll: () => parseCookieHeader(req.headers.cookie ?? ""),
          setAll: () => {},
        },
      });
      const {
        data: { user },
      } = await sb.auth.getUser();
      if (!user) {
        if (!get) return deny(401);
        const nonce = uid + "." + (Date.now() + 300000);
        res.setHeader(
          "Set-Cookie",
          resumeCookie(nonce + "." + sign("resume:" + nonce), 300)
        );
        return redirect("/sign-in?mcp=1");
      }
      const { data: pilot } = await sb.rpc("zen_credentials", {
        action: "pilot",
      });
      if (pilot !== true) return deny();
      const { data: blogs, error } = await sb
        .from("blogs")
        .select("id,title")
        .eq("user_id", user.id)
        .order("title")
        .limit(100);
      if (error || !blogs?.length) return deny();
      const csrf = sign("approve:" + uid + ":" + user.id);
      if (req.method === "GET") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(`<!doctype html><html lang="en"><title>Zenblog permission</title><main><h1>Allow an agent to access Zenblog?</h1>
      <p>Unverified local application at ${esc(
        params.redirect_uri
      )}. Only approve a sign-in you started.</p>
      <p>For 15 minutes this app may ${scopes
        .map(
          (s) =>
            ({
              "blog:read": "read public posts and blog details",
              "drafts:read": "read drafts",
              "drafts:write": "create and change drafts",
            }[s])
        )
        .join(", ")} on the selected blogs.</p>
      <form method="post"><input type="hidden" name="csrf" value="${csrf}">
      ${blogs
        .map(
          (b) =>
            `<p><label><input type="checkbox" name="blog" value="${
              b.id
            }"> ${esc(b.title)} (${b.id})</label></p>`
        )
        .join("")}
      <button name="decision" value="deny">Deny</button> <button name="decision" value="allow">Allow selected blogs</button></form></main></html>`);
      }
      if (req.method !== "POST" || req.headers.origin !== issuer) return deny();
      const form = await read(req);
      if (!same(form.get("csrf"), csrf)) return deny();
      if (form.get("decision") !== "allow")
        return await provider.interactionFinished(
          req,
          res,
          { error: "access_denied" },
          { mergeWithLastSubmission: false }
        );
      const chosen = [...new Set(form.getAll("blog"))];
      if (
        !chosen.length ||
        chosen.length > 25 ||
        chosen.some((id) => !blogs.some((b) => b.id === id))
      )
        return deny();
      const grant = new provider.Grant({
        clientId: params.client_id,
        accountId: user.id,
      });
      grant.addResourceScope(resource, scopes.join(" "));
      if (String(params.scope).split(" ").includes("openid"))
        grant.addOIDCScope("openid");
      const grantId = await grant.save();
      const digest = bytes();
      const { error: denied } = await sb.rpc("zen_credentials", {
        action: "create",
        payload: signOperation("control", "create", {
          actor: user.id,
          payload: {
            name: "MCP OAuth " + params.client_id.slice(0, 8),
            digest,
            expiresAt: new Date(Date.now() + 900000).toISOString(),
            grants: chosen.map((blogId) => ({ blogId, scopes })),
          },
        }),
      });
      if (denied) return deny();
      await approvals.upsert(
        grantId,
        { grantId, digest, client: params.client_id, owner: user.id, scopes },
        900
      );
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: user.id }, consent: { grantId } },
        { mergeWithLastSubmission: false }
      );
    } catch {
      if (!res.headersSent) deny();
      else res.end();
    }
  };
  instance = { origin: issuer, handler, resolve };
  return instance;
}
