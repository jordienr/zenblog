import { trustedPilot } from "@/lib/server/management/ingress";
import { it, expect, vi, beforeAll, afterAll } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import postgres from "postgres";
import { PostgrestClient } from "@supabase/postgrest-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { POST as rawMcp } from "@/app/api/mcp/route";
import { POST as rawControl } from "@/app/api/agent-credentials/route";
import { GET as rawManage } from "@/app/api/management/v1/[...route]/route";
import { GET as publicRead } from "@/app/api/public/[...route]/route";
import { execute, digest } from "@/lib/server/management/operations";
import { createZenblogClient } from "../packages/zenblog/src/index";

vi.mock("lib/axiom", () => ({
  trackApiUsage: vi.fn(),
  axiom: { ingest: vi.fn() },
  AXIOM_DATASETS: {},
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () =>
      session
        ? [
            {
              name: "sb-127-auth-token",
              value:
                "base64-" +
                Buffer.from(
                  JSON.stringify({
                    access_token: jwt(session),
                    refresh_token: "fixture",
                    expires_at: Math.floor(Date.now() / 1000) + 900,
                    user: { id: session },
                  })
                ).toString("base64url"),
            },
          ]
        : [],
  }),
}));
let usePublicFactory = false;
vi.mock("@/lib/server/supabase", async () => {
  const actual = await vi.importActual<typeof import("@/lib/server/supabase")>(
    "@/lib/server/supabase"
  );
  return {
    createPublicClient: () =>
      usePublicFactory ? actual.createPublicClient() : rest(),
    createClient: async () =>
      Object.assign(rest(session), {
        auth: {
          getUser: async () => ({
            data: { user: session ? { id: session } : null },
          }),
        },
      }),
  };
});
if (
  process.env.ZEN_LOCAL_DB !== "postgres://postgres@127.0.0.1:56491/postgres" ||
  process.env.ZEN_AGENT_DB !== "postgres://zen_agent@127.0.0.1:56491/postgres"
)
  throw Error("Use scripts/management-test.sh only");
const sql = postgres(process.env.ZEN_LOCAL_DB);
const a = randomUUID(),
  b = randomUUID(),
  a1 = randomUUID(),
  a2 = randomUUID(),
  b1 = randomUUID(),
  tag = randomUUID();
const origin = process.env.ZEN_APP_ORIGIN ?? "http://localhost:8082",
  api = origin + "/api/management/v1",
  restURL = "http://127.0.0.1:56492";
let session: string | undefined = a;
function jwt(sub: string, extra = {}) {
  const encode = (x: unknown) =>
    Buffer.from(JSON.stringify(x)).toString("base64url");
  const data =
    encode({ alg: "HS256", typ: "JWT" }) +
    "." +
    encode({
      role: "authenticated",
      sub,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...extra,
    });
  return (
    data +
    "." +
    createHmac("sha256", process.env.PGRST_JWT_SECRET!)
      .update(data)
      .digest("base64url")
  );
}
// Simulate only the ingress fields Next would supply on the local listener.
function edge(route: (request: Request) => Promise<Response>) {
  return (r: Request) => {
    r.headers.set("host", new URL(origin).host);
    r.headers.set("x-forwarded-for", "127.0.0.1");
    return route(r);
  };
}
const mcp = edge(rawMcp),
  control = edge(rawControl),
  manage = edge(rawManage);
