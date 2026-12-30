import { signOperation } from "@zenblog/mcp-issuer/transport";
import { protect, closed } from "@/lib/server/management/ingress";
import { z } from "zod";
import { createClient } from "@/lib/server/supabase";
import {
  digest,
  enabled,
  newToken,
  readJson,
  response,
} from "@/lib/server/management/operations";
const grant = z
  .object({
    blogId: z.string().uuid(),
    scopes: z
      .array(
        z.enum([
          "blog:read",
          "drafts:read",
          "drafts:write",
          "posts:publish",
          "taxonomy:write",
          "authors:write",
          "media:attach",
          "blog:admin",
          "posts:write",
          "posts:trash",
          "posts:restore",
        ])
      )
      .min(1)
      .max(12),
  })
  .strict();
const details = z
  .object({
    name: z.string().trim().min(1).max(80),
    expiresAt: z.string().datetime(),
    createBlogs: z.boolean().optional(),
    grants: z.array(grant).max(25),
  })
  .strict();
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("revoke"), id: z.string().uuid() }).strict(),
  details.extend({ action: z.literal("create") }),
  details.extend({ action: z.literal("rotate"), id: z.string().uuid() }),
]);
async function handle(req: Request) {
  if (!enabled()) return response({ status: 404 });
  if (
    req.headers.get("origin") !==
    (process.env.ZEN_APP_ORIGIN ?? new URL(req.url).origin)
  )
    return response({ status: 403 });
  try {
    const sb = await createClient();
    const {
      data: { user },
    } = await sb.auth.getUser();
    if (!user) return response({ status: 401 });
    const parsed = command.safeParse(
      await readJson(req, 32768).catch(() => null)
    );
    if (!parsed.success) return response({ status: 422 });
    const { action, ...payload } = parsed.data;
    const token =
      action === "create" || action === "rotate" ? newToken() : undefined;
    // Remove the local RPC type bridge after generating types from the migrated schema.
    const { data, error } = await sb.rpc(
      "zen_credentials" as never,
      {
        action,
        payload: token
          ? signOperation("control", action, {
              actor: user.id,
              payload: { ...payload, digest: digest(token) },
            })
          : payload,
      } as never
    );
    if (error)
      return response({
        status:
          error.code === "42501" ? 403 : error.code === "PT429" ? 429 : 422,
      });
    return response({ status: 200, data: token ? { token } : data });
  } catch {
    return response({ status: 503 });
  }
}
export const GET = closed;
export const POST = protect("control", handle);
export const PATCH = closed;
export const PUT = closed;
export const OPTIONS = closed;
export const DELETE = closed;
export const HEAD = closed;
