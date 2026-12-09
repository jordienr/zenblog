import type { createSupabaseBrowserClient } from "@/lib/supabase";
import type { Media } from "./ImagePicker";

const pageSize = 48;
type Client = ReturnType<typeof createSupabaseBrowserClient>;
type BlogPosition = { created_at: string; id: number } | "start" | "done";
type PagePosition = { blog: BlogPosition; storageOffset: number | null };
export const firstMediaPage: PagePosition = { blog: "start", storageOffset: 0 };

async function readBlogImages(
  client: Client,
  blogId: string,
  after: BlogPosition
) {
  if (after === "done") return [];
  let query = client
    .from("blog_images")
    .select("id, file_url, file_name, created_at, size_in_bytes")
    .eq("blog_id", blogId)
    .not("file_url", "is", null)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(pageSize + 1);
  if (after !== "start") {
    query = query.or(
      `created_at.lt.${after.created_at},and(created_at.eq.${after.created_at},id.lte.${after.id})`
    );
  }
  const { data, error } = await query;
  if (error) throw error;
  return data.map((row) => ({
    id: String(row.id),
    name: row.file_name,
    url: row.file_url,
    created_at: row.created_at,
    size_in_bytes: row.size_in_bytes,
  }));
}

async function readStorageImages(
  client: Client,
  blogId: string,
  offset: number | null
) {
  if (offset === null) return [];
  const bucket = client.storage.from("images");
  const { data, error } = await bucket.list(blogId, {
    offset,
    limit: pageSize + 1,
    sortBy: { column: "created_at", order: "desc" },
  });
  if (error) throw error;
  return data.map((file) => ({
    id: file.id,
    name: file.name,
    url: bucket.getPublicUrl(`${blogId}/${file.name}`).data.publicUrl,
    created_at: file.created_at,
    supabase_hosted: true,
  }));
}

export async function loadMediaPage(
  client: Client,
  blogId: string,
  position: PagePosition
) {
  const [blog, storage] = await Promise.all([
    readBlogImages(client, blogId, position.blog),
    readStorageImages(client, blogId, position.storageOffset),
  ]);

  // Only advance each source past the images included in this page.
  const items: Media[] = [];
  let blogIndex = 0;
  let storageIndex = 0;
  while (items.length < pageSize) {
    const blogImage = blog[blogIndex];
    const storageImage = storage[storageIndex];
    if (
      blogImage &&
      (!storageImage ||
        Date.parse(blogImage.created_at) >= Date.parse(storageImage.created_at))
    ) {
      items.push(blogImage);
      blogIndex++;
    } else if (storageImage) {
      items.push(storageImage);
      storageIndex++;
    } else {
      break;
    }
  }

  const firstUnread = blog[blogIndex];
  const nextBlog: BlogPosition = firstUnread
    ? { created_at: firstUnread.created_at, id: Number(firstUnread.id) }
    : "done";
  const nextStorage =
    position.storageOffset !== null && storageIndex < storage.length
      ? position.storageOffset + storageIndex
      : null;
  return {
    items,
    next:
      nextBlog === "done" && nextStorage === null
        ? undefined
        : {
            blog: nextBlog,
            storageOffset: nextStorage,
          },
  };
}
