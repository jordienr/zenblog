import { createHmac, randomBytes } from "node:crypto";
import postgres from "postgres";
import { z } from "zod";
import { renderDocument } from "./content";

const id = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const positive = z.number().int().positive().safe();
const fields = z
  .object({
    title: z.string().trim().min(1).max(300),
    slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,199}$/),
    excerpt: z.string().max(5000).optional(),
    content: z
      .object({
        type: z.literal("doc"),
        content: z.array(z.record(z.unknown())),
      })
      .strict()
      .describe(
        "TipTap document. Text blocks, lists, headings 2-6 and HTTP(S) links only."
      ),
    categoryId: positive.nullable().optional(),
    tagIds: z.array(identifier).max(100).optional(),
    authorIds: z.array(positive).max(100).optional(),
  })
  .strict();
const blog = z.object({ blogId: id }).strict();
const post = blog.extend({ postId: identifier });
const page = blog.extend({
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().nonnegative().max(100000).optional(),
});
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
const change = post.extend({ idempotencyKey: requestKey, ifMatch: positive });
const empty = z.object({}).strict();
const name = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[^<>\x00-\x1F]+$/);
const reference = z.object({ name, slug: fields.shape.slug }).strict();
const nonempty = (value: object) => Object.keys(value).length > 0;
const etag = z.string().regex(/^[a-f0-9]{64}$/);
const createRef = blog.extend({ idempotencyKey: requestKey, body: reference });
const updateRef = blog.extend({
  resourceId: identifier,
  idempotencyKey: requestKey,
  ifMatch: etag,
  body: reference.partial().refine(nonempty),
});
const plain = z
  .string()
  .max(2000)
  .regex(/^[^<>]*$/)
  .nullable()
  .optional();
