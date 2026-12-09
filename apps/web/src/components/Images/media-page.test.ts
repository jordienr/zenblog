import { createClient } from "@supabase/supabase-js";
import { expect, it } from "vitest";
import type { Database } from "../../types/supabase";
import { firstMediaPage, loadMediaPage } from "./media-page";

it("pages through a large mixed library even if a newer image arrives", async () => {
  const blogId = "test-blog";
  const makeImage = (id: number) => ({
    id,
    file_name: id + ".jpg",
    file_url: "https://example.test/" + id + ".jpg",
    created_at: new Date(Math.floor(id / 3) * 1000).toISOString(),
    size_in_bytes: 125,
  });
  const blog = Array.from({ length: 1011 }, (_, i) => makeImage(1011 - i));
  const storage = Array.from({ length: 120 }, (_, i) => ({
    id: "legacy-" + i,
    name: i + ".jpg",
    created_at: new Date((120 - i) * 2000 + 500).toISOString(),
  }));
  const expected = [...blog, ...storage]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .map((item) => String(item.id));

  const client = createClient<Database>("https://example.test", "test-key", {
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/storage/v1/object/list/images") {
          const { prefix, sortBy, offset, limit } = JSON.parse(
            String(init?.body)
          );
          expect(prefix).toBe(blogId);
          expect(sortBy).toEqual({ column: "created_at", order: "desc" });
          return Response.json(storage.slice(offset, offset + limit));
        }

        expect(url.pathname).toBe("/rest/v1/blog_images");
        const params = url.searchParams;
        expect(params.get("blog_id")).toBe("eq." + blogId);
        expect(params.get("file_url")).toBe("not.is.null");
        expect(params.get("order")).toBe("created_at.desc,id.desc");
        let rows = blog;
        const cursor = params.get("or");
        if (cursor) {
          const match = cursor.match(
            /^\(created_at\.lt\.(.+),and\(created_at\.eq\.\1,id\.lte\.(\d+)\)\)$/
          );
          if (!match) throw new Error("Unexpected page filter: " + cursor);
          const [, date, id] = match;
          rows = rows.filter(
            (row) =>
              row.created_at < date! ||
              (row.created_at === date && row.id <= Number(id))
          );
        }
        const limit = Number(params.get("limit"));
        expect(limit).toBeLessThan(1000);
        return Response.json(rows.slice(0, limit));
      },
    },
  });
  let page = await loadMediaPage(client, blogId, firstMediaPage);
  const items = [...page.items];
  expect(items[0]?.id).toBe("1011");
  blog.unshift(makeImage(1012));
  while (page.next) {
    page = await loadMediaPage(client, blogId, page.next);
    expect(page.items.length).toBeGreaterThan(0);
    items.push(...page.items);
    expect(items.length).toBeLessThanOrEqual(expected.length);
  }

  expect(items.map((item) => item.id)).toEqual(expected);
  const refreshed = await loadMediaPage(client, blogId, firstMediaPage);
  expect(refreshed.items[0]?.id).toBe("1012");
});
