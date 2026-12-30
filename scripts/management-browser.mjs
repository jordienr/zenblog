import { chromium } from "playwright-core";
import { strict as assert } from "node:assert";
import { createHmac, randomUUID } from "node:crypto";
import postgres from "postgres";
import { createServer } from "node:http";
const url = "http://127.0.0.1:56493";
const gatewayURL = "http://127.0.0.1:56494";
assert.equal(
  process.env.ZEN_LOCAL_DB,
  "postgres://postgres@127.0.0.1:56491/postgres"
);
assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL, gatewayURL);
const owner = randomUUID(),
  blog = randomUUID(),
  second = randomUUID(),
  tag = randomUUID();
const sql = postgres(process.env.ZEN_LOCAL_DB);
const exp = Math.floor(Date.now() / 1000) + 900;
const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const claims =
  encode({ alg: "HS256", typ: "JWT" }) +
  "." +
  encode({ role: "authenticated", sub: owner, exp });
const jwt =
  claims +
  "." +
  createHmac("sha256", process.env.PGRST_JWT_SECRET)
    .update(claims)
    .digest("base64url");
const user = {
  id: owner,
  role: "authenticated",
  email: "fixture@example.invalid",
  user_metadata: {},
  app_metadata: {},
};
const cookie =
  "base64-" +
  encode({ access_token: jwt, refresh_token: "mock", expires_at: exp, user });
const mode = process.env.ZEN_EDITOR_V1 === "1" ? "versioned" : "legacy";
let calls = 0;
const gateway = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", url);
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PATCH, DELETE, OPTIONS, HEAD"
  );
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.headers.authorization !== "Bearer " + jwt) {
    res.writeHead(401);
    res.end("{}");
    return;
  }
  if (req.url === "/auth/v1/user") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(user));
    return;
  }
  if (!req.url.startsWith("/rest/v1/")) {
    res.setHeader("Content-Type", "application/json");
    res.end("[]");
    return;
  }
  if (req.url.includes("/rpc/zen_editor_save")) calls++;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = {};
  for (const key of [
    "authorization",
    "content-type",
    "accept",
    "prefer",
    "range",
    "accept-profile",
    "content-profile",
  ])
    if (req.headers[key]) headers[key] = req.headers[key];
  const remote = await fetch("http://127.0.0.1:56492/" + req.url.slice(9), {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  res.writeHead(remote.status, {
    "Content-Type": remote.headers.get("content-type") || "application/json",
  });
  const result = await remote.text();
  if (remote.status >= 400)
    console.info(
      "fixture",
      req.method,
      req.url.split("?")[0],
      remote.status,
      JSON.parse(result).code
    );
  res.end(result);
});
await new Promise((r) => gateway.listen(56494, "127.0.0.1", r));
const browser = await chromium.launch({
  executablePath: process.env.ZEN_CHROMIUM,
  headless: true,
  args: ["--disable-dev-shm-usage"],
});
console.log("Browser", browser.version(), mode);
const ctx = await browser.newContext({
  viewport: { width: 1370, height: 940 },
  serviceWorkers: "block",
});
await ctx.addCookies([
  { url, name: "sb-127-auth-token", value: cookie, sameSite: "Lax" },
]);
await ctx.route("**/*", async (route) => {
  const target = new URL(route.request().url());
  if (![url, gatewayURL].includes(target.origin)) return route.abort();
  if (target.pathname === "/api/v2/media/storage")
    return route.fulfill({ json: { usedBytes: 0, limitBytes: 800000000 } });
  if (target.pathname === "/api/v2/pricing")
    return route.fulfill({ json: { plans: [], trialPeriodDays: 0 } });
  if (target.pathname === "/fixture.png")
    return route.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      ),
    });
  return route.continue();
});
const page = await ctx.newPage();
page.setDefaultTimeout(11000);
page.setDefaultNavigationTimeout(90000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.name));
const save = () =>
  page.getByRole("button", { name: "Save", exact: true }).click();
const read = async () =>
  (
    await sql`select p.*, (select count(*)::int from post_tags where post_id=p.id) as tags, (select count(*)::int from post_authors where post_id=p.id) as authors from posts p where blog_id=${blog}`
  )[0];