function rest(uid?: string) {
  return new PostgrestClient(restURL, {
    headers: uid ? { Authorization: "Bearer " + jwt(uid) } : {},
  });
}
async function credentials(body: unknown) {
  return control(
    new Request(origin + "/api/agent-credentials", {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}
const all = ["blog:read", "drafts:read", "drafts:write", "posts:publish"];
const options = (name: string, scopes = all) => ({
  action: "create",
  name,
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  grants: [
    { blogId: a1, scopes },
    { blogId: a2, scopes: ["blog:read"] },
  ],
});
async function issue(name: string, scopes = all) {
  const res = await credentials(options(name, scopes));
  expect(res.status).toBe(200);
  return (await res.json()).data.token as string;
}
let token: string, limited: string;
const root = "/blogs/" + a1 + "/posts";
const document = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "Hello <script>alert(1)</script>" }],
    },
  ],
};
const draft = {
  title: "Test",
  slug: "article",
  content: document,
  categoryId: 1,
  authorIds: [1],
  tagIds: [tag],
};
function call(
  path: string,
  method = "GET",
  body?: unknown,
  auth = token,
  rev?: number | string,
  key = randomUUID()
) {
  const headers: Record<string, string> = {
    Authorization: "Bearer " + auth,
    "Content-Type": "application/json",
    "Idempotency-Key": key,
  };
  if (rev) headers["If-Match"] = '"' + rev + '"';
  return manage(
    new Request(api + path, { method, headers, body: JSON.stringify(body) })
  );
}
beforeAll(async () => {
  await sql`insert into auth.users values (${a}),(${b})`;
  await sql`insert into blogs(id,user_id,title,emoji) values (${a1},${a},'First','📰'),(${a2},${a},'Second','📰'),(${b1},${b},'Foreign','📰')`;
  await sql`insert into tags(id,blog_id,name,slug) values(${tag},${a1},'News','news')`;
  await sql`insert into categories(blog_id,name,slug) values(${a1},'News','news'),(${b1},'Other','other')`;
  await sql`insert into authors(blog_id,name,slug) values(${a1},'J','j'),(${b1},'B','b')`;
  await sql`insert into zen_management.pilot(owner_id,until_at) values(${a},now()+interval '1 day')`;
  token = await issue("publisher");
  limited = await issue("writer", all.slice(0, 3));
});
afterAll(() => sql.end());
it("limits dashboard control and hides hashes", async () => {
  session = b;
  expect((await credentials(options("bad"))).status).toBe(403);
  session = undefined;
  expect((await credentials({ action: "list" })).status).toBe(401);
  session = a;
  const res = await (await credentials({ action: "list" })).text();
  expect(res).not.toContain("digest");
  expect(res).not.toContain(token);
  expect((await call("/blogs", "GET", undefined, "invalid")).status).toBe(401);
  expect((await (await call("/blogs")).json()).data).toHaveLength(2);
  expect((await call("/blogs/" + b1 + "/posts")).status).toBe(404);
  expect((await call("/blogs/" + a2 + "/posts", "POST", draft)).status).toBe(
    403
  );
  expect(
    (await (await call("/openapi.json")).json()).paths["/blogs/{blogId}/posts"]
      .post.operationId
  ).toBe("create_draft");
  for (const path of ["tags", "authors", "categories", "media"])
    expect((await call("/blogs/" + a1 + "/" + path)).status).toBe(200);
});
it("denies direct PostgREST access, including agent tokens and OAuth JWTs", async () => {
  for (const key of ["", jwt(a), token]) {
    const headers = key ? { Authorization: "Bearer " + key } : {};
    for (const path of [
      "/credentials",
      "/grants",
      "/receipts",
      "/audit",
      "/rpc/run",
    ]) {
      const res = await fetch(restURL + path, {
        headers: { ...headers, "Accept-Profile": "zen_management" },
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    const res = await fetch(restURL + "/posts", { headers });
    expect(res.status).toBe(key === token ? 401 : 200);
  }
  for (const key of ["", jwt(a, { client_id: "third-party" }), token]) {
    const res = await fetch(restURL + "/rpc/zen_credentials", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: "Bearer " + key } : {}),
      },
      body: '{"action":"list"}',
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  }
  const db = postgres(process.env.ZEN_AGENT_DB!);
  await expect(
    db.unsafe("select * from zen_management.credentials")
  ).rejects.toMatchObject({ code: "42501" });
  await expect(db.unsafe("select * from public.posts")).rejects.toMatchObject({
    code: "42501",
  });
  await db.end();
});
it("validates content and rejects scope and link injection", async () => {
  for (const bad of [
    { published: true },
    { deleted: false },
    { blog_id: b1 },
    { user_id: b },
    { revision: 1 },
    { html_content: "<script>" },
    { categoryId: 2 },
    { authorIds: [2] },
    { tagIds: [randomUUID()] },
    { content: { type: "doc", content: [] } },
    {
      content: {
        type: "doc",
        content: [{ type: "image", attrs: { src: "http://127.0.0.1" } }],
      },
    },
    {
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "x",
                marks: [
                  { type: "link", attrs: { href: "javascript:alert(1)" } },
                ],
              },
            ],
          },
        ],
      },
    },
  ]) {
    expect((await call(root, "POST", { ...draft, ...bad })).status).toBe(422);
  }
  expect((await sql`select * from posts where blog_id=${a1}`).length).toBe(0);
});
it("persists exactly one result and prevents publishing via edit", async () => {
  const key = randomUUID();
  const results = await Promise.all(
    [1, 2].map(() => call(root, "POST", draft, limited, undefined, key))
  );
  expect(results.map((x) => x.status)).toEqual([201, 201]);
  const [{ data: p }, other] = await Promise.all(results.map((x) => x.json()));
  expect(other.data).toEqual(p);
  expect(
    (
      await call(
        root,
        "POST",
        { ...draft, title: "Different" },
        limited,
        undefined,
        key
      )
    ).status
  ).toBe(409);
  const path = root + "/" + p.id;
  expect((await call(path)).headers.get("etag")).toBe('"' + p.revision + '"');
  expect((await call("/blogs/" + a2 + "/posts/" + p.id)).status).toBe(404);
  expect(
    (await call(path + "/publish", "POST", undefined, limited, p.revision))
      .status
  ).toBe(403);
  expect((await call(path, "PATCH", { title: "bad" }, limited)).status).toBe(
    428
  );
  expect(
    (await call(path, "PATCH", { published: true }, limited, p.revision)).status
  ).toBe(422);
  const [row] = await sql`select * from posts where id=${p.id}`;
  expect(row.html_content).not.toContain("<script>");
  expect(row.html_content).toContain("&lt;script&gt;");
  expect(row.published).toBe(false);
  const changes = await Promise.all(
    ["first", "second"].map((title) =>
      call(path, "PATCH", { title, content: document }, limited, p.revision)
    )
  );
  expect(changes.map((r) => r.status).sort()).toEqual([200, 412]);
  const { data: q } = await (await call(path)).json();
  expect(
    (await call(path + "/publish", "POST", undefined, token, q.revision)).status
  ).toBe(200);
  expect(
    (await call(path, "PATCH", { tagIds: [] }, limited, q.revision + 1)).status
  ).toBe(403);
  expect(
    (await call(root, "POST", draft, limited, undefined, key)).status
  ).toBe(409);
});
it("isolates identical slugs and state in public detail for anonymous, owner, and other owner", async () => {
  await sql`insert into posts(blog_id,user_id,title,slug,published,deleted) values(${a2},${a},'Other','article',false,false),(${b1},${b},'B','article',true,true)`;
  expect(
    (await rest(b).from("posts_v10").select("slug").eq("blog_id", a1)).data
  ).toEqual([]);
  expect(
    (await rest(a).from("posts_v10").select("slug").eq("blog_id", a2)).data
  ).toHaveLength(1);
  for (session of [undefined, a, b]) {
    for (const [blog, status] of [
      [a1, 200],
      [a2, 404],
      [b1, 404],
    ] as const) {
      const url = origin + "/api/public/blogs/" + blog + "/posts";
      expect(
        (await publicRead(new Request(url + "/article") as any)).status
      ).toBe(status);
      expect(
        (await (await publicRead(new Request(url) as any)).json()).data.length
      ).toBe(status === 200 ? 1 : 0);
    }
  }
  session = a;
});
it("uses a real MCP client and rejects a revoked session", async () => {
  const key = await issue("mcp", all.slice(0, 3));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result =
      req.method === "POST"
        ? await mcp(
            new Request("http://127.0.0.1/api/mcp", {
              method: "POST",
              headers: req.headers as any,
              body: Buffer.concat(chunks),
            })
          )
        : new Response(null, { status: 405 });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "integration", version: "1" });
  try {
    const url = new URL(
      "http://127.0.0.1:" + (server.address() as any).port + "/api/mcp"
    );
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: "Bearer " + key } },
      })
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain("create_draft");
    expect(tools).not.toContain("publish_post");
    const result = await client.callTool({
      name: "create_draft",
      arguments: {
        blogId: a1,
        body: { ...draft, slug: "from-mcp" },
        idempotencyKey: randomUUID(),
      },
    });
    expect(result.isError).toBe(false);
    const data = (result.structuredContent as any).data;
    const denied = await client.callTool({
      name: "publish_post",
      arguments: {
        blogId: a1,
        postId: data.id,
        ifMatch: data.revision,
        idempotencyKey: randomUUID(),
      },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(key);
    const [{ id }] =
      await sql`select id from zen_management.credentials where digest=${digest(
        key
      )}`;
    expect((await credentials({ action: "revoke", id })).status).toBe(200);
    expect((await call(root, "GET", undefined, key)).status).toBe(401);
    await expect(client.listTools()).rejects.toThrow();
  } finally {
    await client.close();
    server.closeAllConnections();
    server.close();
  }
});

