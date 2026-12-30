import { createServerClient } from "@supabase/ssr";
import {
  OAuthClientMetadataSchema,
  OAuthTokensSchema,
  OAuthClientInformationFullSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { NextApiRequest, NextApiResponse } from "next";
import { createHash } from "node:crypto";
import { publicRpc } from "./token-db";
import { z } from "zod";
const cookie = "__Host-zen-flow";
const path = "/api/mcp-auth/";
const csrf = (s: string) =>
  createHash("sha256")
    .update("zen-consent-v1:" + s)
    .digest("hex");
const consent = z.object({
  client: z.string().regex(/^[\w-]{43}$/),
  redirect: z
    .string()
    .regex(/^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/callback(?:\/[\w-]+)?$/),
  grants: z.array(
    z.object({
      blogId: z.string().uuid(),
      scopes: z.array(z.string().regex(/^[a-z:]+$/)),
    })
  ),
});
function single(form: URLSearchParams) {
  const keys = [...form.keys()];
  if (new Set(keys).size !== keys.length) throw Error();
  return Object.fromEntries(form);
}
async function read(req: NextApiRequest) {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const part of req) {
    if ((n += part.length) > 8192) throw Error();
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}
// A small protocol adapter. Client binding, PKCE, one-use codes, per-blog
// consent and bearer issuance are enforced by PostgreSQL, even without Next.
export async function tokenIssuer(
  req: NextApiRequest,
  res: NextApiResponse,
  origin: string
) {
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  const fail = (error = "invalid_request", status = 400) =>
    res.status(status).json({ error });
  try {
    const url = new URL(req.url!, origin);
    if (
      url.origin !== origin ||
      !req.url?.startsWith(path) ||
      (url.search && url.pathname !== path + "auth")
    )
      return fail();
    const route = url.pathname.slice(path.length);
    const post = req.method === "POST",
      get = req.method === "GET";
    const mime = req.headers["content-type"]?.split(";")[0]?.toLowerCase();
    if (
      req.headers.authorization ||
      (post &&
        mime !==
          (route === "reg"
            ? "application/json"
            : "application/x-www-form-urlencoded"))
    )
      return fail();
    const rpc = (action: string, payload: unknown) =>
      publicRpc("oauth", { action, payload });
    if (post && ["reg", "token", "revoke"].includes(route)) {
      const body = await read(req);
      const args =
        route === "reg" ? JSON.parse(body) : single(new URLSearchParams(body));
      if (route === "reg") OAuthClientMetadataSchema.parse(args);
      const r = await rpc(
        route === "reg"
          ? "register"
          : route === "token"
          ? "exchange"
          : "revoke",
        args
      );
      if (r.status === 429) return fail("temporarily_unavailable", 429);
      if (r.status >= 400)
        return fail(
          route === "reg" ? "invalid_client_metadata" : "invalid_grant"
        );
      if (route === "revoke") return res.status(200).end();
      return res
        .status(r.status)
        .json(
          (route === "reg"
            ? OAuthClientInformationFullSchema
            : OAuthTokensSchema
          ).parse(r.data)
        );
    }
    if (get && route === "auth") {
      const r = await rpc("start", single(url.searchParams));
      if (r.status !== 200) return fail("invalid_request", r.status);
      const { ticket } = z
        .object({ ticket: z.string().regex(/^[\w-]{43}$/) })
        .parse(r.data);
      res.setHeader(
        "Set-Cookie",
        cookie +
          "=" +
          ticket +
          "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300"
      );
      return res.redirect(303, origin + path + "continue");
    }
    const ticket = req.cookies[cookie];
    if (
      route !== "continue" ||
      !ticket ||
      !/^[\w-]{43}$/.test(ticket) ||
      !(get || post)
    )
      return fail();
    if (post && req.headers.origin !== origin)
      return fail("access_denied", 403);
    const sb = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll: () =>
            Object.entries(req.cookies).map(([name, value]) => ({
              name,
              value: value ?? "",
            })),
          setAll: () => {},
        },
      }
    );
    const {
      data: { user },
    } = await sb.auth.getUser();
    if (!user)
      return get
        ? res.redirect(303, origin + "/sign-in?mcp=1")
        : fail("access_denied", 403);
    async function control(action: string, grants?: unknown) {
      const { data, error } = await sb.rpc("zen_token_control", {
        action,
        payload: { ticket, grants },
      });
      if (error || data?.status !== 200) throw Error();
      return data.data;
    }
    const info = consent.parse(await control("inspect"));
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " +
        info.redirect
    );
    if (get) {
      const groups = info.grants
        .map(
          (g) =>
            "<fieldset><legend>" +
            g.blogId +
            "</legend>" +
            g.scopes
              .map(
                (s) =>
                  '<p><label><input type="checkbox" name="scope.' +
                  g.blogId +
                  '" value="' +
                  s +
                  '">' +
                  s +
                  "</label></p>"
              )
              .join("") +
            "</fieldset>"
        )
        .join("");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res
        .status(200)
        .send(
          "<!doctype html><title>Zenblog access</title><h1>Allow access to Zenblog?</h1><p>Only continue if you started this sign-in in your local agent. The client is unverified. Check the callback address and port.</p><p>" +
            info.client +
            " · " +
            info.redirect +
            '</p><p>Select blog:read for each blog you allow. Leave all boxes empty to exclude a blog. Publishing and catalog changes are public. Access lasts at most 15 minutes.</p><form method="post"><input type="hidden" name="csrf" value="' +
            csrf(ticket) +
            '">' +
            groups +
            '<button name="choice" value="deny">Deny</button> <button name="choice" value="approve">Allow selected blogs</button></form>'
        );
    }
    const form = new URLSearchParams(await read(req));
    if (form.get("csrf") !== csrf(ticket) || form.getAll("choice").length !== 1)
      return fail("access_denied", 403);
    const grants = info.grants
      .map(({ blogId }) => ({ blogId, scopes: form.getAll("scope." + blogId) }))
      .filter((g) => g.scopes.length);
    const approved = form.get("choice") === "approve";
    const out = await control(approved ? "approve" : "deny", grants);
    if (out.redirect !== info.redirect) throw Error();
    const dest = new URL(info.redirect);
    dest.searchParams.set("state", out.state);
    if (approved) dest.searchParams.set("code", out.code);
    else dest.searchParams.set("error", "access_denied");
    res.setHeader(
      "Set-Cookie",
      cookie + "=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
    );
    return res.redirect(303, dest.href);
  } catch {
    return fail();
  }
}
