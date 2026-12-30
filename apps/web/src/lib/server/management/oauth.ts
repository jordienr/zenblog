import { dbOrigin, tokenScopes } from "./token-db";
import { authenticate, enabled, response } from "./operations";
export function oauthOrigin() {
  if (
    !enabled() ||
    process.env.ZEN_MCP_ENABLED !== "1" ||
    process.env.ZEN_OAUTH_ENABLED !== "1"
  )
    return;
  return dbOrigin();
}
export function authorizationMetadata() {
  const origin = oauthOrigin();
  if (!origin) return response({ status: 404 });
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: origin + "/api/mcp-auth/auth",
      registration_endpoint: origin + "/api/mcp-auth/reg",
      token_endpoint: origin + "/api/mcp-auth/token",
      revocation_endpoint: origin + "/api/mcp-auth/revoke",
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: tokenScopes,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
export function metadata() {
  const origin = oauthOrigin();
  if (!origin) return response({ status: 404 });
  return Response.json(
    {
      resource: origin + "/api/mcp",
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: tokenScopes,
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
export function mcpCredential(req: Request) {
  const pat = authenticate(req);
  if (pat || !oauthOrigin()) return pat;
  return (
    /^Bearer (zbo_[a-zA-Z0-9_-]{43})$/i.exec(
      req.headers.get("authorization") ?? ""
    )?.[1] ?? null
  );
}
