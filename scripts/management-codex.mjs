import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";

// Exercise Codex's own MCP transport via app-server. No inference or model turn.
export async function verifyCodex(pat, blog, oauthHome, probe) {
  const home = oauthHome ?? (await mkdtemp(join(tmpdir(), "zen-codex-")));
  const child = spawn(
    "codex",
    [
      "app-server",
      "-c",
      oauthHome
        ? 'mcp_servers.zenblog.url="https://127.0.0.1:56495/api/mcp"'
        : 'mcp_servers.zenblog.url="http://127.0.0.1:56493/api/mcp"',
      ...(oauthHome
        ? ["-c", 'mcp_oauth_credentials_store="file"']
        : ["-c", 'mcp_servers.zenblog.bearer_token_env_var="ZEN_TEST_PAT"']),
      "-c",
      "analytics.enabled=false",
      "-c",
      "check_for_update_on_startup=false",
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        CODEX_HOME: home,
        XDG_RUNTIME_DIR: home,
        TMPDIR: home,
        PATH: process.env.PATH,
        ...(oauthHome
          ? {
              CODEX_CA_CERTIFICATE: process.env.NODE_EXTRA_CA_CERTS,
              SSL_CERT_FILE: process.env.NODE_EXTRA_CA_CERTS,
            }
          : { ZEN_TEST_PAT: pat }),
        HTTPS_PROXY: "http://127.0.0.1:1",
        HTTP_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1,localhost",
      },
      stdio: ["pipe", "pipe", "ignore"],
    }
  );
  const version = execFileSync("codex", ["--version"], {
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    cwd: home,
    stdio: ["ignore", "pipe", "ignore"],
  })
    .toString()
    .trim();
  assert(/^codex-cli [0-9.\w-]+$/.test(version));
  console.log("CLI version", version);
  let id = 0;
  const pending = new Map();
  function send(m) {
    child.stdin.write(JSON.stringify(m) + "\n");
  }
  createInterface({ input: child.stdout }).on("line", (l) => {
    const message = JSON.parse(l);
    if (pending.has(message.id)) pending.get(message.id)(message);
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const current = ++id;
      const timeout = setTimeout(
        () => reject(Error("Timeout on " + method)),
        18000
      );
      pending.set(current, (m) => {
        clearTimeout(timeout);
        pending.delete(current);
        if (m.error)
          reject(
            Error(
              method + " failed " + m.error.code + " " + "MCP command failed"
            )
          );
        else resolve(m.result);
      });
      send({ id: current, method, params });
    });
  try {
    await request("initialize", {
      clientInfo: {
        name: "zen_test",
        title: "Zenblog fixture",
        version: "1.0.0",
      },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    const discovery = await request("mcpServerStatus/list", {
      serverName: "zenblog",
    });
    assert(
      discovery.data.find((x) => x.name === "zenblog")?.tools?.get_post,
      "Codex did not receive the tool catalog"
    );
    console.log("Codex discovery passed");
    // The protocol requires an ephemeral thread handle for tools/call.
    if (process.env.ZEN_TEST_CODEX === "discovery") return;
    const { thread } = await request("thread/start", {
      ephemeral: true,
      environments: [],
      cwd: home,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    const result = await request("mcpServer/tool/call", {
      threadId: thread.id,
      server: "zenblog",
      tool: "list_blogs",
      arguments: {},
    });
    assert(
      !result.isError && JSON.stringify(result).includes(blog),
      "Codex list_blogs failed"
    );
    const invoke = (tool, args) =>
      request("mcpServer/tool/call", {
        threadId: thread.id,
        server: "zenblog",
        tool,
        arguments: args,
      });
    const args = {
      blogId: blog,
      idempotencyKey: randomUUID(),
      body: {
        title: "CLI fixture",
        slug: oauthHome ? "oauth-fixture" : "cli-fixture",
        content: { type: "doc", content: [{ type: "paragraph" }] },
      },
    };
    if (probe) {
      probe.wire.drop = true;
      const first = await invoke("create_draft", args).catch(() => undefined);
      const [lost] = probe.wire.attempts;
      assert(lost?.id, "Expected loss immediately after commit");
      assert(!first || first.isError || probe.wire.attempts.length > 1);
      await probe.check(lost.id, args);
    }
    const draft = await invoke("create_draft", args);
    assert(!draft.isError);
    const { id, revision } = draft.structuredContent.data;
    if (probe) {
      const w = probe.wire;
      w.drop = false;
      assert(/^20\d\d-\d\d-\d\d$/.test(w.version));
      assert(w.calls.some((c) => c.tool === "list_blogs"));
      assert(w.calls.every((c) => !c.version || c.version === w.version));
      assert.equal(new Set(w.calls.map((c) => c.worker)).size, 2);
      assert(w.attempts.length >= 2);
      assert.notEqual(w.attempts[0].worker, w.attempts[1].worker);
      for (const a of w.attempts) {
        assert.equal(a.id, id);
        assert.deepEqual(a.args, args);
      }
      await probe.check(id, args);
      console.log(
        "Codex negotiated MCP",
        w.version,
        "tools/call workers",
        w.calls.map((c) => c.worker).join(",")
      );
      console.log(
        "Lost create_draft response after COMMIT, retry with identical application key and payload on opposite worker, same ID and one unpublished draft passed"
      );
    }
    const denied = await invoke("publish_post", {
      blogId: blog,
      postId: id,
      ifMatch: revision,
      idempotencyKey: randomUUID(),
    });
    assert(denied.isError && denied.structuredContent.code === "forbidden");
    console.log("Codex MCP list_blogs, create_draft, denied publish passed");
  } finally {
    child.stdin.end();
    child.kill();
    for (const handler of pending.values())
      handler({ error: { code: "closed" } });
    if (!oauthHome) await rm(home, { recursive: true, force: true });
  }
}
