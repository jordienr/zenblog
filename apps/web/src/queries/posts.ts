import { createSupabaseBrowserClient } from "@/lib/supabase";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "next/router";

export const usePostsQuery = ({
  pageSize = 10,
  sortBy = "created",
}: { pageSize?: number; sortBy?: "created" | "published" } = {}) => {
  const sb = createSupabaseBrowserClient();
  const { query } = useRouter();
  const blogId = query.blogId || "";

  return useInfiniteQuery({
    queryKey: ["posts", blogId, sortBy, pageSize],
    enabled: !!blogId,
    initialPageParam: 0,
    getNextPageParam: (lastPage: any, pages: any) => {
      return lastPage?.length > 0 ? pages.length * pageSize : undefined;
    },
    queryFn: async ({ pageParam = 0 }) => {
      const { data, error } = await sb
        .from("posts_v10")
        .select("*")
        .eq("blog_id", blogId)
        .eq("deleted", false)
        .range(pageParam, pageParam + pageSize)
        .order(sortBy === "created" ? "created_at" : "published_at", {
          ascending: false,
        });

      return data;
    },
  });
};

export const usePostQuery = (postSlug: string, blogId: string) => {
  const sb = createSupabaseBrowserClient();

  return useQuery({
    queryKey: ["post", blogId, postSlug],
    enabled: !!postSlug && !!blogId,
    gcTime: 0,
    queryFn: async () => {
      // One PostgREST snapshot for the version, document and associations.
      const { data } = await sb
        .from("posts")
        .select(
          "*,post_tags(blog_id,tags(id,name,slug)),post_authors(blog_id,authors(id,name,image_url))"
        )
        .eq("blog_id", blogId)
        .eq("slug", postSlug)
        .eq("deleted", false)
        .eq("post_tags.blog_id", blogId)
        .eq("post_authors.blog_id", blogId)
        .eq("post_tags.tags.blog_id", blogId)
        .eq("post_authors.authors.blog_id", blogId)
        .single()
        .throwOnError();
      if (!data) throw Error("Missing post");
      const snapshot = data as typeof data & { revision?: number };
      return snapshot;
    },
  });
};

export const useUpdatePostTagsMutation = ({ blog_id }: { blog_id: string }) => {
  const sb = createSupabaseBrowserClient();
  const queryClient = useQueryClient();

  type UpdatePostTagsMutation = {
    postId: string;
    tags: string[];
  };

  return useMutation({
    mutationFn: async ({ postId, tags }: UpdatePostTagsMutation) => {
      // TO DO: move this to an rfc

      // first, delete all tags for this post
      const { data: deleteData, error: deleteError } = await sb
        .from("post_tags")
        .delete()
        .eq("post_id", postId);

      if (deleteError) {
        console.error(deleteError);
        throw deleteError;
      }

      const { data, error } = await sb.from("post_tags").upsert(
        tags.map((tag) => ({
          post_id: postId,
          tag_id: tag,
          blog_id,
        })),
        { onConflict: "post_id, tag_id, blog_id" }
      );

      if (error) {
        console.error(error);
        throw error;
      }

      queryClient.invalidateQueries({ queryKey: ["posts"] });
    },
  });
};
