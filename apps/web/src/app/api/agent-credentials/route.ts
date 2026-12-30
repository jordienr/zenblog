import { dbOrigin, tokenScopes } from "@/lib/server/management/token-db";
import { protect, closed } from "@/lib/server/management/ingress";
import { z } from "zod";
import { createClient } from "@/lib/server/supabase";
import {
  enabled,
  readJson,
  response,
} from "@/lib/server/management/operations";
const grant = z
  .object({
    blogId: z.string().uuid(),
    scopes: z.array(z.enum(tokenScopes)).min(1).max(tokenScopes.length),
  })
  .strict();
const details = z
  .object({
    name: z.string().trim().min(1).max(80),
    expiresAt: z.string().datetime(),
    grants: z.array(grant).max(25),
  })
  .strict();
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("revoke"), id: z.string().uuid() }).strict(),
  details.extend({ action: z.literal("create") }),
]);
async function handle(req: Request) {
  if (!enabled()) return response({ status: 404 });
  if (req.headers.get("origin") !== dbOrigin())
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
    const r = await sb.rpc(
      "zen_token_control" as never,
      { action, payload } as never
    );
    if (r.error) return response({ status: 403 });
    return response(
      z
        .object({ status: z.number(), data: z.unknown().optional() })
        .parse(r.data)
    );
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
