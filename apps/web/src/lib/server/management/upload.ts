import type postgres from "postgres";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { imageStore, objectName } from "../image-store";
import type { Result } from "./operations";

async function canonical({ mime, base64 }: { mime: string; base64: string }) {
  const raw = Buffer.from(base64, "base64");
  if (raw.toString("base64") !== base64) throw Error();
  const format = mime.slice(6);
  const signature = raw.toString("hex", 0, 12);
  if (
    !(
      (format === "jpeg" && signature.startsWith("ffd8ff")) ||
      (format === "png" && signature.startsWith("89504e470d0a1a0a")) ||
      (format === "webp" &&
        signature.startsWith("52494646") &&
        signature.endsWith("57454250"))
    )
  )
    throw Error();
  const image = sharp(raw, { failOn: "warning", limitInputPixels: 4194304 });
  const metadata = await image.metadata();
  if (metadata.format !== format || (metadata.pages ?? 1) > 1) throw Error();
  // Decode and re-encode; strip private metadata and trailing data.
  const bytes = await image.rotate().toBuffer();
  if (bytes.length > 5242880) throw Error();
  return {
    bytes,
    args: {
      mime,
      bytes: bytes.length,
      file: objectName("image." + format),
      source: createHash("sha256").update(raw).digest("hex"),
      checksum: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}
export async function upload(
  sql: postgres.Sql,
  hash: string,
  blog: string,
  key: string,
  body: { mime: string; base64: string },
  host: string
): Promise<Result> {
  let image;
  try {
    image = await canonical(body);
  } catch {
    return { status: 422 };
  }
  const { bytes, args } = image;
  const input = JSON.stringify({ ...args, host });
  async function step(db: postgres.Sql | postgres.TransactionSql, op: string) {
    const [row] = await db.unsafe(
      "select zen_management.run($1,$2,$3,null,$4::text::jsonb,null,$5) as result",
      [hash, op, blog, input, key]
    );
    return row!.result as {
      status: number;
      data?: { id: string; file: string };
    };
  }
  try {
    // Commit a quota reservation first. A failed PUT remains pending for the
    // existing reconciler. Lock and re-authorize it before PUT and after HEAD.
    const pending = await step(sql, "reserve_image");
    if (pending.status !== 202) return pending;
    return await sql.begin(async (tx) => {
      const check = await step(tx, "create_media");
      if (check.status !== 202) return check;
      const client = imageStore();
      try {
        const request = {
          Bucket: process.env.R2_IMAGES_BUCKET_NAME!,
          Key: check.data!.file,
        };
        const abortSignal = AbortSignal.timeout(5000);
        await client.send(
          new PutObjectCommand({
            ...request,
            Body: bytes,
            ContentLength: bytes.length,
            ContentType: args.mime,
          }),
          { abortSignal }
        );
        const head = await client.send(new HeadObjectCommand(request), {
          abortSignal,
        });
        if (
          head.ContentLength !== bytes.length ||
          head.ContentType !== args.mime
        )
          throw Error();
        return await step(tx, "confirm_image");
      } finally {
        client.destroy();
      }
    });
  } catch {
    return { status: 503 };
  }
}
