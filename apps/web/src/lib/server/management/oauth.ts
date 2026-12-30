import { issuerFor, discovery } from "@zenblog/mcp-issuer";
import { authenticate, enabled, response } from "./operations";
export function oauthOrigin() {
  if (
    !enabled() ||
    process.env.ZEN_MCP_ENABLED !== "1" ||
    process.env.ZEN_OAUTH_ENABLED !== "1"
  )
    return;
  const origin = process.env.ZEN_APP_ORIGIN;
  if (
    !origin ||
    !process.env.ZEN_OAUTH_JWKS ||
    !process.env.ZEN_OAUTH_STATE_KEY ||
    !process.env.ZEN_RPC_ISSUER_KEY ||
    !process.env.ZEN_RPC_CONTROL_KEY
  )
    return;
  if (!URL.canParse(origin)) return;
  const url = new URL(origin);
  if (
    url.origin === origin &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    return origin;
}
export function authorizationMetadata() {
  const origin = oauthOrigin();
  return origin
    ? Response.json(discovery(origin), {
        headers: { "Cache-Control": "no-store" },
      })
    : response({ status: 404 });
}
export function metadata() {
  const origin = oauthOrigin();
  if (!origin) return response({ status: 404 });
  return Response.json(
    {
      resource: origin + "/api/mcp",
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["blog:read", "drafts:read", "drafts:write"],
    },
    { headers: { "cache-control": "no-store" } }
  );
}
export function challenge() {
  const res = response({ status: 401 });
  const origin = oauthOrigin();
  if (origin)
    res.headers.set(
      "WWW-Authenticate",
      'Bearer resource_metadata="' +
        origin +
        '/.well-known/oauth-protected-resource/api/mcp"'
    );
  return res;
}
export async function mcpCredential(req: Request) {
  const pat = authenticate(req);
  if (pat) return pat;
  const origin = oauthOrigin();
  const token = /^Bearer ([-_a-zA-Z0-9]{20,256})$/i.exec(
    req.headers.get("authorization") ?? ""
  )?.[1];
  if (!origin || !token || token.startsWith("zb1_")) return null;
  return issuerFor(origin).resolve(token);
}