const tagFields = reference.extend({ description: plain });
const authorFields = reference.extend({
  bio: plain,
  twitter: z
    .string()
    .regex(/^@?[A-Za-z0-9_]{1,15}$/)
    .nullable()
    .optional(),
});
export const operations = {
  create_media: [
    "POST",
    "/blogs/{blogId}/media",
    blog.extend({
      idempotencyKey: requestKey,
      body: z
        .object({
          mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
          base64: z
            .string()
            .min(4)
            .max(245760)
            .regex(/^[a-zA-Z0-9+/]+={0,2}$/),
        })
        .strict(),
    }),
    "Upload a small PNG, JPEG or WebP as base64. No URLs.",
  ],
  create_blog: [
    "POST",
    "/blogs",
    z
      .object({
        idempotencyKey: requestKey,
        body: z
          .object({
            title: name,
            emoji: z
              .string()
              .trim()
              .min(1)
              .max(24)
              .regex(/^[^<>]+$/),
            description: z
              .string()
              .max(2000)
              .regex(/^[^<>]*$/)
              .optional(),
          })
          .strict(),
      })
      .strict(),
    "Create a new blog for a Pro account. Does not grant access to the new blog.",
  ],
  get_blog: [
    "GET",
    "/blogs/{blogId}",
    blog,
    "Read blog title, description and ETag.",
  ],
  update_blog: [
    "PATCH",
    "/blogs/{blogId}",
    blog.extend({
      idempotencyKey: requestKey,
      ifMatch: etag,
      body: z
        .object({
          title: name,
          description: z
            .string()
            .max(2000)
            .regex(/^[^<>]*$/),
        })
        .strict()
        .partial()
        .refine(nonempty),
    }),
    "Update public blog title or description.",
  ],
  create_tag: [
    "POST",
    "/blogs/{blogId}/tags",
    createRef.extend({ body: tagFields }),
    "Create a public tag.",
  ],
  update_tag: [
    "PATCH",
    "/blogs/{blogId}/tags/{resourceId}",
    updateRef.extend({ body: tagFields.partial().refine(nonempty) }),
    "Change a public tag, including its use in published posts.",
  ],
  create_category: [
    "POST",
    "/blogs/{blogId}/categories",
    createRef,
    "Create a public category.",
  ],
  update_category: [
    "PATCH",
    "/blogs/{blogId}/categories/{resourceId}",
    updateRef,
    "Change a public category.",
  ],
  create_author: [
    "POST",
    "/blogs/{blogId}/authors",
    createRef.extend({ body: authorFields }),
    "Create a public author.",
  ],
  update_author: [
    "PATCH",
    "/blogs/{blogId}/authors/{resourceId}",
    updateRef.extend({ body: authorFields.partial().refine(nonempty) }),
    "Change a public author name or slug.",
  ],
  set_draft_cover: [
    "PATCH",
    "/blogs/{blogId}/posts/{postId}/cover",
    change.extend({
      body: z.object({ mediaId: positive.nullable() }).strict(),
    }),
    "Use an existing uploaded image as a draft cover. Null clears the cover.",
  ],
  list_blogs: [
    "GET",
    "/blogs",
    empty,
    "List authorized blogs and granted scopes.",
  ],
  list_posts: [
    "GET",
    "/blogs/{blogId}/posts",
    page,
    "List authorized posts in a blog.",
  ],
  list_authors: ["GET", "/blogs/{blogId}/authors", page, "List authors."],
  list_tags: ["GET", "/blogs/{blogId}/tags", page, "List tags."],
  list_categories: [
    "GET",
    "/blogs/{blogId}/categories",
    page,
    "List categories.",
  ],
  list_media: [
    "GET",
    "/blogs/{blogId}/media",
    page,
    "List uploaded media names and IDs.",
  ],
  get_post: [
    "GET",
    "/blogs/{blogId}/posts/{postId}",
    post,
    "Read post and current revision.",
  ],
  update_published: [
    "PATCH",
    "/blogs/{blogId}/posts/{postId}/published",
    change.extend({ body: fields.partial().refine(nonempty) }),
    "Edit a live article. Changes are immediately public.",
  ],
  trash_post: [
    "POST",
    "/blogs/{blogId}/posts/{postId}/trash",
    change,
    "Move an article to trash. Live articles are withdrawn.",
  ],
  restore_post: [
    "POST",
    "/blogs/{blogId}/posts/{postId}/restore",
    change,
    "Restore a trashed article as an unpublished draft.",
  ],
  list_trash: [
    "GET",
    "/blogs/{blogId}/trash",
    page,
    "List articles moved to trash through management.",
  ],
  create_draft: [
    "POST",
    "/blogs/{blogId}/posts",
    blog.extend({ idempotencyKey: requestKey, body: fields }),
    "Create an unpublished draft.",
  ],
  update_draft: [
    "PATCH",
    "/blogs/{blogId}/posts/{postId}",
    change.extend({
      body: fields.partial().refine((v) => Object.keys(v).length > 0),
    }),
    "Edit an unpublished draft using its revision.",
  ],
  publish_post: [
    "POST",
    "/blogs/{blogId}/posts/{postId}/publish",
    change,
    "Publish a server-rendered draft. Requires explicit publishing permission.",
  ],
  unpublish_post: [
    "POST",
    "/blogs/{blogId}/posts/{postId}/unpublish",
    change,
    "Withdraw a published post.",
  ],
} as const;
export type Op = keyof typeof operations;
export const names = Object.keys(operations) as Op[];
export const enabled = () => process.env.ZEN_MANAGEMENT_ENABLED === "1";
export const catalogScopes: Partial<Record<Op, string>> = {
  create_tag: "taxonomy:write",
  update_tag: "taxonomy:write",
  create_category: "taxonomy:write",
  update_category: "taxonomy:write",
  create_author: "authors:write",
  update_author: "authors:write",
  update_blog: "blog:admin",
};
export const mediaHost = () => process.env.R2_PUBLIC_DOMAIN;
export const available = (op: Op) => {
  if (
    ["list_trash", "trash_post", "restore_post"].includes(op) &&
    process.env.ZEN_TRASH_ENABLED !== "1"
  )
    return false;
  if (operations[op][0] === "GET") return true;
  if (process.env.ZEN_EDITOR_V1 !== "1") return false;
  if (op === "create_blog") return process.env.ZEN_BLOG_CREATE_ENABLED === "1";
  if (op === "create_media")
    return (
      process.env.ZEN_MEDIA_ENABLED === "1" &&
      /^[a-zA-Z0-9.-]+$/.test(mediaHost() ?? "") &&
      !!process.env.R2_IMAGES_BUCKET_NAME
    );
  if (op === "set_draft_cover")
    return (
      process.env.ZEN_CATALOG_ENABLED === "1" &&
      /^[A-Za-z0-9.-]+$/.test(mediaHost() ?? "")
    );
  if (catalogScopes[op])
    return (
      process.env.ZEN_CATALOG_ENABLED === "1" &&
      process.env.ZEN_PUBLISH_ENABLED === "1"
    );
  return (
    !["publish_post", "unpublish_post", "update_published"].includes(op) ||
    process.env.ZEN_PUBLISH_ENABLED === "1"
  );
};

