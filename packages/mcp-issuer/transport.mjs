import { createHmac, randomUUID } from "node:crypto";

// Server module only. Each proof is valid for exactly one signed operation.
// Never forward an inbound Authorization, Prefer, Cookie, URL or request body.
function destination() {
  const origin = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (origin === "http://127.0.0.1:56494") return "http://127.0.0.1:56492";
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(origin ?? ""))
    throw Error("Unknown RPC origin");
  return origin;
}
export function signOperation(kind, op, data) {
  const key = {
    agent: process.env.ZEN_RPC_AGENT_KEY,
    issuer: process.env.ZEN_RPC_ISSUER_KEY,
    control: process.env.ZEN_RPC_CONTROL_KEY,
  }[kind];
  if (!/^[a-f0-9]{64}$/.test(key ?? "")) throw Error("Missing signer");
  const message = JSON.stringify({
    aud: destination(),
    op,
    data,
    nonce: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 15,
  });
  const proof = createHmac("sha256", Buffer.from(key, "hex"))
    .update("zen-rpc-v1." + kind + "." + message)
    .digest("hex");
  return { kind, message, proof };
}
export async function bridge(kind, op, data) {
  const host = destination();
  const apikey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!apikey) throw Error("Missing public configuration");
  const path = host.startsWith("https:")
    ? "/rest/v1/rpc/zen_bridge"
    : "/rpc/zen_bridge";
  const result = await fetch(host + path, {
    method: "POST",
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(8500),
    headers: { "content-type": "application/json", apikey },
    body: JSON.stringify(signOperation(kind, op, data)),
  });
  if (!result.ok) throw Error("RPC unavailable");
  const reply = await result.json();
  if (reply?.ok !== true) throw Error("RPC rejected");
  return reply.result;
}
