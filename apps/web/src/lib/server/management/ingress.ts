import { dbOrigin } from "./token-db";
import type { IncomingMessage } from "node:http";
import { enabled, response } from "./operations";

type Surface = "management" | "control" | "mcp" | "metadata" | "issuer";
const switchOn = (surface: Surface) =>
  enabled() &&
  (surface === "management" ||
    surface === "control" ||
    (process.env.ZEN_MCP_ENABLED === "1" &&
      (surface === "mcp" || process.env.ZEN_OAUTH_ENABLED === "1")));

export async function ingress(
  req: Request | IncomingMessage,
  surface: Surface
) {
  if (!switchOn(surface)) return 404;
  const headers = req.headers;
  const get = (name: string) => {
    if (headers instanceof Headers) return headers.get(name);
    const v = headers[name];
    return typeof v === "string" ? v : null;
  };
  const url = dbOrigin();
  if (!url || get("host") !== new URL(url).host) return 404;
  const entries =
    headers instanceof Headers ? headers.entries() : Object.entries(headers);
  let size = 0;
  for (const [key, value] of entries) {
    size += Buffer.byteLength(key) + Buffer.byteLength(String(value)) + 4;
    if (size > 16384) return 413;
  }
  if (Buffer.byteLength(req.url ?? "") > 8192) return 413;
  const max =
    surface === "issuer" ? 8192 : surface === "control" ? 32768 : 262144;
  const length = get("content-length");
  if (
    get("content-encoding") ||
    (length !== null &&
      (!/^\d+$/.test(length) ||
        Number(length) > max ||
        get("transfer-encoding")))
  )
    return 413;
  return 0;
}
// Requests with a declared size are preflighted above and counted again by
// the endpoint reader. Bound undeclared streams before any credential lookup.
async function boundedStream(req: Request, max: number) {
  const reader = req.body!.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Body deadline")), 10000);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      if (parts.length >= 4096 || (bytes += value.byteLength) > max)
        throw new RangeError();
      parts.push(value);
    }
    return new Request(req.url, {
      headers: req.headers,
      method: req.method,
      signal: req.signal,
      body: new ReadableStream({
        start(controller) {
          for (const chunk of parts) controller.enqueue(chunk);
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
export function protect(
  surface: Surface,
  handler: (req: Request) => Response | Promise<Response>
) {
  return async (req: Request) => {
    const status = await ingress(req, surface);
    if (status) return response({ status });
    if (req.body) {
      try {
        req = await boundedStream(req, surface === "control" ? 32768 : 262144);
      } catch (error) {
        return response({ status: error instanceof RangeError ? 413 : 400 });
      }
    }
    const result = await handler(req);
    result.headers.set("Cache-Control", "private, no-store");
    return result;
  };
}
export const closed = () => response({ status: 404 });
