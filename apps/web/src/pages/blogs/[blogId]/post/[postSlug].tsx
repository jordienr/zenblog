import { useRouter } from "next/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ZendoEditor } from "@/components/Editor/ZendoEditor";
import { toast } from "sonner";
import { usePostQuery } from "@/queries/posts";
import { createSupabaseBrowserClient } from "@/lib/supabase";
import { Loader2 } from "lucide-react";
import { useRef } from "react";

export function getServerSideProps() {
  return { props: { versioned: process.env.ZEN_EDITOR_V1 === "1" } };
}
export default function Post({ versioned: rollout }: { versioned: boolean }) {
  const { query } = useRouter();
  const blogId = query.blogId as string,
    slug = query.postSlug as string;
  const pilot = useQuery({
    queryKey: ["editor-pilot", blogId],
    enabled: rollout && !!blogId,
    gcTime: 0,
    queryFn: async () => {
      const { data, error } = await createSupabaseBrowserClient().rpc(
        "zen_credentials" as never,
        { action: "pilot" } as never
      );
      if (error) throw error;
      return data === true;
    },
  });
  const versioned = rollout && pilot.data === true;
  const { data, isLoading } = usePostQuery(slug, blogId);
  if (rollout && pilot.isError)
    return <div>Unable to verify editor access. Reload to retry.</div>;
  if (isLoading || (rollout && pilot.isPending))
    return (
      <div className="flex-center p-32">
        <Loader2 className="size-8 animate-spin text-orange-500" />
      </div>
    );
  if (!data || (versioned && !Number.isSafeInteger(data.revision)))
    return <div className="flex-center p-12">Post not found</div>;
  return <EditPost key={data.id} initial={data} versioned={versioned} />;
}

type Snapshot = NonNullable<ReturnType<typeof usePostQuery>["data"]>;
function EditPost({
  initial,
  versioned: initialMode,
}: {
  initial: Snapshot;
  versioned: boolean;
}) {
  // A background refetch must never silently advance the ETag for unsaved edits.
  const versioned = useRef(initialMode).current;
  const post = useRef(initial).current;
  const version = useRef(post.revision);
  const pending = useRef(false);
  const previouslySaved = useRef({ cover: false, meta: false });
  const queryClient = useQueryClient();
  const router = useRouter();
  return (
    <ZendoEditor
      post={post}
      versioned={versioned}
      tags={post.post_tags.flatMap((t) => (t.tags ? [t.tags] : []))}
      authors={post.post_authors.flatMap((a) => (a.authors ? [a.authors] : []))}
      onSave={async (data) => {
        if (pending.current) return;
        pending.current = true;
        try {
          // A filtered-out embedded row must never become an accidental deletion.
          if (
            post.post_tags.some((t) => !t.tags) ||
            post.post_authors.some((a) => !a.authors)
          ) {
            toast.error(
              "Check this post's tag and author links before saving."
            );
            return;
          }
          const { tags, authors, category_id, ...fields } = data;
          const sb = createSupabaseBrowserClient();
          if (versioned) {
            // Preserve an initial database NULL. Clearing a value that was added
            // during this editing session must still send an explicit change.
            if (
              previouslySaved.current.cover &&
              fields.cover_image === undefined
            )
              fields.cover_image = "";
            if (previouslySaved.current.meta && fields.metadata === undefined)
              fields.metadata = {};
            const { error, data: result } = await sb.rpc(
              "zen_editor_save" as never,
              {
                b: post.blog_id,
                pid: post.id,
                expected: version.current,
                body: {
                  ...fields,
                  categoryId: category_id === 0 ? null : category_id,
                  tagIds: tags?.map((t) => t.id),
                  authorIds: authors,
                },
              } as never
            );
            if (error?.code === "PZ412") {
              toast.error(
                "This post changed elsewhere. Copy your edits before reloading."
              );
              return;
            }
            if (error || !result) throw Error();
            version.current = (result as { revision: number }).revision;
            previouslySaved.current = {
              cover: fields.cover_image !== undefined,
              meta: fields.metadata !== undefined,
            };
          } else {
            // The original owner path works before migration and after rollback.
            // Never fall back to these writes on a failed compare-and-swap.
            const { metadata, ...values } = fields;
            const link = { blog_id: post.blog_id, post_id: post.id };
            await sb
              .from("posts")
              .update({ ...values, meta: metadata, category_id })
              .eq("id", post.id)
              .eq("blog_id", post.blog_id)
              .select("id")
              .single()
              .throwOnError();
            if (tags) {
              await sb.from("post_tags").delete().match(link).throwOnError();
              if (tags.length)
                await sb
                  .from("post_tags")
                  .insert(tags.map((t) => ({ ...link, tag_id: t.id })))
                  .throwOnError();
            }
            if (authors) {
              await sb.from("post_authors").delete().match(link).throwOnError();
              if (authors.length)
                await sb
                  .from("post_authors")
                  .insert(authors.map((author_id) => ({ ...link, author_id })))
                  .throwOnError();
            }
          }
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: ["posts", post.blog_id],
            }),
            queryClient.invalidateQueries({
              queryKey: ["post", post.blog_id, post.slug],
            }),
            queryClient.invalidateQueries({
              queryKey: ["post", post.blog_id, data.slug],
            }),
          ]);
          toast.success("Post saved!");
          await router.push(
            `/blogs/${post.blog_id}/post/${encodeURIComponent(data.slug)}${
              data.published ? "?pub=true" : ""
            }`
          );
        } catch {
          toast.error("Failed to save post");
        } finally {
          pending.current = false;
        }
      }}
    />
  );
}
