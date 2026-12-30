import { z } from "zod";
export const tokenScopes = [
  "blog:read",
  "drafts:read",
  "drafts:write",
  "posts:publish",
  "posts:write",
  "taxonomy:write",
  "authors:write",
] as const;
// The data and OAuth RPCs run as anon. Never carry inbound cookies, JWTs,
// user-selected URLs or server credentials into this path.
export async function publicRpc(kind: "run" | "oauth", body: unknown) {
  const apikey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (
    !dbOrigin() ||
    !apikey?.startsWith("sb_publishable_") ||
    !base ||
    (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(base) &&
      !(testLoopback() && /^http:\/\/127\.0\.0\.1:\d+$/.test(base)))
  )
    throw Error();
  const r = await fetch(base + "/rest/v1/rpc/zen_token_" + kind, {
    method: "POST",
    headers: { apikey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(6500),
  });
  if (!r.ok) throw Error();
  return z
    .object({
      status: z.number().int().min(200).max(599),
      data: z.unknown().optional(),
    })
    .parse(await r.json());
}

const testLoopback = () =>
  !process.env.VERCEL &&
  /^https:\/\/127\.0\.0\.1:\d+$/.test(process.env.ZEN_TOKEN_ORIGIN ?? "");

export function dbOrigin() {
  const raw = process.env.ZEN_TOKEN_ORIGIN;
  if (
    !raw ||
    (!testLoopback() &&
      (process.env.VERCEL !== "1" ||
        process.env.VERCEL_ENV !== "production")) ||
    !URL.canParse(raw) ||
    (!/^https:\/\/[a-z0-9.-]+$/.test(raw) &&
      !(testLoopback() && /^https:\/\/127\.0\.0\.1:\d+$/.test(raw))) ||
    new URL(raw).origin !== raw
  )
    return;
  return raw;
}
