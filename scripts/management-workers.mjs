import { spawn } from "node:child_process";
import { createServer } from "node:https";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { strict as assert } from "node:assert";

// Local-only TLS gateway. Route each request to the opposite next start process.
// No auth values, response bodies, cookies or query strings are written to disk.
export async function workers() {
  const env = process.env;
  const origin = "https://127.0.0.1:56495";
  assert.equal(
    env.ZEN_LOCAL_DB,
    "postgres://postgres@127.0.0.1:56491/postgres"
  );
  const ports = [56498, 56499];
  let index = 0,
    children = [],
    synthetic;
  let output = "";
  const wire = {
    calls: [],
    drop: false,
    version: undefined,
    attempts: [],
    client: undefined,
  };
  let edgeIP = "192.0.2.18",
    alias = false;
  const stats = [0, 0];
  const server = createServer(
    {
      cert: readFileSync(env.ZEN_TEST_CERT),
      key: readFileSync(env.ZEN_TEST_TLS_KEY),
    },
    (req, res) => {
      const worker = index++ % 2;
      const rpc = req.url === "/api/mcp" && req.method === "POST";
      const body = [];
      if (rpc) req.on("data", (chunk) => body.push(chunk));
      const headers = {
        ...req.headers,
        host: alias ? "alias.invalid" : "127.0.0.1:56495",
        "x-forwarded-for": edgeIP,
        "accept-encoding": "identity",
        "x-forwarded-host": "spoofed.invalid",
        "x-forwarded-proto": "http",
      };
      const upstream = request(
        {
          hostname: "127.0.0.1",
          port: ports[worker],
          path: req.url,
          method: req.method,
          headers,
        },
        (response) => {
          const path = req.url.split("?")[0];
          if (path.startsWith("/api/mcp-auth/")) stats[worker]++;
          if (rpc && response.statusCode === 200) {
            const msg = JSON.parse(Buffer.concat(body).toString());
            const chunks = [];
            response.on("data", (c) => chunks.push(c));
            response.on("end", () => {
              const payload = Buffer.concat(chunks);
              const reply = JSON.parse(payload.toString());
              if (msg.method === "initialize") {
                wire.version = reply.result.protocolVersion;
                wire.client = msg.params.clientInfo?.name;
              }
              if (msg.method === "tools/call") {
                wire.calls.push({
                  worker,
                  tool: msg.params.name,
                  version: headers["mcp-protocol-version"],
                });
                if (msg.params.name === "create_draft" && wire.drop) {
                  wire.attempts.push({
                    worker,
                    args: msg.params.arguments,
                    id: reply.result?.structuredContent?.data?.id,
                  });
                  // Only terminate the client leg after a successful complete upstream reply.
                  if (wire.attempts.length === 1 && wire.attempts[0].id) {
                    res.destroy();
                    return;
                  }
                }
              }
              res.writeHead(response.statusCode, {
                ...response.headers,
                "x-fixture-worker": String(worker),
              });
              res.end(payload);
            });
            return;
          }
          res.writeHead(response.statusCode, {
            ...response.headers,
            "x-fixture-worker": String(worker),
          });
          if (path === "/api/mcp-auth/token" && response.statusCode === 200) {
            const chunks = [];
            response.on("data", (c) => chunks.push(c));
            response.on("end", () => {
              synthetic = JSON.parse(
                Buffer.concat(chunks).toString()
              ).access_token;
            });
          }
          response.pipe(res);
        }
      );
      upstream.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    }
  );
  async function start(enrolled = true) {
    for (const port of ports) {
      const settings = {
        PATH: env.PATH,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        ZEN_APP_ORIGIN: origin,
        VERCEL: "1",
        VERCEL_ENV: "preview",
        ZEN_PILOT_VERIFIED: "direct-preview",
        ZEN_PILOT_IPS: enrolled ? "192.0.2.18" : undefined,
      };
      for (const key of [
        "ZEN_AGENT_HMAC",
        "ZEN_RPC_AGENT_KEY",
        "ZEN_RPC_CONTROL_KEY",
        "ZEN_MANAGEMENT_ENABLED",
        "ZEN_PUBLISH_ENABLED",
        "ZEN_MCP_ENABLED",
        "ZEN_OAUTH_ENABLED",
        "ZEN_OAUTH_STATE_KEY",
        "ZEN_RPC_ISSUER_KEY",
        "ZEN_OAUTH_JWKS",
        "ZEN_EDITOR_V1",
        "NEXT_PUBLIC_SUPABASE_URL",
        "NEXT_PUBLIC_SUPABASE_ANON_KEY",
      ]) {
        settings[key] = env[key];
      }
      const child = spawn(
        process.execPath,
        [
          resolve("node_modules/next/dist/bin/next"),
          "start",
          "-H",
          "127.0.0.1",
          "-p",
          String(port),
        ],
        { cwd: "apps/web", env: settings, stdio: ["ignore", "pipe", "pipe"] }
      );
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          output += chunk;
        });
      children.push(child);
      let ready = false;
      for (let i = 0; i < 150 && child.exitCode === null; i++) {
        try {
          const res = await fetch(
            "http://127.0.0.1:" +
              port +
              "/.well-known/oauth-authorization-server"
          );
          if (res.status === 404) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!ready) throw Error("Next production worker unavailable");
    }
  }
  async function stop() {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return;
        const ended = once(child, "exit");
        child.kill();
        await ended;
      })
    );
    children = [];
  }
  try {
    await start(false);
    server.listen(56495, "127.0.0.1");
    await once(server, "listening");
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    token: () => synthetic,
    stats,
    wire,
    edge(ip, otherHost = false) {
      edgeIP = ip;
      alias = otherHost;
    },
    checkLogs(values) {
      assert(
        values.every((s) => s && !output.includes(s)) &&
          !/(?:Bearer |\?code=|code_verifier=|access_token=|sb-127-auth-token=|x-amz-signature=)/i.test(
            output
          ),
        "Unexpected sensitive worker output"
      );
    },
    async restart() {
      await stop();
      await start();
    },
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await stop();
    },
  };
}
