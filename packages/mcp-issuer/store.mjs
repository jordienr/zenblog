import postgres from "postgres";
import { errors } from "oidc-provider";
import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

export function store(connection, key) {
  const url = new URL(connection);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.username.split(".")[0] !== "zen_issuer" ||
    url.search
  )
    throw Error("Issuer database configuration");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const db = postgres(connection, {
    ssl: local ? false : { rejectUnauthorized: true },
    max: 2,
    prepare: false,
    idle_timeout: 10,
    connect_timeout: 4,
    onnotice: () => {},
  });
  const hash = (s) =>
    createHmac("sha256", key)
      .update("index:" + s)
      .digest("hex");
  const aes = createHmac("sha256", key).update("state").digest();
  class Adapter {
    constructor(model) {
      this.model = model;
    }
    key(id) {
      return hash(this.model + ":" + id);
    }
    async upsert(id, value, ttl) {
      const k = this.key(id);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", aes, iv);
      cipher.setAAD(Buffer.from(k));
      const encrypted = Buffer.concat([
        iv,
        cipher.update(JSON.stringify(value)),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      await db`select zen_oidc.save(${k},${encrypted},${
        value.uid ? this.key(value.uid) : null
      },${value.grantId ? hash("grant:" + value.grantId) : null},${Math.min(
        86400,
        ttl ?? 86400
      )})`;
    }
    async lookup(id, byUid) {
      const [row] = await db`select * from zen_oidc.lookup(${this.key(
        id
      )},${byUid})`;
      if (!row) return;
      const { k, payload, consumed } = row;
      const cipher = createDecipheriv(
        "aes-256-gcm",
        aes,
        payload.subarray(0, 12)
      );
      cipher.setAAD(Buffer.from(k));
      cipher.setAuthTag(payload.subarray(-16));
      const data = JSON.parse(
        Buffer.concat([
          cipher.update(payload.subarray(12, -16)),
          cipher.final(),
        ]).toString()
      );
      if (consumed) data.consumed = Number(consumed);
      return data;
    }
    find(id) {
      return this.lookup(id, false);
    }
    findByUid(uid) {
      return this.lookup(uid, true);
    }
    async consume(id) {
      const [row] = await db`select zen_oidc.consume(${this.key(id)}) as ok`;
      if (!row.ok) throw new errors.InvalidGrant("Invalid or consumed code");
    }
    async destroy(id) {
      await db`select zen_oidc.remove(${this.key(id)},false)`;
    }
    async revokeByGrantId(id) {
      await db`select zen_oidc.remove(${hash("grant:" + id)},true)`;
    }
  }
  const allow = async (bucket) =>
    (await db`select zen_oidc.allow_request(${bucket}) as ok`)[0].ok;
  return { Adapter, allow, close: () => db.end() };
}
