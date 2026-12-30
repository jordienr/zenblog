import { publicRpc } from "./token-db";
import { z } from "zod";
import { canonicalDocument } from "./content";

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
const catalogPage = page.extend({
  q: z.string().trim().min(1).max(80).optional(),
  archived: z.boolean().optional(),
});
const archive = z.object({ archived: z.boolean() }).strict();
const reference = z.object({ name, slug: fields.shape.slug }).strict();
const nonempty = (value: object) => Object.keys(value).length > 0;
const etag = z.string().regex(/^[a-f0-9]{64}$/);
const createRef = blog.extend({ idempotencyKey: requestKey, body: reference });
const updateRef = blog.extend({
  resourceId: identifier,
  idempotencyKey: requestKey,
  ifMatch: etag,
  body: reference.partial().refine(nonempty).or(archive),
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
  get_blog: [
    "GET",
    "/blogs/{blogId}",
    blog,
    "Read blog title, description and ETag.",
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
    updateRef.extend({
      body: tagFields.partial().refine(nonempty).or(archive),
    }),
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
    updateRef.extend({
      body: authorFields.partial().refine(nonempty).or(archive),
    }),
    "Change a public author name or slug.",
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
  list_authors: [
    "GET",
    "/blogs/{blogId}/authors",
    catalogPage,
    "List authors.",
  ],
  list_tags: ["GET", "/blogs/{blogId}/tags", catalogPage, "List tags."],
  list_categories: [
    "GET",
    "/blogs/{blogId}/categories",
    catalogPage,
    "List categories.",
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
};
export function authenticate(request: Request) {
  const m = /^Bearer (zb1_[a-zA-Z0-9_-]{43})$/i.exec(
    request.headers.get("authorization") ?? ""
  );
  return m?.[1] ?? null;
}
type Result = { status: number; data?: unknown };
export async function execute(
  token: string,
  op: Op,
  input: unknown
): Promise<Result> {
  if (!enabled()) return { status: 404 };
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
    const args = body
      ? {
          ...body,
          ...(body.content ? canonicalDocument(body.content) : {}),
          ...(catalogScopes[op] ? { ...rest, ifMatch } : {}),
        }
      : rest;
    parsed = {
      blogId,
      postId,
      ifMatch: typeof ifMatch === "number" ? ifMatch : undefined,
      idempotencyKey,
      args,
    };
  } catch {
    return { status: 422 };
  }
  try {
    return await publicRpc("run", { token, operation: op, input: parsed });
  } catch {
    return { status: 503 };
  }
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