it("round trips TipTap through the editor and refuses stale saves in both directions", async () => {
  const created = await (
    await call(root, "POST", { ...draft, slug: "editor" })
  ).json();
  const path = root + "/" + created.data.id;
  const { data: snapshot, error } = await rest(a)
    .from("posts")
    .select(
      "*,post_tags(blog_id,tags(id,name,slug)),post_authors(blog_id,authors(id,name,image_url))"
    )
    .eq("blog_id", a1)
    .eq("slug", "editor")
    .eq("deleted", false)
    .eq("post_tags.blog_id", a1)
    .eq("post_authors.blog_id", a1)
    .eq("post_tags.tags.blog_id", a1)
    .eq("post_authors.authors.blog_id", a1)
    .single();
  expect(error).toBeNull();
  expect(snapshot.post_tags[0].tags.id).toBe(tag);
  const { JSDOM } = await import("jsdom");
  const { Editor } = await import("@tiptap/core");
  const { editorTextExtensions } = await import("@/lib/editor-text");
  const dom = new JSDOM("<!DOCTYPE html><body></body>");
  for (const name of [
    "document",
    "navigator",
    "window",
    "Node",
    "HTMLElement",
    "MutationObserver",
    "DOMParser",
  ])
    vi.stubGlobal(name, name === "window" ? dom.window : dom.window[name]);
  try {
    const editor = new Editor({
      extensions: editorTextExtensions(),
      content: snapshot.content,
    });
    expect(editor.getJSON()).toEqual(snapshot.content);
    expect(editor.getHTML()).toEqual(snapshot.html_content);
    editor.commands.insertContentAt(1, "Edited ");
    const payload = {
      b: a1,
      pid: snapshot.id,
      expected: snapshot.revision,
      body: {
        ...draft,
        title: "Browser",
        slug: "editor",
        content: editor.getJSON(),
        html_content: editor.getHTML(),
        published: false,
      },
    };
    editor.destroy();
    const { error: foreign } = await rest(b).rpc("zen_editor_save", payload);
    expect(foreign).toBeTruthy();
    const saved = await rest(a).rpc("zen_editor_save", payload);
    expect(saved.error).toBeNull();
    expect(
      (
        await call(
          path,
          "PATCH",
          { title: "stale" },
          limited,
          snapshot.revision
        )
      ).status
    ).toBe(412);
    const edit = await call(
      path,
      "PATCH",
      { title: "New" },
      limited,
      saved.data.revision
    );
    expect(edit.status).toBe(200);
    expect(
      (
        await rest(a).rpc("zen_editor_save", {
          ...payload,
          expected: saved.data.revision,
        })
      ).error?.code
    ).toBe("PZ412");
    expect((await (await call(path)).json()).data.title).toBe("New");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
});
it("serializes slug conflicts between credentials", async () => {
  const results = await Promise.all(
    [limited, token].map((t) =>
      call(root, "POST", { ...draft, slug: "raced" }, t)
    )
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
});
it("verifies revocation, ownership and publication after lock waits", async () => {
  const waitForLock = async () => {
    for (let i = 0; i < 100; i++) {
      if (
        (
          await sql`select 1 from pg_stat_activity where usename='zen_agent' and wait_event_type='Lock'`
        ).length
      )
        return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("No blocked operation");
  };
  const key = await issue("locking");
  const requestKey = randomUUID();
  const post = await (
    await call(
      root,
      "POST",
      { ...draft, slug: "cached" },
      key,
      undefined,
      requestKey
    )
  ).json();
  let pending: Promise<Response>;
  await sql.begin(async (tx) => {
    await tx`update zen_management.credentials set revoked_at=now() where digest=${digest(
      key
    )}`;
    pending = call(
      root,
      "POST",
      { ...draft, slug: "cached" },
      key,
      undefined,
      requestKey
    );
    await waitForLock();
  });
  expect((await pending!).status).toBe(401);
  await sql.begin(async (tx) => {
    await tx`update blogs set user_id=${b} where id=${a1}`;
    pending = call(root, "POST", { ...draft, slug: "no-owner" }, limited);
    await waitForLock();
  });
  expect((await pending!).status).toBe(404);
  await sql`update blogs set user_id=${a} where id=${a1}`;
  await sql.begin(async (tx) => {
    await tx`update posts set published=true where id=${post.data.id}`;
    pending = call(
      root + "/" + post.data.id,
      "PATCH",
      { title: "unauthorized" },
      limited,
      post.data.revision
    );
    await waitForLock();
  });
  expect((await pending!).status).toBe(403);
  expect(
    await sql`select id from posts where title='unauthorized' or slug='no-owner'`
  ).toHaveLength(0);
});
it("rotates, expires, audits without secrets, and rate limits", async () => {
  const old = await issue("rotate");
  const [{ id }] =
    await sql`select id from zen_management.credentials where digest=${digest(
      old
    )}`;
  const rotated = await credentials({
    ...options("rotated"),
    action: "rotate",
    id,
  });
  const key = (await rotated.json()).data.token;
  expect((await call("/blogs", "GET", undefined, old)).status).toBe(401);
  expect((await call("/blogs", "GET", undefined, key)).status).toBe(200);
  await sql`update zen_management.credentials set calls=120 where digest=${digest(
    key
  )}`;
  const limitedRes = await call("/blogs", "GET", undefined, key);
  expect(limitedRes.status).toBe(429);
  expect(limitedRes.headers.get("retry-after")).toBeTruthy();
  await sql`update zen_management.credentials set created_at=now()-interval '1 hour', expires_at=now()-interval '1 second' where digest=${digest(
    key
  )}`;
  expect((await call("/blogs", "GET", undefined, key)).status).toBe(401);
  const logs = JSON.stringify(await sql`select * from zen_management.audit`);
  expect(logs).toContain("publish_post");
  for (const s of [
    token,
    limited,
    old,
    key,
    digest(token),
    "Hello",
    "Authorization",
  ])
    expect(logs).not.toContain(s);
});
it("keeps legacy Free editing, media limits and the Pro insert policy", async () => {
  const blog = () => ({
    id: randomUUID(),
    user_id: b,
    title: "New",
    emoji: "📰",
  });
  expect((await rest(b).from("blogs").insert(blog())).error?.code).toBe(
    "42501"
  );
  expect(
    (
      await sql`select limit_bytes::int as n from public.media_storage_usage(${b})`
    )[0].n
  ).toBe(800000000);
  await expect(
    sql`select public.reserve_media_upload(${b},${b1},'big','image/png',5242881)`
  ).rejects.toMatchObject({ code: "PZ005" });
  await sql`insert into blog_images(blog_id,size_in_bytes,file_name) values(${b1},799999999,'old.png')`;
  await expect(
    sql`select public.reserve_media_upload(${b},${b1},'big','image/png',2)`
  ).rejects.toMatchObject({ code: "PZ800" });
  for (const status of ["active", "trialing", "past_due", "canceled"]) {
    await sql`delete from subscriptions where user_id=${b}`;
    await sql`insert into subscriptions values(${b},'pro',${status})`;
    expect((await rest(b).from("blogs").insert(blog())).status === 201).toBe(
      status !== "canceled"
    );
  }
});
it("keeps the public SDK contract and disables publishing independently", async () => {
  const original = global.fetch;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) =>
    String(input).startsWith(origin)
      ? publicRead(new Request(input, init) as any)
      : original(input, init)
  );
  try {
    const client = createZenblogClient({
      blogId: a1,
      _url: origin + "/api/public",
    });
    expect(
      (await client.posts.list()).data.some((p) => p.slug === "article")
    ).toBe(true);
    expect(
      (await client.posts.get({ slug: "article" })).data.html_content
    ).toContain("&lt;script&gt;");
    expect((await client.categories.list()).data[0].slug).toBe("news");
    expect((await client.tags.list()).data[0].slug).toBe("news");
    expect((await client.authors.list()).data[0].slug).toBe("j");
    expect((await client.authors.get({ slug: "j" })).data.slug).toBe("j");
  } finally {
    vi.unstubAllGlobals();
  }
  vi.stubEnv("ZEN_PUBLISH_ENABLED", "0");
  try {
    expect(
      (await call(root + "/abc/publish", "POST", undefined, token, 1)).status
    ).toBe(404);
  } finally {
    vi.unstubAllEnvs();
  }
});
it.runIf(process.env.ZEN_TEST_NEXT === "1")(
  "serves the same API and MCP tools through Next.js on loopback",
  async () => {
    const url = "http://127.0.0.1:56493/api";
    const headers = {
      Authorization: "Bearer " + limited,
      "Content-Type": "application/json",
    };
    const res = await fetch(url + "/management/v1/blogs", { headers });
    expect(res.status).toBe(200);
    expect((await res.json()).data.length).toBe(2);
    const created = await fetch(url + "/management/v1" + root, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ ...draft, slug: "next-entry" }),
    });
    expect(created.status).toBe(201);
    const { data: p } = await created.json();
    const client = new Client({ name: "next-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url + "/mcp"), {
          requestInit: { headers },
        })
      );
      const result = await client.callTool({
        name: "get_post",
        arguments: { blogId: a1, postId: p.id },
      });
      expect((result.structuredContent as any).data.slug).toEqual("next-entry");
    } finally {
      await client.close();
    }
  },
  90000
);
it("enforces remaining scopes, malformed requests, and unpublish semantics", async () => {
  const publicOnly = await issue("reader", ["blog:read"]);
  const created = await (
    await call(root, "POST", { ...draft, slug: "withdraw" })
  ).json();
  const path = root + "/" + created.data.id;
  expect((await call(path, "GET", undefined, publicOnly)).status).toBe(404);
  expect(
    (await call(path, "PATCH", { title: "deny" }, publicOnly, 1)).status
  ).toBe(403);
  expect(
    (
      await call(
        path,
        "PATCH",
        { title: "ready" },
        limited,
        created.data.revision
      )
    ).status
  ).toBe(200);
  const { data: q } = await (await call(path)).json();
  const published = await call(
    path + "/publish",
    "POST",
    undefined,
    token,
    q.revision
  );
  expect(published.status).toBe(200);
  const rev = (await published.json()).data.revision;
  expect((await call(path, "GET", undefined, publicOnly)).status).toBe(200);
  expect(
    (await call(path + "/unpublish", "POST", undefined, limited, rev)).status
  ).toBe(403);
  expect(
    (await call(path + "/unpublish", "POST", undefined, token, rev)).status
  ).toBe(200);
  expect((await call(path, "GET", undefined, publicOnly)).status).toBe(404);
  expect((await call(root, "POST", { title: "X".repeat(300000) })).status).toBe(
    413
  );
  expect(
    (
      await manage(
        new Request(api + root, {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: "{",
        })
      )
    ).status
  ).toBe(422);
  expect(
    (
      await mcp(
        new Request(origin + "/api/mcp", {
          method: "POST",
          headers: {
            origin: "https://foreign.invalid",
            authorization: "Bearer " + token,
          },
        })
      )
    ).status
  ).toBe(403);
  for (const key of ["", token]) {
    for (const [endpoint, body] of [
      [
        "/posts",
        {
          blog_id: a1,
          user_id: a,
          title: "Denied",
          slug: "illegal",
          published: true,
        },
      ],
      [
        "/rpc/zen_editor_save",
        { b: a1, pid: q.id, expected: q.revision, body: {} },
      ],
    ]) {
      const r = await fetch(restURL + endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: "Bearer " + key } : {}),
        },
        body: JSON.stringify(body),
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
  }
});
it.runIf(process.env.ZEN_TEST_NEXT === "1")(
  "issues and revokes through Next with a synthetic Supabase cookie",
  async () => {
    const access_token = jwt(a);
    const sessionCookie =
      "sb-127-auth-token=base64-" +
      Buffer.from(
        JSON.stringify({
          access_token,
          refresh_token: "fake",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          user: { id: a },
        })
      ).toString("base64url");
    const gateway = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer " + access_token) {
        res.writeHead(401);
        res.end("{}");
        return;
      }
      if (req.url === "/auth/v1/user") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: a, role: "authenticated" }));
        return;
      }
      if (req.url !== "/rest/v1/rpc/zen_credentials") {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const remote = await fetch(restURL + "/rpc/zen_credentials", {
        method: "POST",
        headers: {
          authorization: req.headers.authorization,
          "Content-Type": "application/json",
        },
        body: Buffer.concat(chunks),
      });
      res.writeHead(remote.status, { "Content-Type": "application/json" });
      res.end(await remote.text());
    });
    await new Promise<void>((resolve) =>
      gateway.listen(56494, "127.0.0.1", resolve)
    );
    try {
      const origin = "http://127.0.0.1:56493";
      const issueReq = (payload: unknown, source = origin) =>
        fetch(origin + "/api/agent-credentials", {
          method: "POST",
          headers: {
            origin: source,
            "Content-Type": "application/json",
            cookie: sessionCookie,
          },
          body: JSON.stringify(payload),
        });
      expect(
        (await issueReq(options("CSRF"), "https://other.invalid")).status
      ).toBe(403);
      const issued = await issueReq(options("real-entry"));
      expect(issued.status).toBe(200);
      expect(issued.headers.get("cache-control")).toContain("no-store");
      const pat = (await issued.json()).data.token;
      const rows = await (await issueReq({ action: "list" })).json();
      const id = rows.data.find((k) => k.name === "real-entry").id;
      expect(JSON.stringify(rows)).not.toContain(pat);
      const list = () =>
        fetch(origin + "/api/management/v1/blogs", {
          headers: { authorization: "Bearer " + pat },
        });
      expect((await list()).status).toBe(200);
      expect((await issueReq({ action: "revoke", id })).status).toBe(200);
      expect((await list()).status).toBe(401);
    } finally {
      gateway.closeAllConnections();
      gateway.close();
    }
  },
  90000
);
it("keeps owner values on partial saves, supports explicit clearing and cascades", async () => {
  const { data: post } = await (
    await call(root, "POST", { ...draft, slug: "partial-owner" })
  ).json();
  await sql`update posts set cover_image='https://example.invalid/a.png', published_at='2024-04-11T12:03:00Z',meta='{"custom":true}',metadata=array['{"legacy":true}'::jsonb] where id=${post.id}`;
  const snapshot = async () =>
    (
      await sql`select p.*,(select count(*)::int from post_tags where post_id=p.id) as tags,(select count(*)::int from post_authors where post_id=p.id) as authors from posts p where p.id=${post.id}`
    )[0];
  const initial = await snapshot();
  const save = (expected, body) =>
    rest(a).rpc("zen_editor_save", { b: a1, pid: post.id, expected, body });
  expect((await save(initial.revision, { title: "Partial" })).error).toBeNull();
  const current = await snapshot();
  for (const k of [
    "cover_image",
    "published_at",
    "meta",
    "metadata",
    "tags",
    "authors",
    "category_id",
    "content",
    "html_content",
    "excerpt",
    "published",
  ])
    expect(current[k]).toEqual(initial[k]);
  expect(
    (await save(current.revision, { title: "Bad", authorIds: null })).error
  ).toBeTruthy();
  expect((await snapshot()).title).toBe("Partial");
  const { error } = await save(current.revision, {
    cover_image: null,
    published_at: null,
    categoryId: null,
    tagIds: [],
  });
  expect(error).toBeNull();
  expect(await snapshot()).toMatchObject({
    cover_image: null,
    published_at: null,
    category_id: null,
    tags: 0,
    authors: 1,
  });
  const [newTag] =
    await sql`insert into tags(blog_id,name,slug) values(${a1},'Transient','transient') returning id`;
  const [author] =
    await sql`insert into authors(blog_id,name,slug) values(${a1},'Transient','transient') returning id`;
  expect(
    (
      await save((await snapshot()).revision, {
        tagIds: [newTag.id],
        authorIds: [Number(author.id)],
      })
    ).error
  ).toBeNull();
  const linked = await snapshot();
  expect(
    (await rest(a).from("tags").delete().eq("id", newTag.id)).error
  ).toBeNull();
  expect(
    (await rest(a).from("authors").delete().eq("id", author.id)).error
  ).toBeNull();
  const after = await snapshot();
  expect(after.tags + after.authors).toBe(0);
  expect(Number(after.revision)).toBeGreaterThan(Number(linked.revision));
  expect((await save(linked.revision, { title: "stale" })).error?.code).toBe(
    "PZ412"
  );
});
it("rejects empty chunks followed by content and disables mutations independently", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array());
      c.enqueue(new TextEncoder().encode("{}"));
      c.close();
    },
  });
  const r = await manage(
    new Request(api + root + "/id/publish", {
      method: "POST",
      duplex: "half",
      headers: {
        authorization: "Bearer " + token,
        "If-Match": '"1"',
        "Idempotency-Key": randomUUID(),
      },
      body: stream,
    } as RequestInit)
  );
  expect(r.status).toBe(422);
  vi.stubEnv("ZEN_EDITOR_V1", "0");
  try {
    expect((await call(root, "POST", draft)).status).toBe(404);
    expect((await call(root)).status).toBe(200);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.runIf(["discovery", "1"].includes(process.env.ZEN_TEST_CODEX ?? ""))(
  "Codex app-server discovery and configured MCP checks",
  async () => {
    const { verifyCodex } = await import("./management-codex.mjs");
    await verifyCodex(limited, a1);
  },
  90000
);
it("separates public catalog writes, rejects stale ETags and cross-blog edits", async () => {
  const extra = [
    "taxonomy:write",
    "authors:write",
    "media:attach",
    "blog:admin",
  ];
  const manager = await issue("catalog", [...all, ...extra]);
  const noPublish = await issue("catalog-restricted", ["blog:read", ...extra]);
  const base = "/blogs/" + a1;
  for (const group of ["categories", "tags", "authors"]) {
    const path = base + "/" + group;
    const body = { name: "Fixture", slug: "fixture" };
    for (const pat of [token, noPublish])
      expect((await call(path, "POST", body, pat)).status).toBe(403);
    expect(
      (await call(path, "POST", { ...body, blog_id: a2 }, manager)).status
    ).toBe(422);
    const key = randomUUID();
    const res = await call(path, "POST", body, manager, undefined, key);
    expect(res.status).toBe(201);
    const { data: record } = await res.json();
    expect(
      (await (await call(path, "POST", body, manager, undefined, key)).json())
        .data
    ).toEqual(record);
    const listed = await (await call(path, "GET", undefined, manager)).json();
    expect(listed.data.find((x) => x.id === record.id).etag).toBe(record.etag);
    const edit = path + "/" + record.id;
    expect(
      (await call(edit, "PATCH", { name: "Unsafe" }, noPublish, record.etag))
        .status
    ).toBe(403);
    expect(
      (await call(edit, "PATCH", { name: "Edited" }, manager, record.etag))
        .status
    ).toBe(200);
    expect(
      (await call(edit, "PATCH", { name: "Stale" }, manager, record.etag))
        .status
    ).toBe(412);
    const foreign = group === "tags" ? randomUUID() : "2";
    expect(
      (
        await call(
          path + "/" + foreign,
          "PATCH",
          { name: "Bad" },
          manager,
          record.etag
        )
      ).status
    ).toBe(404);
  }
  const info = await call(base, "GET", undefined, manager);
  const { data: blog } = await info.json();
  expect(info.headers.get("etag")).toBe('"' + blog.etag + '"');
  expect(
    (await call(base, "PATCH", { title: "x" }, token, blog.etag)).status
  ).toBe(403);
  expect(
    (await call(base, "PATCH", { user_id: b }, manager, blog.etag)).status
  ).toBe(422);
  const results = await Promise.all(
    ["New name", "Other"].map((title) =>
      call(base, "PATCH", { title }, manager, blog.etag)
    )
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
  expect(
    (await call("/blogs/" + b1, "PATCH", { title: "Bad" }, manager, blog.etag))
      .status
  ).toBe(404);
  expect(
    (await call("/blogs/" + a2, "PATCH", { title: "Bad" }, manager, blog.etag))
      .status
  ).toBe(403);
  expect((await call(base, "DELETE", undefined, manager)).status).toBe(404);
});
it("only attaches existing, owned, confirmed media with an explicit grant to a draft", async () => {
  const manager = await issue("media", [...all, "media:attach"]);
  const images =
    await sql`insert into blog_images(blog_id,file_name,content_type,size_in_bytes,upload_status,file_url) values
  (${a1},'safe.png','image/png',42,'uploaded','https://images.example.invalid/safe.png'),
  (${a1},'pending.png','image/png',42,'pending','https://images.example.invalid/pending.png'),
  (${b1},'other.png','image/png',42,'uploaded','https://images.example.invalid/other.png'),
  (${a1},'bad.png','image/png',42,'uploaded','http://127.0.0.1/bad.png') returning id::int`;
  const { data: p } = await (
    await call(root, "POST", { ...draft, slug: "cover-test" }, manager)
  ).json();
  const path = root + "/" + p.id + "/cover";
  const cover = (id, auth = manager, rev = p.revision) =>
    call(path, "PATCH", { mediaId: id }, auth, rev);
  expect((await cover(images[0].id, token)).status).toBe(403);
  for (const image of images.slice(1))
    expect((await cover(image.id)).status).toBe(422);
  const saved = await cover(images[0].id);
  expect(saved.status).toBe(200);
  const { data: q } = await saved.json();
  expect(
    (await sql`select cover_image from posts where id=${p.id}`)[0].cover_image
  ).toBe("https://images.example.invalid/safe.png");
  expect(
    (
      await call(
        root + "/" + p.id + "/publish",
        "POST",
        undefined,
        manager,
        q.revision
      )
    ).status
  ).toBe(200);
  expect((await cover(null, manager, q.revision + 1)).status).toBe(403);
});
it("retains active receipts, disallows pruning by the app role and limits operator cleanup", async () => {
  const app = postgres(process.env.ZEN_AGENT_DB!);
  await expect(
    app.unsafe("select zen_management.prune(interval '30 days')")
  ).rejects.toMatchObject({ code: "42501" });
  await app.end();
  const key = await issue("receipt-retention");
  await call(root, "POST", { ...draft, slug: "prune" }, key);
  const [{ id }] =
    await sql`select id from zen_management.credentials where digest=${digest(
      key
    )}`;
  const receipts = () =>
    sql`select * from zen_management.receipts where credential_id=${id}`;
  await sql`select zen_management.prune(interval '30 days')`;
  expect(await receipts()).toHaveLength(1);
  await sql`update zen_management.credentials set revoked_at=now()-interval '2 days' where id=${id}`;
  await sql`update zen_management.audit set at_time=now()-interval '32 days' where credential_id=${id}`;
  await sql`select zen_management.prune(interval '30 days')`;
  expect(await receipts()).toHaveLength(0);
  expect(
    await sql`select * from zen_management.audit where credential_id=${id}`
  ).toHaveLength(0);
});
it("blocks public changes through historical cross-blog links", async () => {
  const legacy = "20000000-0000-4000-8000-000000000001";
  session = "10000000-0000-4000-8000-000000000001";
  try {
    await sql`insert into zen_management.pilot(owner_id,until_at) values(${session},now()+interval '1 day')`;
    const manager = (
      await (
        await credentials({
          ...options("history"),
          grants: [
            {
              blogId: legacy,
              scopes: [...all, "authors:write", "taxonomy:write"],
            },
          ],
        })
      ).json()
    ).data.token;
    for (const [table, rid] of [
      ["authors", "900"],
      ["categories", "900"],
      ["tags", "30000000-0000-4000-8000-000000000001"],
    ]) {
      const path = "/blogs/" + legacy + "/" + table;
      const rows = await (await call(path, "GET", undefined, manager)).json();
      const ref = rows.data.find((x) => x.id === rid);
      expect(
        (
          await call(
            path + "/" + rid,
            "PATCH",
            { name: "Forbidden" },
            manager,
            ref.etag
          )
        ).status
      ).toBe(409);
    }
  } finally {
    session = a;
  }
});
it("preflights malformed and unrecognized tokens and bounds chunked requests", async () => {
  const req = (authorization, body, extra = {}) =>
    new Request(api + root, {
      method: "POST",
      duplex: "half",
      headers: {
        authorization,
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        ...extra,
      },
      body,
    } as RequestInit);
  for (const auth of [
    "Basic X",
    "Bearer " + token + ",Bearer " + token,
    "Bearer zb1_" + "a".repeat(43),
  ]) {
    const r = req(auth, "{", { "content-length": "1" });
    expect((await manage(r)).status).toBe(401);
    expect(r.bodyUsed).toBe(false);
  }
  expect((await manage(req("invalid", new Uint8Array(262145)))).status).toBe(
    413
  );
  expect(
    (
      await control(
        new Request(origin + "/api/agent-credentials", {
          method: "POST",
          body: new Uint8Array(32769),
        })
      )
    ).status
  ).toBe(413);
  const valid = "Bearer " + token;
  expect(
    (await manage(req(valid, "{}", { "Content-Length": "262145" }))).status
  ).toBe(413);
  expect((await manage(req(valid, new Uint8Array([0xff])))).status).toBe(422);
  let cancelled = false;
  const stream = new ReadableStream({
    pull(c) {
      c.enqueue(new Uint8Array());
    },
    cancel() {
      cancelled = true;
    },
  });
  expect((await manage(req(valid, stream))).status).toBe(413);
  expect(cancelled).toBe(true);
});
it.runIf(process.env.ZEN_TEST_NEXT === "1")(
  "exposes only granted catalog tools through the Next MCP route",
  async () => {
    const pat = await issue("mcp-catalog", [
      "blog:read",
      "posts:publish",
      "taxonomy:write",
    ]);
    const client = new Client({ name: "catalog-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL("http://127.0.0.1:56493/api/mcp"),
          { requestInit: { headers: { Authorization: "Bearer " + pat } } }
        )
      );
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain("create_tag");
      for (const op of [
        "create_author",
        "update_blog",
        "set_draft_cover",
        "publish_post",
      ])
        expect(tools).not.toContain(op);
      const result = await client.callTool({
        name: "create_tag",
        arguments: {
          blogId: a1,
          idempotencyKey: randomUUID(),
          body: { name: "Test tag", slug: "mcp-tag" },
        },
      });
      expect(result.isError).toBe(false);
      const { data: ref } = result.structuredContent as any;
      const rename = (blogId: string) =>
        client.callTool({
          name: "update_tag",
          arguments: {
            blogId,
            resourceId: ref.id,
            ifMatch: ref.etag,
            idempotencyKey: randomUUID(),
            body: { name: "Renamed tag" },
          },
        });
      expect((await rename(a2)).isError).toBe(true);
      expect((await rename(a1)).isError).toBe(false);
    } finally {
      await client.close();
    }
  },
  30000
);
it("keeps dashboard cookies out of real Supabase public requests for both owners", async () => {
  const fetchRest = globalThis.fetch;
  const key = "public-fixture";
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:56494");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", key);
  const observed: string[] = [];
  vi.stubGlobal("fetch", async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (
      u.origin !== "http://127.0.0.1:56494" ||
      !u.pathname.startsWith("/rest/v1/")
    )
      throw Error();
    const auth = req.headers.get("authorization");
    observed.push(auth === "Bearer " + key ? "anonymous" : "unexpected");
    if (auth !== "Bearer " + key) throw Error();
    const headers = new Headers(req.headers);
    headers.delete("authorization");
    return fetchRest(restURL + u.pathname.slice(8) + u.search, { headers });
  });
  usePublicFactory = true;
  try {
    for (session of [undefined, a, b]) {
      for (const [blog, status] of [
        [a1, 200],
        [a2, 404],
        [b1, 404],
      ] as const) {
        const req = new Request(
          origin + "/api/public/blogs/" + blog + "/posts/article"
        );
        expect((await publicRead(req as any)).status).toBe(status);
      }
    }
    expect(observed.length).toBeGreaterThanOrEqual(9);
    expect(new Set(observed)).toEqual(new Set(["anonymous"]));
  } finally {
    session = a;
    usePublicFactory = false;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
it("enforces owner allowlist, direct control quotas, and current blog ownership", async () => {
  const rpc = (uid: string, action = "list", payload = {}) =>
    fetch(restURL + "/rpc/zen_credentials", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          jwt(uid, { user_metadata: { role: "admin", pilot: true } }),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action, payload }),
    });
  expect((await rpc(b)).status).toBe(403);
  const denied = await rpc(b, "create", {
    ...options("uninvited"),
    digest: digest(randomUUID()),
    grants: [{ blogId: b1, scopes: ["blog:read"] }],
  });
  expect(denied.status).toBe(403);
  const owner = randomUUID();
  await sql`insert into auth.users values(${owner})`;
  await sql`insert into zen_management.pilot(owner_id,until_at) values(${owner},now()+interval '1 hour')`;
  const [{ id }] =
    await sql`insert into blogs(user_id,title,emoji,active) values(${owner},'Inactive','X',false) returning id`;
  const payload = {
    ...options("bounded"),
    grants: [{ blogId: id, scopes: ["blog:read"] }],
  };
  const create = () =>
    rpc(owner, "create", { ...payload, digest: digest(randomUUID()) });
  const issued = await Promise.all(Array.from({ length: 34 }, create));
  expect(issued.filter((r) => r.status === 200)).toHaveLength(32);
  expect(issued.filter((r) => r.status === 429)).toHaveLength(2);
  const rows = await (await rpc(owner)).json();
  expect(rows).toHaveLength(32);
  await sql`update zen_management.pilot set control_calls=60 where owner_id=${owner}`;
  expect((await rpc(owner)).status).toBe(429);
  expect((await rpc(owner, "revoke", { id: rows[0].id })).status).toBe(200);
  await sql`update zen_management.pilot set until_at=now()-interval '1 second' where owner_id=${a}`;
  try {
    expect((await call(root)).status).toBe(401);
  } finally {
    await sql`update zen_management.pilot set until_at=now()+interval '1 day' where owner_id=${a}`;
  }
  const [other] =
    await sql`insert into posts(user_id,blog_id,title,slug) values(${b},${a1},'Foreign byline','foreign-byline') returning id`;
  for (const uid of [a, b])
    expect(
      (await rest(uid).from("posts").select("id").eq("id", other.id)).data
    ).toHaveLength(uid === a ? 1 : 0);
});
it("rejects cross-blog writes through the owner's PostgREST joins", async () => {
  const { data: x } = await (
    await call(root, "POST", { ...draft, slug: "edge-case" })
  ).json();
  const db = rest(a);
  const link = { post_id: x.id, blog_id: a1 };
  const [other] =
    await sql`insert into tags(blog_id,name,slug) values(${a2},'Other','other') returning id`;
  const checks = await Promise.all([
    db.from("post_tags").update({ blog_id: a2 }).eq("post_id", x.id),
    db.from("post_tags").update({ tag_id: other.id }).eq("post_id", x.id),
    db.from("post_authors").insert({ ...link, author_id: 2 }),
    db.from("posts").update({ category_id: 2 }).eq("id", x.id),
    db.from("tags").update({ blog_id: a2 }).eq("id", tag),
  ]);
  for (const c of checks) expect(c.error?.code).toBe("23514");
  expect((await (await call(root + "/" + x.id)).json()).data.revision).toBe(
    x.revision
  );
});
it("requires live-write permission, trashes once, and restores only as a draft", async () => {
  const key = await issue("lifecycle", [
    ...all,
    "posts:write",
    "posts:trash",
    "posts:restore",
  ]);
  const noPub = await issue("no-publish", [
    ...all.slice(0, 3),
    "posts:write",
    "posts:trash",
    "posts:restore",
  ]);
  const { data: x } = await (
    await call(root, "POST", { ...draft, slug: "life-cycle" })
  ).json();
  const path = root + "/" + x.id;
  const { data: y } = await (
    await call(path + "/publish", "POST", undefined, token, x.revision)
  ).json();
  const change = (auth) =>
    call(
      path + "/published",
      "PATCH",
      { title: "Live change" },
      auth,
      y.revision
    );
  for (const auth of [token, noPub])
    expect((await change(auth)).status).toBe(403);
  const races = await Promise.all([change(key), change(key)]);
  expect(races.map((r) => r.status).sort()).toEqual([200, 412]);
  const { data: z } = await (await call(path)).json();
  for (const field of [
    "createdAt",
    "updatedAt",
    "publishedAt",
    "meta",
    "metadata",
    "coverImage",
    "content",
    "tagIds",
    "authorIds",
  ])
    expect(z).toHaveProperty(field);
  expect(z.title).toBe("Live change");
  const request = randomUUID();
  const trash = (auth) =>
    call(path + "/trash", "POST", undefined, auth, z.revision, request);
  for (const auth of [token, noPub])
    expect((await trash(auth)).status).toBe(403);
  vi.stubEnv("ZEN_PUBLISH_ENABLED", "0");
  try {
    expect((await trash(key)).status).toBe(403);
  } finally {
    vi.unstubAllEnvs();
  }
  const r = await trash(key);
  expect(r.status).toBe(200);
  const { data: t } = await r.json();
  expect(t.deleted).toBe(true);
  expect((await (await trash(key)).json()).data).toEqual(t);
  expect((await call(path)).status).toBe(404);
  expect((await call("/blogs/" + a1 + "/trash")).status).toBe(403);
  expect(
    (
      await (
        await call("/blogs/" + a1 + "/trash", "GET", undefined, key)
      ).json()
    ).data[0].id
  ).toBe(x.id);
  const restore = (auth, rev) =>
    call(path + "/restore", "POST", undefined, auth, rev);
  expect((await restore(token, t.revision)).status).toBe(403);
  expect((await restore(key, z.revision)).status).toBe(412);
  const { data: back } = await (await restore(key, t.revision)).json();
  expect(back.published).toBe(false);
  expect((await trash(key)).status).toBe(409);
  const { data: reopened } = await (await call(path)).json();
  expect(reopened.publishedAt).toBe(z.publishedAt);
  expect(reopened.tagIds).toEqual(z.tagIds);
  expect(
    (await call(path + "/trash", "POST", undefined, noPub, back.revision))
      .status
  ).toBe(200);
});

