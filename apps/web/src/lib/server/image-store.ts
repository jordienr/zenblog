import { S3Client } from "@aws-sdk/client-s3";
export function imageStore() {
  return new S3Client({
    region: "auto",
    requestChecksumCalculation: "WHEN_REQUIRED",
    forcePathStyle:
      process.env.NODE_ENV === "test" && process.env.ZEN_TEST_R2 === "1",
    endpoint:
      process.env.NODE_ENV === "test" && process.env.ZEN_TEST_R2 === "1"
        ? "http://127.0.0.1:56497"
        : `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    },
  });
}

export function objectName(original: string) {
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