export function digest(token: string) {
  const key = process.env.ZEN_AGENT_HMAC;
  if (!key || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Missing key");
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(token)
    .digest("hex");
}
export function newToken() {
  return "zb1_" + randomBytes(32).toString("base64url");
}
export function authenticate(request: Request) {
  const m = /^Bearer (zb1_[a-zA-Z0-9_-]{43})$/i.exec(
    request.headers.get("authorization") ?? ""
  );
  return m ? digest(m[1]!) : null;
}
let pool: ReturnType<typeof postgres> | undefined;
function database() {
  const url = process.env.ZEN_AGENT_DB;
  if (!url || new URL(url).username.split(".")[0] !== "zen_agent")
    throw Error();
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(
    new URL(url).hostname
  );
  if (
    new URL(url).search ||
    !["postgres:", "postgresql:"].includes(new URL(url).protocol)
  )
    throw Error();
  return (pool ??= postgres(url, {
    ssl: local ? false : { rejectUnauthorized: true },
    max: 4,
    prepare: false,
    connect_timeout: 4,
    idle_timeout: 15,
    onnotice: () => {},
  }));
}
export async function admitPilot() {
  const [row] = await database()`select zen_management.admit() as allowed`;
  return row?.allowed === true;
}
export type Result = { createBlogs?: boolean; status: number; data?: unknown };
export async function execute(
  hash: string | { digest: string; accessKey: string },
  op: Op,
  input: unknown
): Promise<Result> {
  if (!enabled() || !available(op)) return { status: 404 };
  let parsed;
  try {
    const validated = operations[op][2].parse(input);
    const { blogId, postId, ifMatch, idempotencyKey, body, ...rest } =
      validated as {
        blogId?: string;
        postId?: string;
        ifMatch?: number | string;
        idempotencyKey?: string;
        body?: Record<string, unknown>;
      };
    if (op === "create_media") {
      if (typeof hash !== "string") return { status: 403 };
      const { upload } = await import("./upload");
      return upload(
        database(),
        hash,
        blogId!,
        idempotencyKey!,
        body as { mime: string; base64: string },
        mediaHost()!
      );
    }
    const args = body
      ? {
          ...body,
          ...(body.content ? renderDocument(body.content) : {}),
          ...(catalogScopes[op] ? { ...rest, ifMatch } : {}),
          ...(op === "set_draft_cover" ? { mediaHost: mediaHost() } : {}),
        }
      : op === "trash_post"
      ? { allowPublished: process.env.ZEN_PUBLISH_ENABLED === "1" }
      : rest;
    parsed = {
      blogId,
      postId,
      ifMatch: typeof ifMatch === "number" ? ifMatch : undefined,
      idempotencyKey,
      args: JSON.stringify(args),
    };
  } catch {
    return { status: 422 };
  }
  const { blogId, postId, ifMatch, idempotencyKey, args } = parsed;
  const sql = database();
  if (typeof hash !== "string") {
    const [result] = await sql`select zen_management.run_oauth(${
      hash.accessKey
    },${hash.digest},${op},${blogId ?? null},${
      postId ?? null
    },${args}::text::jsonb,${ifMatch ?? null},${
      idempotencyKey ?? null
    }) as answer`;
    return result!.answer as Result;
  }
  const [row] = await sql`select zen_management.run(${hash},${op},${
    blogId ?? null
  },${postId ?? null},${args}::text::jsonb,${ifMatch ?? null},${
    idempotencyKey ?? null
  }) as answer`;
  return row!.answer as Result;
}
const codes: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  412: "stale_revision",
  413: "too_large",
  422: "invalid_input",
  428: "if_match_required",
  429: "rate_limited",
  503: "unavailable",
};
export function response({ status, data }: Result) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (
    data &&
    typeof data === "object" &&
    "revision" in data &&
    typeof data.revision === "number"
  )
    headers.set("ETag", '"' + data.revision + '"');
  if (
    data &&
    typeof data === "object" &&
    "etag" in data &&
    typeof data.etag === "string"
  )
    headers.set("ETag", '"' + data.etag + '"');
  if (status === 401) headers.set("WWW-Authenticate", 'Bearer realm="Zenblog"');
  if (status === 429) headers.set("Retry-After", "60");
  return Response.json(
    status < 300
      ? { data }
      : { code: codes[status], requestId: crypto.randomUUID() },
    { status, headers }
  );
}
export async function readJson(req: Request, max = 262144) {
  if (
    !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")
  )
    throw Error();

  const length = req.headers.get("content-length");
  if (length !== null && !/^[0-9]+$/.test(length)) throw Error();
  if (length !== null && Number(length) > max) throw new RangeError();
  const reader = req.body?.getReader();
  if (!reader) throw Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (chunks.length >= 4096 || (size += value.byteLength) > max) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
  );
}