it("separates account creation from blog admin, tracks Pro statuses and never auto-grants new blogs", async () => {
  const body = { title: "Pro blog", emoji: "📝" };
  const response = await credentials({
    ...options("account"),
    createBlogs: true,
    grants: [],
  });
  expect(response.status).toBe(200);
  const key = (await response.json()).data.token;
  const create = (pat = key, id = randomUUID()) =>
    call("/blogs", "POST", body, pat, undefined, id);
  expect((await create()).status).toBe(403);
  const admin = await issue("administrator", [...all, "blog:admin"]);
  try {
    for (const [plan, status] of [
      ["pro", "active"],
      ["pro", "trialing"],
      ["pro", "past_due"],
      ["pro", "canceled"],
      ["free", "active"],
    ]) {
      await sql`delete from subscriptions where user_id=${a}`;
      await sql`insert into subscriptions values(${a},${plan},${status})`;
      const allowed = plan === "pro" && status !== "canceled";
      const id = randomUUID();
      const responses = await Promise.all([create(key, id), create(key, id)]);
      expect(responses.map((r) => r.status)).toEqual(
        allowed ? [201, 201] : [403, 403]
      );
      if (allowed) {
        const first = (await responses[0].json()).data;
        expect((await responses[1].json()).data).toEqual(first);
        expect(
          (await call("/blogs/" + first.id, "GET", undefined, key)).status
        ).toBe(404);
        expect((await create(admin)).status).toBe(403);
        expect(
          (
            await call(
              "/blogs",
              "POST",
              { ...body, title: "Other" },
              key,
              undefined,
              id
            )
          ).status
        ).toBe(409);
      }
    }
    expect(
      (await call("/blogs", "POST", { ...body, user_id: b }, key)).status
    ).toBe(422);
    expect(
      (await sql`select id from blogs where title='Pro blog' and user_id=${a}`)
        .length
    ).toBe(3);
  } finally {
    await sql`delete from subscriptions where user_id=${a}`;
  }
});

