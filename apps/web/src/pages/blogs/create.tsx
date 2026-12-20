import AppLayout from "@/layouts/AppLayout";
import { useBlogsQuery, useCreateBlogMutation } from "@/queries/blogs";
import { useRouter } from "next/router";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { useSubscriptionQuery } from "@/queries/subscription";
import { SubscribeSection } from "../account";
import { MAX_BLOGS_PER_PLAN } from "@/lib/pricing.constants";

export default function CreateBlog() {
  const DEFAULT_EMOJI = "📝";

  const subscriptionQuery = useSubscriptionQuery();
  const { data: subscription, isLoading } = subscriptionQuery;

  type FormData = {
    title: string;
    description?: string;
    slug: string;
  };
  const { register, handleSubmit } = useForm<FormData>();

  const router = useRouter();

  const createBlog = useCreateBlogMutation();
  const blogsQuery = useBlogsQuery({ enabled: true });
  const totalBlogs = blogsQuery.data?.length || 0;

  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (data: FormData) => {
    if (!subscription?.isValidSubscription || subscription.plan !== "pro") {
      return;
    }
    setSubmitting(true);
    try {
      const result = await createBlog.mutateAsync({
        title: data.title,
        description: data.description || "",
        emoji: DEFAULT_EMOJI,
      });
      if (result.error || !result.data?.id) {
        if (result.error?.code === "42501") {
          void subscriptionQuery.refetch();
          toast.error("Pro is required to create a blog.");
        } else {
          toast.error("Could not create the blog. Please try again.");
        }
        return;
      }
      await router.push(`/blogs/${result.data.id}/posts`);
    } catch {
      toast.error("Could not create the blog. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (isLoading || createBlog.isPending || submitting) {
    return <AppLayout loading={true} />;
  }

  if (subscriptionQuery.isError) {
    return (
      <AppLayout>
        <div className="mx-auto mt-12 max-w-lg text-center">
          <p>Could not check your subscription.</p>
          <Button onClick={() => void subscriptionQuery.refetch()}>
            Try again
          </Button>
        </div>
      </AppLayout>
    );
  }

  if (!subscription?.isValidSubscription || subscription.plan !== "pro") {
    return (
      <AppLayout>
        <div className="section mx-auto my-12 max-w-3xl px-4 py-8">
          <h1 className="mb-8 text-center text-lg font-semibold">
            You need Zenblog Pro to create a new blog
          </h1>
          <SubscribeSection />
        </div>
      </AppLayout>
    );
  }

  if (totalBlogs >= MAX_BLOGS_PER_PLAN.pro) {
    return (
      <AppLayout>
        <div className="mx-auto mt-12 max-w-lg text-center">
          <p>You have reached the blog limit for your plan.</p>
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout loading={createBlog.isPending}>
      <div className="mx-auto max-w-md pt-12">
        <div className="section p-4">
          <h1 className="mb-4 mt-1 text-lg font-medium">Create a blog</h1>
          <form
            className="flex flex-col gap-4"
            onSubmit={handleSubmit(onSubmit)}
          >
            <div className="flex flex-col items-center gap-2">
              <div className="w-full">
                <Label className="flex-grow" htmlFor="title">
                  Title
                </Label>
                <Input
                  tabIndex={0}
                  placeholder="My blog"
                  type="text"
                  id="title"
                  required
                  {...register("title")}
                />
              </div>
            </div>

            <div>
              <Label htmlFor="description">
                Description{" "}
                <span className="text-xs text-zinc-400">(optional)</span>{" "}
              </Label>
              <Textarea
                id="description"
                className="resize-none"
                {...register("description")}
                placeholder="A blog about my thoughts"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                  }
                }}
              />
            </div>
            <Button type="submit">Create blog</Button>
          </form>
        </div>
      </div>
    </AppLayout>
  );
}
