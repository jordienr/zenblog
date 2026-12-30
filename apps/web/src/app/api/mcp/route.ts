import { protect, closed } from "@/lib/server/management/ingress";
import { challenge, mcpCredential } from "@/lib/server/management/oauth";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  catalogScopes,
  available,
  enabled,
  execute,
  names,
  operations,
  readJson,
  response,
} from "@/lib/server/management/operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function handle(req: Request) {
  try {
    if (!enabled() || process.env.ZEN_MCP_ENABLED !== "1")
      return response({ status: 404 });
    const origin = req.headers.get("origin");
    if (
      origin !== null &&
      origin !== (process.env.ZEN_APP_ORIGIN ?? new URL(req.url).origin)
    )
      return response({ status: 403 });
    const hash = await mcpCredential(req);
    if (hash === "rate_limited") return response({ status: 429 });
    if (!hash) return challenge();
    const access = await execute(hash, "list_blogs", {});
    if (access.status !== 200)
      return access.status === 401 ? challenge() : response(access);
    // Discovery is filtered for convenience. Dispatch always rechecks the specific blog.
    const grants = access.data as { scopes: string[] }[];
    const visible = (name: (typeof names)[number]) =>
      name === "create_blog"
        ? !!access.createBlogs
        : name === "list_blogs" ||
          grants.some(({ scopes }) => {
            if (name === "create_media")
              return (
                scopes.includes("blog:read") && scopes.includes("media:upload")
              );
            if (name === "update_published")
              return ["blog:read", "posts:publish", "posts:write"].every((s) =>
                scopes.includes(s)
              );
            if (name === "trash_post")
              return ["drafts:read", "posts:trash"].every((s) =>
                scopes.includes(s)
              );
            if (name === "restore_post" || name === "list_trash")
              return [
                "drafts:read",
                "posts:restore",
                ...(name === "restore_post" ? ["drafts:write"] : []),
              ].every((s) => scopes.includes(s));
            const permission = catalogScopes[name];
            if (permission)
              return [permission, "blog:read", "posts:publish"].every((s) =>
                scopes.includes(s)
              );
            if (name === "set_draft_cover")
              return (
                scopes.includes("drafts:write") &&
                scopes.includes("media:attach")
              );
            if (name === "create_draft" || name === "update_draft")
              return scopes.includes("drafts:write");
            if (name === "publish_post" || name === "unpublish_post")
              return ["drafts:read", "blog:read", "posts:publish"].every((s) =>
                scopes.includes(s)
              );
            return (
              scopes.includes("blog:read") ||
              (["get_post", "list_posts"].includes(name) &&
                scopes.includes("drafts:read"))
            );
          });
    let message;
    try {
      message = await readJson(req);
      if (!message || typeof message !== "object" || Array.isArray(message))
        return response({ status: 400 });
    } catch (e) {
      return response({ status: e instanceof RangeError ? 413 : 400 });
    }
    const server = new Server(
      { name: "zenblog", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: names
        .filter(available)
        .filter(visible)
        .map((name) => {
          const [method, , schema, description] = operations[name];
          const inputSchema = zodToJsonSchema(schema, {
            $refStrategy: "none",
          }) as { type: "object" };
          return {
            name,
            description,
            inputSchema,
            annotations: {
              readOnlyHint: method === "GET",
              destructiveHint: method !== "GET",
            },
          };
        }),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const name = names.find((op) => op === params.name && available(op));
      let result;
      try {
        result = name
          ? await execute(hash, name, params.arguments ?? {})
          : { status: 404 };
      } catch {
        result = { status: 503 };
      }
      const data = await response(result).json();
      return {
        isError: result.status >= 400,
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
        structuredContent: data,
      };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const res = await transport.handleRequest(req, { parsedBody: message });
      res.headers.set("Cache-Control", "private, no-store");
      return res;
    } finally {
      await server.close();
    }
  } catch {
    return response({ status: 503 });
  }
}
export const GET = closed;
export const POST = protect("mcp", handle);
export const PATCH = closed;
export const PUT = closed;
export const OPTIONS = closed;
export const DELETE = closed;
export const HEAD = closed;
