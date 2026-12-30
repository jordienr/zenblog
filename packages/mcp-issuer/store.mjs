import { bridge } from "./transport.mjs";
import { errors } from "oidc-provider";
import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

export function store(key) {
  const call = (op, data) => bridge("issuer", op, data);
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
      await call("save", {
        key: k,
        payload: encrypted.toString("base64"),
        uid: value.uid ? this.key(value.uid) : null,
        grant: value.grantId ? hash("grant:" + value.grantId) : null,
        ttl: Math.min(86400, ttl ?? 86400),
      });
    }
    async lookup(id, byUid) {
      const row = await call("lookup", { key: this.key(id), byUid });
      if (!row) return;
      const { k, consumed } = row;
      const payload = Buffer.from(row.payload, "base64");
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
      if (!(await call("consume", { key: this.key(id) })))
        throw new errors.InvalidGrant("Invalid or consumed code");
    }
    async destroy(id) {
      await call("remove", { key: this.key(id), byGrant: false });
    }
    async revokeByGrantId(id) {
      await call("remove", { key: hash("grant:" + id), byGrant: true });
    }
  }
  return { Adapter, allow: (bucket) => call("allow", { bucket }) };
}
