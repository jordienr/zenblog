import { Hono } from "hono";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  authenticate,
  catalogScopes,
  enabled,
  execute,
  names,
  operations,
  readJson,
  response,
} from "./operations";
const prefix = "/api/management/v1";
function openapi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const name of names) {
    const [method, path, input, summary] = operations[name];
    const schema = zodToJsonSchema(input, {
      $refStrategy: "none",
      target: "openApi3",
    }) as { properties: Record<string, unknown>; required?: string[] };
    const { body, ...params } = schema.properties;
    const parameters = Object.entries(params).map(([key, value]) => {
      const header =
        key === "ifMatch"
          ? "If-Match"
          : key === "idempotencyKey"
          ? "Idempotency-Key"
          : null;
      return {
        name: header ?? key,
        in: header
          ? "header"
          : path.includes("{" + key + "}")
          ? "path"
          : "query",
        required: schema.required?.includes(key) ?? false,
        schema:
          key === "ifMatch"
            ? {
                type: "string",
                example: catalogScopes[name]
                  ? '"' + "a".repeat(64) + '"'
                  : '"1"',
              }
            : value,
      };
    });
    (paths[path] ??= {})[method.toLowerCase()] = {
      operationId: name,
      summary,
      parameters,
      ...(body
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: body } },
            },
          }
        : {}),
      responses: {
        [name.startsWith("create_") ? 201 : 200]: {
          description: "Successful operation",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["data"],
                properties: { data: {} },
              },
            },
          },
        },
        default: {
          description: "Error",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  code: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
        },
      },
    };
  }
  return {
    openapi: "3.0.3",
    info: { title: "Zenblog management", version: "1.0.0" },
    servers: [{ url: prefix }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    },
    paths,
  };
}
export const api = new Hono().basePath(prefix);
api.onError(() => response({ status: 503 }));
api.notFound(() => response({ status: 404 }));
api.get("/openapi.json", (c) =>
  enabled() ? c.json(openapi()) : response({ status: 404 })
);
for (const op of names) {
  const [method, path] = operations[op];
  api.on(method, path.replace(/\{(\w+)\}/g, ":$1"), async (c) => {
    if (!enabled()) return response({ status: 404 });
    const req = c.req.raw,
      token = authenticate(req);
    if (!token) return response({ status: 401 });
    const input: Record<string, unknown> = { ...c.req.param() };
    for (const [key, val] of new URL(req.url).searchParams) {
      if (
        ["list_categories", "list_tags", "list_authors"].includes(op) &&
        ["q", "archived"].includes(key)
      ) {
        if (
          key in input ||
          (key === "archived" && !["true", "false"].includes(val))
        )
          return response({ status: 422 });
        input[key] = key === "archived" ? val === "true" : val;
        continue;
      }
      if (
        !["offset", "limit"].includes(key) ||
        key in input ||
        !/^\d+$/.test(val)
      )
        return response({ status: 422 });
      input[key] = Number(val);
    }
    if (method !== "GET") {
      // Bound unauthenticated work before reading JSON or parsing TipTap.
      // Dispatch still authorizes the write inside its own transaction.
      const access = await execute(token, "list_blogs", {});
      if (access.status !== 200) return response(access);
      input.idempotencyKey = req.headers.get("idempotency-key");
      if (!op.startsWith("create_")) {
        const pattern = catalogScopes[op]
          ? /^"([a-f0-9]{64})"$/
          : /^"([1-9]\d*)"$/;
        const match = pattern.exec(req.headers.get("if-match") ?? "");
        if (!match) return response({ status: 428 });
        input.ifMatch = catalogScopes[op] ? match[1] : Number(match[1]);
      }
      if (!["publish_post", "unpublish_post"].includes(op)) {
        try {
          input.body = await readJson(req);
        } catch (e) {
          return response({ status: e instanceof RangeError ? 413 : 422 });
        }
      } else if (req.body) {
        const reader = req.body.getReader();
        try {
          // Empty chunks do not establish EOF. Never consume an unbounded stream.
          for (let chunks = 0; ; chunks++) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength || chunks >= 15) {
              void reader.cancel().catch(() => {});
              return response({ status: 422 });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
    }
    return response(await execute(token, op, input));
  });
}
