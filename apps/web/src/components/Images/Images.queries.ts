import { createSupabaseBrowserClient } from "@/lib/supabase";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { API } from "app/utils/api-client";
import { firstMediaPage, loadMediaPage } from "./media-page";

export const useMediaQuery = (
  blogId: string,
  { enabled }: { enabled: boolean }
) => {
  const client = createSupabaseBrowserClient();
  const queryClient = useQueryClient();
  const queryKey = ["media", blogId];
  const query = useInfiniteQuery({
    queryKey,
    enabled: enabled && !!blogId,
    initialPageParam: firstMediaPage,
    queryFn: ({ pageParam }) => loadMediaPage(client, blogId, pageParam),
    getNextPageParam: (page) => page.next,
    select: (data) => data.pages.flatMap((page) => page.items),
  });

  return {
    ...query,
    refreshNewest: () => queryClient.resetQueries({ queryKey, exact: true }),
  };
};

export function useDeleteMediaMutation() {
  const supa = createSupabaseBrowserClient();
  const queryClient = useQueryClient();
  const api = API();

  const mutation = useMutation({
    mutationFn: async (
      items: {
        path: string;
        supabase_hosted?: boolean;
        blog_id: string;
      }[]
    ) => {
      // Split items into Supabase and R2 hosted images
      console.log("items", items);
      const supabaseItems = items
        .filter((item) => item.supabase_hosted)
        .map((item) => item.path);
      const blogId = items[0]?.blog_id;

      if (!blogId) {
        throw new Error("Blog ID is required");
      }

      const r2Items = items.filter((item) => !item.supabase_hosted);

      // Handle Supabase deletions
      if (supabaseItems.length > 0) {
        const res = await supa.storage.from("images").remove(supabaseItems);
        if (res.error) {
          throw new Error(res.error.message);
        }
      }

      const r2FileNames: string[] = [];
      // Handle R2/Cloudflare deletions
      for (const item of r2Items) {
        const file_name = item.path.split("/").pop();
        if (!item.blog_id || !file_name) {
          throw new Error("Blog ID is required");
        }
        r2FileNames.push(file_name);
      }

      const res = await api.v2.blogs[":blog_id"].images.$delete({
        param: {
          blog_id: blogId,
        },
        json: {
          fileNames: r2FileNames,
        },
      });

      if (res.status !== 200) {
        const error = await res.json();
        console.error(error);
        throw new Error("Failed to delete image");
      }

      return { message: "Successfully deleted images" };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      queryClient.invalidateQueries({ queryKey: ["media-storage"] });
    },
  });

  return mutation;
}
