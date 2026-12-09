import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { HTTPException } from "hono/http-exception";
import { createAdminClient } from "./supabase/admin";

const bucket = process.env.R2_IMAGES_BUCKET_NAME;
const urlLifetime = 15 * 60;
const r2 = new S3Client({
  region: "auto",
  requestChecksumCalculation: "WHEN_REQUIRED",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

function publicUrl(name: string) {
  return `https://${process.env.R2_PUBLIC_DOMAIN}/${name}`;
}

async function settleUpload(blog: string, name: string, bytes: number) {
  await createAdminClient()
    .from("blog_images")
    .update({
      file_url: publicUrl(name),
      upload_status: "uploaded",
      size_in_bytes: bytes,
    })
    .match({ blog_id: blog, file_name: name, upload_status: "pending" })
    .throwOnError();
}

// A closed tab may have sent the file without confirming it. Only release the
// reservation when the URL has expired and R2 confirms there is no object.
async function reconcileExpiredUploads(account: string) {
  const db = createAdminClient();
  const { data } = await db
    .from("blog_images")
    .select("id,blog_id,file_name,blogs!inner(user_id)")
    .eq("blogs.user_id", account)
    .eq("upload_status", "pending")
    .lt("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
    .order("id")
    .limit(50)
    .throwOnError();
  for (const row of data ?? []) {
    let size;
    try {
      const object = await r2.send(
        new HeadObjectCommand({ Bucket: bucket, Key: row.file_name })
      );
      size = object.ContentLength;
    } catch (error) {
      if (!(error instanceof Error && error.name === "NotFound")) throw error;
      await db
        .from("blog_images")
        .delete()
        .eq("id", row.id)
        .eq("upload_status", "pending")
        .throwOnError();
      continue;
    }
    if (size !== undefined)
      await settleUpload(row.blog_id, row.file_name, size);
  }
  return Boolean(data?.length);
}

export async function getMediaUsage(account: string) {
  const read = () =>
    createAdminClient()
      .rpc("media_storage_usage", { account_id: account })
      .single()
      .throwOnError();
  let { data } = await read();
  if (
    data &&
    data.limit_bytes !== null &&
    data.used_bytes >= data.limit_bytes * 0.9 &&
    (await reconcileExpiredUploads(account))
  ) {
    ({ data } = await read());
  }
  if (!data) throw new Error("Missing storage usage");
  return {
    usedBytes: data.used_bytes,
    limitBytes: data.limit_bytes as number | null,
  };
}

async function reserve(
  account: string,
  blog: string,
  name: string,
  type: string,
  bytes: number
) {
  const db = createAdminClient();
  const insert = () =>
    db.rpc("reserve_media_upload", {
      account_id: account,
      target_blog: blog,
      object_name: name,
      media_type: type,
      byte_count: bytes,
    });
  let { error } = await insert();
  if (error?.code === "PZ800" && (await reconcileExpiredUploads(account))) {
    ({ error } = await insert());
  }
  if (error?.code === "PZ800" || error?.code === "PZ005") {
    throw new HTTPException(413, { message: error.message });
  }
  if (error) throw error;
}

function objectName(original: string) {
  const dot = original.lastIndexOf(".");
  const base =
    (dot < 0 ? original : original.slice(0, dot))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 120) || "image";
  const ext =
    dot < 0
      ? ""
      : original
          .slice(dot + 1)
          .replace(/[^a-zA-Z0-9]/g, "")
          .slice(0, 12);
  return `${base}-${crypto.randomUUID()}${ext ? "." + ext : ""}`;
}

export async function signMediaUpload(
  account: string,
  blog: string,
  original: string,
  type: string,
  bytes: number
) {
  const name = objectName(original);
  // Blob uploads send Content-Length automatically. Signing it binds the PUT
  // to the exact number of bytes reserved for this file.
  const signedUrl = await getSignedUrl(
    r2,
    new PutObjectCommand({
      Bucket: bucket,
      Key: name,
      ContentLength: bytes,
      ContentType: type,
    }),
    { expiresIn: urlLifetime, signableHeaders: new Set(["content-length"]) }
  );
  await reserve(account, blog, name, type, bytes);
  return { signedUrl, uniqueFilename: name };
}

export async function confirmMediaUpload(blog: string, name: string) {
  const { data } = await createAdminClient()
    .from("blog_images")
    .select("size_in_bytes, file_url")
    .match({ blog_id: blog, file_name: name })
    .maybeSingle()
    .throwOnError();
  if (!data) throw new HTTPException(404, { message: "Upload not found." });
  if (data.file_url) return data.file_url;
  const object = await r2.send(
    new HeadObjectCommand({ Bucket: bucket, Key: name })
  );
  if (object.ContentLength !== data.size_in_bytes) {
    throw new HTTPException(409, {
      message: "The uploaded file size does not match. Please try again.",
    });
  }
  await settleUpload(blog, name, data.size_in_bytes);
  return publicUrl(name);
}

export async function storeMediaFile(
  account: string,
  blog: string,
  original: string,
  type: string,
  body: Buffer
) {
  const name = objectName(original);
  await reserve(account, blog, name, type, body.length);
  await r2.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: name,
      Body: body,
      ContentType: type,
    })
  );
  await settleUpload(blog, name, body.length);
  return { fileName: name, url: publicUrl(name) };
}

export async function deleteMediaFiles(blog: string, names: string[]) {
  const db = createAdminClient();
  // Release space only after the account's own object has been removed.
  for (const name of new Set(names)) {
    const { data } = await db
      .from("blog_images")
      .select("id")
      .match({ blog_id: blog, file_name: name })
      .not("file_url", "is", null)
      .throwOnError();
    if (!data?.length) continue;
    await r2.send(new DeleteObjectCommand({ Bucket: bucket, Key: name }));
    await db
      .from("blog_images")
      .delete()
      .match({ blog_id: blog, file_name: name })
      .throwOnError();
  }
}