const editorURL = url + "/blogs/" + blog + "/post/same-title";
const cover = url + "/fixture.png";
try {
  await sql`insert into auth.users values(${owner})`;
  if (mode === "legacy")
    await sql`insert into subscriptions(user_id,plan,status) values(${owner},'pro','active')`;
  const beforeBilling =
    await sql`select * from subscriptions where user_id=${owner}`;
  if (mode === "versioned")
    await sql`insert into zen_management.pilot(owner_id,until_at) values(${owner},now()+interval '1 day')`;
  await sql`insert into blogs(id,user_id,title,emoji) values(${blog},${owner},'Fixture','📰'),(${second},${owner},'Second','📰')`;
  await sql`insert into posts(blog_id,user_id,title,slug) values(${second},${owner},'Sibling','same-title')`;
  await sql`insert into tags(id,blog_id,name,slug) values(${tag},${blog},'FixtureTag','fixture')`;
  await sql`insert into authors(blog_id,name,slug) values(${blog},'FixtureAuthor','fixture')`;
  const [cat] =
    await sql`insert into categories(blog_id,name,slug) values(${blog},'FixtureCategory','fixture') returning id::int`;
  const initial = await page.goto(url + "/blogs/" + blog + "/create", {
    waitUntil: "domcontentloaded",
  });
  assert.equal(initial.status(), 200);

  await page.locator(".ProseMirror").waitFor();
  await page.getByText("Fixture", { exact: true }).first().waitFor();
  await page.getByPlaceholder("A great title").fill("Same Title");
  await page.getByText("Select a category", { exact: true }).click();
  await page.getByRole("menuitem", { name: "FixtureCategory" }).click();
  await page.getByText("Select authors", { exact: true }).click();
  await page.getByRole("menuitem", { name: "FixtureAuthor" }).click();
  await page.keyboard.press("Escape");
  await page.getByText("Select some tags", { exact: true }).click();
  await page.getByText("FixtureTag", { exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Cover image" }).click();
  await page.getByRole("tab", { name: "Embed" }).click();
  await page.getByPlaceholder("Enter image URL").fill(cover);
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  // Radix returns focus to the previous field as the dialog unmounts.
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  const editor = page.locator(".ProseMirror");
  await editor.fill("Initial content");
  assert.equal(await editor.innerText(), "Initial content");
  assert.equal(
    await page.getByPlaceholder("A great title").inputValue(),
    "Same Title"
  );
  await save();
  await page.waitForURL(editorURL, { timeout: 45000 });
  await page.getByText("FixtureCategory", { exact: true }).first().waitFor();
  const saved = await read();
  assert.equal(saved.cover_image, cover);
  assert.equal(Number(saved.category_id), cat.id);
  assert.equal(saved.tags, 1);
  assert.equal(saved.authors, 1);
  assert.equal(saved.published, false);
  assert.match(saved.html_content, /Initial content/);
  console.log("Create and reopen passed");
  // Seed an existing native image node as well as the cover selected in the UI.
  const content = {
    type: "doc",
    content: [
      ...saved.content.content,
      { type: "image", attrs: { src: cover, alt: "Inline fixture" } },
      { type: "paragraph" },
    ],
  };
  await sql`update posts set content=${sql.json(
    content
  )},meta='{"key":"kept"}',html_content=html_content||'<img src="/fixture.png">',published_at='2024-05-02T12:00:00Z' where id=${
    saved.id
  }`;
  await page.reload();
  await page.locator(".ProseMirror img").first().waitFor();
  await page.getByPlaceholder("A great title").fill("Edited by browser");
  await save();
  await page.getByText("Post saved!", { exact: true }).first().waitFor();
  await page.reload();
  await page.locator(".ProseMirror img").first().waitFor();
  assert.equal(
    await page.getByPlaceholder("A great title").inputValue(),
    "Edited by browser"
  );
  const updated = await read();
  assert.equal(updated.cover_image, cover);
  assert.equal(updated.tags, 1);
  assert.equal(updated.authors, 1);
  assert.equal(Number(updated.category_id), cat.id);
  assert.equal(updated.meta.key, "kept");
  assert.equal(updated.published_at.toISOString(), "2024-05-02T12:00:00.000Z");
  assert.match(updated.html_content, /fixture.png/);
  assert.equal(
    updated.content.content.find((n) => n.type === "image").attrs.src,
    cover
  );
  assert.equal(calls, mode === "versioned" ? 1 : 0);
  console.log("Edit, native image, date, metadata and links passed");
  await page.getByPlaceholder("A great title").fill(saved.title);
  await save();
  await page.getByText("Post saved!", { exact: true }).first().waitFor();
  await page.reload();
  await page.locator(".ProseMirror img").first().waitFor();
  const reverted = await read();
  assert.equal(reverted.title, saved.title);
  assert.equal(reverted.tags, 1);
  assert.equal(reverted.authors, 1);
  assert.equal(reverted.cover_image, cover);
  assert.equal(calls, mode === "versioned" ? 2 : 0);
  console.log("Restore and reopen passed");
  if (mode === "versioned") {
    await sql`update posts set title='Concurrent owner' where id=${saved.id}`;
    await page.getByPlaceholder("A great title").fill("Stale form");
    await save();
    await page
      .getByText(/This post changed elsewhere/)
      .first()
      .waitFor();
    assert.equal((await read()).title, "Concurrent owner");
    console.log("Stale browser write blocked");
  }
  await page.goto(url + "/blogs/" + blog + "/posts");
  const link = page.locator('a[href="/blogs/' + blog + '/post/same-title"]');
  await link.locator('button[aria-haspopup="menu"]').first().click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByText("Post deleted", { exact: true }).first().waitFor();
  assert.equal(await read(), undefined);
  assert.equal(
    (await sql`select * from post_tags where post_id=${saved.id}`).length,
    0
  );
  assert.equal(
    (await sql`select * from post_authors where post_id=${saved.id}`).length,
    0
  );
  assert.equal(
    (await sql`select title from posts where blog_id=${second}`)[0].title,
    "Sibling"
  );
  if (mode === "versioned" && process.env.ZEN_TEST_PROD !== "1") {
    await page.goto(url + "/account");
    await page.getByLabel("Token name").fill("Browser pilot");
    await page
      .locator("fieldset")
      .filter({ hasText: "Fixture" })
      .getByLabel("blog:read", { exact: true })
      .check();
    await page.getByRole("button", { name: "Create token" }).click();
    const tokenField = page.locator('input[type="password"][readonly]');
    await tokenField.waitFor();
    const token = await tokenField.inputValue();
    assert(/^zb1_[a-zA-Z0-9_-]{43}$/.test(token));
    assert(!(await page.locator("body").innerText()).includes(token));
    const list = () =>
      fetch(url + "/api/management/v1/blogs", {
        headers: { authorization: "Bearer " + token },
      });
    assert.deepEqual(
      (await (await list()).json()).data.map((x) => x.id),
      [blog]
    );
    await page.getByRole("button", { name: "Dismiss" }).click();
    await page.reload();
    await page.getByText("Browser pilot", { exact: true }).first().waitFor();
    assert.equal(await tokenField.count(), 0);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Revoke", exact: true }).click();
    await page
      .getByText("Browser pilot", { exact: true })
      .first()
      .waitFor({ state: "hidden" });
    assert.equal((await list()).status, 401);
    console.log(
      "Account browser creation, masking, single blog and revocation passed"
    );
  }
  if (mode === "legacy") {
    for (const path of [
      "/api/management/v1/openapi.json",
      "/api/mcp-auth/jwks",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource/api/mcp",
    ]) {
      assert.equal((await fetch(url + path)).status, 404, path);
    }
    for (const path of ["/api/mcp", "/api/agent-credentials"]) {
      assert.equal(
        (await fetch(url + path, { method: "POST" })).status,
        404,
        path
      );
    }
    console.log("Disabled endpoint checks passed");
    const base = url + "/blogs/" + blog + "/";
    const openTab = async (tab) => {
      await page
        .locator('a[href="' + new URL(base).pathname + tab + '"]')
        .first()
        .click();
      await page.waitForURL(base + tab);
    };
    const dialog = page.getByRole("dialog");
    const menu = async (name, item) => {
      await page
        .getByRole("row")
        .filter({ hasText: name })
        .locator('button[aria-haspopup="menu"]')
        .first()
        .click();
      await page.getByRole("menuitem", { name: item, exact: true }).click();
    };
    for (const [table, kind] of [
      ["categories", "category"],
      ["tags", "tag"],
    ]) {
      await openTab(table);
      await page
        .getByRole("row")
        .filter({ hasText: /Fixture(Tag|Category)/ })
        .first()
        .waitFor();
      await page
        .getByRole("button", { name: "Create " + kind, exact: true })
        .click();
      await dialog.locator("input").first().fill("Local item");
      await dialog.locator('input[name="slug"]').fill("local-item");
      await dialog.locator('button[type="submit"]').click();
      await menu("Local item", "Edit");
      await dialog.locator("input").first().fill("Edited item");
      await dialog.locator('button[type="submit"]').click();
      await menu("Edited item", "Delete");
      await dialog.getByRole("button", { name: "Confirm" }).click();
      await page
        .getByText("Edited item", { exact: true })
        .waitFor({ state: "hidden" });
      assert.equal(
        (await sql`select * from ${sql(table)} where blog_id=${blog}`).length,
        1
      );
      console.log(table, "dashboard create, update and delete passed");
    }
    await openTab("authors");
    await menu("FixtureAuthor", "Delete");
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await page
      .getByText("FixtureAuthor", { exact: true })
      .waitFor({ state: "hidden" });
    assert.equal(
      (await sql`select * from authors where blog_id=${blog}`).length,
      0
    );
    console.log("Author dashboard delete passed");
    // The classic form requires a file. Empty input exercises the existing
    // v2 no-avatar branch without enabling storage or contacting R2.
    await page
      .getByRole("button", { name: "Create author", exact: true })
      .click();
    await dialog.locator("#name").fill("Classic author");
    await dialog.locator("#image").setInputFiles({
      name: "empty.png",
      mimeType: "image/png",
      buffer: Buffer.alloc(0),
    });
    await dialog.locator('button[type="submit"]').click();
    await menu("Classic author", "Edit");
    await dialog.locator("#name").fill("Updated author");
    await dialog.locator('button[type="submit"]').click();
    await page.getByText("Updated author", { exact: true }).first().waitFor();
    assert.equal(
      (await sql`select name from authors where blog_id=${blog}`)[0].name,
      "Updated author"
    );
    console.log(
      "Author create and update via dashboard and v2, no avatar passed"
    );

    await openTab("settings");
    await page.locator("#title").fill("Changed");
    await save();
    await page
      .getByText("Blog updated successfully", { exact: true })
      .first()
      .waitFor();
    assert.equal(
      (await sql`select title from blogs where id=${blog}`)[0].title,
      "Changed"
    );
    await openTab("posts");
    await openTab("settings");
    await page.waitForFunction(
      () => document.querySelector("#title")?.value === "Changed"
    );
    page.once("dialog", (d) => {
      page.once("dialog", (confirm) => confirm.accept());
      return d.accept("Delete Changed");
    });
    await page
      .getByRole("button", { name: "Delete blog", exact: true })
      .click();
    await page.waitForURL(url + "/blogs");
    assert.equal((await sql`select id from blogs where id=${blog}`).length, 0);
    assert.equal(
      (await sql`select * from tags where blog_id=${blog}`).length,
      0
    );
    assert.equal(
      (await sql`select * from categories where blog_id=${blog}`).length,
      0
    );
    assert.equal(
      (await sql`select title from posts where blog_id=${second}`)[0].title,
      "Sibling"
    );
    assert.deepEqual(
      await sql`select * from subscriptions where user_id=${owner}`,
      beforeBilling
    );
    console.log(
      "Blog settings, owner deletion, cascades and unchanged subscription passed"
    );
    await page.goto(url + "/blogs/" + second + "/categories");
    await page.waitForFunction(
      () =>
        document.body.innerText.includes("My blogs") ||
        document.body.innerText.includes("Sibling") ||
        document.body.innerText.includes("Create category")
    );
    await page.waitForLoadState("networkidle");
    console.log(
      "Direct category URL after page load",
      new URL(page.url()).pathname.replace(second, ":blogId")
    );
  }
  assert.deepEqual(errors, []);
  console.log("Synthetic dashboard delete, cascades and sibling slug passed");
} catch (e) {
  console.error(
    "Browser fixture status",
    new URL(page.url()).pathname,
    errors,
    (await page.locator("body").innerText()).slice(0, 480)
  );
  throw e;
} finally {
  await browser.close();
  gateway.closeAllConnections();
  gateway.close();
  await sql.end();
}