it("uses metered media reservations, real S3 PUT and HEAD against an isolated emulator", async () => {
  const objects = new Map<string, { mime: string; body: Buffer }>();
  let puts = 0;
  let fail = false;
  const emulator = createServer(async (req, res) => {
    if (req.method === "PUT") {
      puts++;
      if (fail) {
        res.writeHead(400);
        return res.end();
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      objects.set(req.url!.split("?")[0], {
        body: Buffer.concat(chunks),
        mime: req.headers["content-type"]!,
      });
      res.writeHead(200);
      return res.end();
    }
    const row = objects.get(req.url!.split("?")[0]);
    if (!row) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": row.mime,
      "Content-Length": row.body.length,
    });
    res.end();
  });
  await new Promise<void>((r) => emulator.listen(56497, "127.0.0.1", r));
  for (const [key, value] of Object.entries({
    ZEN_TEST_R2: "1",
    ZEN_MEDIA_ENABLED: "1",
    R2_IMAGES_BUCKET_NAME: "test-only",
    R2_ACCOUNT_ID: "test",
    R2_ACCESS_KEY_ID: "fake-id",
    R2_SECRET_ACCESS_KEY: "fake-secret",
  }))
    vi.stubEnv(key, value);
  try {
    const key = await issue("uploader", ["blog:read", "media:upload"]);
    const path = "/blogs/" + a1 + "/media";
    const sharp = (await import("sharp")).default;
    const base64 = (
      await sharp({
        create: { width: 8, height: 8, channels: 3, background: "#e2bea2" },
      })
        .png()
        .toBuffer()
    ).toString("base64");
    const body = { mime: "image/png", base64 };
    expect((await call(path, "POST", body, token)).status).toBe(403);
    expect(
      (await call("/blogs/" + b1 + "/media", "POST", body, key)).status
    ).toBe(404);
    for (const bad of [
      { ...body, mime: "image/webp" },
      { ...body, url: "http://127.0.0.1" },
      { ...body, base64: Buffer.from("<svg/>").toString("base64") },
    ]) {
      expect((await call(path, "POST", bad, key)).status).toBe(422);
    }
    const id = randomUUID();
    const send = (req = id) => call(path, "POST", body, key, undefined, req);
    const results = await Promise.all([send(), send()]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const first = await results[0].json();
    expect(await results[1].json()).toEqual(first);
    expect(puts).toBe(1);
    expect(JSON.stringify(first)).not.toContain("test-only");
    const [image] =
      await sql`select * from blog_images where id=${first.data.id} and blog_id=${a1}`;
    expect(image.upload_status).toBe("uploaded");
    expect(image.file_url).toBe(
      "https://images.example.invalid/" + image.file_name
    );
    expect(Number(image.size_in_bytes)).toBe(
      [...objects.values()][0].body.length
    );
    fail = true;
    const retry = randomUUID();
    expect((await send(retry)).status).toBe(503);
    fail = false;
    expect((await send(retry)).status).toBe(201);
    const [full] =
      await sql`insert into blog_images(blog_id,file_name,size_in_bytes) values(${a2},'full.png',800000000) returning id`;
    try {
      expect((await send(randomUUID())).status).toBe(413);
      expect(puts).toBe(3);
    } finally {
      await sql`delete from blog_images where id=${full.id}`;
    }
  } finally {
    emulator.closeAllConnections();
    emulator.close();
    vi.unstubAllEnvs();
  }
}, 20000);
it("rechecks expiry after waiting on the owner row, and enforces account limits across tokens", async () => {
  const key = await issue("wait-for-expiry");
  await sql`update zen_management.pilot set agent_calls=600,agent_window=now() where owner_id=${a}`;
  try {
    for (const pat of [key, token])
      expect((await call(root, "GET", undefined, pat)).status).toBe(429);
  } finally {
    await sql`update zen_management.pilot set agent_calls=0 where owner_id=${a}`;
  }
  let pending: Promise<Response>;
  await sql.begin(async (tx) => {
    await tx`select id from blogs where id=${a1} for update`;
    await sql`update zen_management.credentials set expires_at=clock_timestamp()+interval '600 milliseconds' where digest=${digest(
      key
    )}`;
    pending = call(
      root,
      "POST",
      { ...draft, slug: "expired-behind-lock" },
      key
    );
    let waiting = false;
    for (let i = 0; i < 30 && !waiting; i++) {
      waiting =
        (
          await tx`select 1 from pg_stat_activity where usename='zen_agent' and wait_event_type='Lock'`
        ).length > 0;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(waiting).toBe(true);
    await tx`select pg_sleep(0.65)`;
  });
  expect((await pending!).status).toBe(401);
  expect(
    await sql`select id from posts where slug='expired-behind-lock'`
  ).toHaveLength(0);
});
it("includes author and tag details in the ETag and refuses injected profile fields", async () => {
  const pat = await issue("profiles", [
    ...all,
    "taxonomy:write",
    "authors:write",
  ]);
  for (const [group, fields] of [
    ["authors", { bio: "A short bio", twitter: "@fixture" }],
    ["tags", { description: "A tag description" }],
  ] as const) {
    const path = "/blogs/" + a1 + "/" + group;
    const response = await call(
      path,
      "POST",
      { name: "Profile", slug: "profile", ...fields },
      pat
    );
    expect(response.status).toBe(201);
    const { data: x } = await response.json();
    const rows = (await (await call(path, "GET", undefined, pat)).json()).data;
    expect(rows.find((r) => r.id === x.id)).toMatchObject({
      ...fields,
      etag: x.etag,
    });
    const patch = (body) => call(path + "/" + x.id, "PATCH", body, pat, x.etag);
    expect((await patch({ image_url: "file:///tmp/test" })).status).toBe(422);
    expect(
      (await patch(group === "authors" ? { bio: null } : { description: null }))
        .status
    ).toBe(200);
    expect((await patch({ name: "Stale" })).status).toBe(412);
  }
});
it("isolates the encrypted issuer role from dashboard, agent, editor and PostgREST", async () => {
  expect(process.env.ZEN_OAUTH_DB).toBe(
    "postgres://zen_issuer@127.0.0.1:56491/postgres"
  );
  const db = postgres(process.env.ZEN_OAUTH_DB!);
  try {
    for (const statement of [
      "select * from zen_oidc.state",
      "select * from public.posts",
      "select * from public.blogs",
      "select * from zen_management.credentials",
      "select public.zen_credentials('list')",
      "select public.zen_editor_save(null,null,null,'{}')",
      "select zen_oidc.prune()",
    ]) {
      await expect(db.unsafe(statement)).rejects.toMatchObject({
        code: "42501",
      });
    }
    const roles =
      await sql`select rolname from pg_roles where rolname in ('authenticated','anon','service_role','zen_agent') and has_schema_privilege(rolname,'zen_oidc','usage')`;
    expect(roles).toHaveLength(0);
    for (const key of ["", jwt(a), token]) {
      const res = await fetch(restURL + "/state", {
        headers: {
          "Accept-Profile": "zen_oidc",
          ...(key ? { Authorization: "Bearer " + key } : {}),
        },
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  } finally {
    await db.end();
  }
});
it("atomically consumes issuer records, bounds state and prunes expired ciphertext", async () => {
  const db = postgres(process.env.ZEN_OAUTH_DB!);
  const k = "a".repeat(64),
    v = Buffer.alloc(32);
  try {
    await expect(
      db`select zen_oidc.save(${k},${v},null,null,86401)`
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      db`select zen_oidc.save(${k},${Buffer.alloc(65537)},null,null,60)`
    ).rejects.toMatchObject({ code: "23514" });
    await db`select zen_oidc.save(${k},${v},null,null,60)`;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => db`select zen_oidc.consume(${k}) as ok`)
    );
    expect(results.filter((r) => r[0].ok)).toHaveLength(1);
    await expect(
      db`select zen_oidc.save(${k},${v},null,null,60)`
    ).rejects.toMatchObject({ code: "22023" });
    await sql`update zen_oidc.state set expires=now() where k=${k}`;
    expect(await db`select * from zen_oidc.lookup(${k},false)`).toHaveLength(0);
    expect((await sql`select zen_oidc.prune() as n`)[0].n).toBe(1);
    const quota =
      await db`select zen_oidc.allow_request('registration') as ok from generate_series(1,20)`;
    expect(quota.filter((r) => r.ok)).toHaveLength(15);
    await sql`update zen_oidc.quota set started=now()-interval '2 minutes' where kind='registration'`;
  } finally {
    await db.end();
  }
});
it("fences expired and revoked OAuth grants even after internal bearer resolution", async () => {
  const credential = {
    digest: digest(await issue("oauth-lock")),
    accessKey: "b".repeat(64),
  };
  const send = () =>
    execute(credential, "create_draft", {
      blogId: a1,
      idempotencyKey: randomUUID(),
      body: { ...draft, slug: "expired-oauth-write" },
    });
  const blocked = async (tx: postgres.TransactionSql) => {
    for (let i = 0; i < 80; i++) {
      if (
        (
          await tx`select 1 from pg_stat_activity where usename='zen_agent' and wait_event_type='Lock'`
        ).length
      )
        return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("Expected a waiting agent");
  };
  const seed = () =>
    sql`insert into zen_oidc.state(k,payload,expires) values(${
      credential.accessKey
    },${Buffer.alloc(32)},now()+interval '15 minutes')`;
  let pending: ReturnType<typeof send>;
  await seed();
  await sql.begin(async (tx) => {
    await tx`delete from zen_oidc.state where k=${credential.accessKey}`;
    pending = send();
    await blocked(tx);
  });
  expect((await pending!).status).toBe(401);
  await seed();
  await sql.begin(async (tx) => {
    await tx`select id from blogs where id=${a1} for update`;
    await sql`update zen_oidc.state set expires=clock_timestamp()+interval '600 milliseconds' where k=${credential.accessKey}`;
    pending = send();
    await blocked(tx);
    await tx`select pg_sleep(0.65)`;
  });
  expect((await pending!).status).toBe(401);
  expect(
    await sql`select * from posts where slug='expired-oauth-write'`
  ).toHaveLength(0);
});
it("requires verified direct Vercel ingress, exact addresses, canonical host and environment", async () => {
  const host = new URL(origin).host;
  expect(trustedPilot(host, "127.0.0.1")).toBe(true);
  for (const value of [
    null,
    "",
    "127.0.0.2",
    "::ffff:127.0.0.1",
    "127.0.0.1, 127.0.0.2",
    "127.0.0.1:80",
    "127.0.0.1%foo",
  ])
    expect(trustedPilot(host, value)).toBe(false);
  expect(trustedPilot("untrusted.invalid", "127.0.0.1")).toBe(false);
  for (const [key, value] of [
    ["VERCEL", ""],
    ["VERCEL_ENV", "production"],
    ["ZEN_PILOT_VERIFIED", ""],
    ["ZEN_PILOT_IPS", ""],
    ["ZEN_PILOT_IPS", "127.0.0.1,invalid"],
    ["ZEN_PILOT_IPS", "127.0.0.1/32"],
  ]) {
    vi.stubEnv(key, value);
    try {
      expect((await call("/blogs")).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  }
  expect(
    (
      await rawManage(
        new Request(api + "/blogs", {
          headers: {
            host,
            "x-vercel-forwarded-for": "127.0.0.1",
            "x-real-ip": "127.0.0.1",
          },
        })
      )
    ).status
  ).toBe(404);
  const big = new Request(api + "/blogs", {
    headers: { "x-oversize": "a".repeat(16384) },
  });
  expect((await manage(big)).status).toBe(413);
});
it("preauthorization budget is shared across routes and unavailable to unauthenticated DB clients", async () => {
  const grant =
    await sql`select rolname from pg_roles where rolname in ('anon','authenticated','zen_issuer','service_role') and has_function_privilege(rolname,'zen_management.admit()','execute')`;
  expect(grant).toHaveLength(0);
  await sql`update zen_management.ingress_budget set used=599,started=clock_timestamp()`;
  try {
    const res = await Promise.all([
      call("/blogs", "GET", undefined, "invalid"),
      mcp(new Request(origin + "/api/mcp", { method: "POST" })),
    ]);
    expect(res.map((x) => x.status).sort()).toEqual([401, 429]);
    expect((await credentials({ action: "list" })).status).toBe(429);
  } finally {
    await sql`update zen_management.ingress_budget set used=0`;
  }
});
