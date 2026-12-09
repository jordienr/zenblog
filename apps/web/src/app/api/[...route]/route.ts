import { Context, Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";
import { handle } from "hono/vercel";
import type { NextRequest } from "next/server";
import { createClient } from "@/lib/server/supabase";
import { axiom, AXIOM_DATASETS, getApiUsageForBlog } from "lib/axiom";
import {
  createOrRetrieveCustomer,
  createStripeClient,
} from "@/lib/server/stripe";
import { BASE_URL } from "@/lib/config";
import {
  isPricingPlanInterval,
  isPricingPlanId,
  PricingPlanInterval,
  PricingPlanId,
} from "@/lib/pricing.constants";
import { getCheckoutPricing, getPricingCatalog } from "@/lib/server/pricing";
import sharp from "sharp";
import { HTTPException } from "hono/http-exception";
import {
  confirmMediaUpload,
  deleteMediaFiles,
  getMediaUsage,
  signMediaUpload,
  storeMediaFile,
} from "@/lib/server/media-storage";

function mediaError(c: Context, error: unknown) {
  if (error instanceof HTTPException)
    return c.json({ error: error.message }, error.status);
  console.error("Media request failed", error);
  return c.json(
    { error: "Could not access media storage. Please try again." },
    500
  );
}

const UnauthorizedError = (c: Context) => {
  return c.json({ message: "Unauthorized" }, { status: 401 });
};

const BlogNotFoundError = (c: Context) => {
  return c.json({ message: "Blog not found" }, { status: 404 });
};

const ErrorRotatingAPIKey = (c: Context) => {
  return c.json({ message: "Error rotating API key" }, { status: 500 });
};

const errors = {
  UnauthorizedError,
  BlogNotFoundError,
  ErrorRotatingAPIKey,
};

const handleError = (c: Context, error: keyof typeof errors, rawLog: any) => {
  console.log("🔴", error);
  axiom.ingest(AXIOM_DATASETS.api, {
    message: error,
    error: true,
    blogId: c.req.param("blogId"),
    userId: c.req.param("userId"),
    method: c.req.method,
    path: c.req.url,
    rawLog,
  });

  return errors[error](c);
};

const getUser = async () => {
  const supabase = await createClient();
  const res = await supabase.auth.getUser();

  return {
    user: res.data.user,
    error: res.error,
  };
};

const getBlogOwnership = async (blogId: string, userId: string) => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("blogs")
    .select("user_id")
    .eq("id", blogId)
    .single();

  if (error || !data) {
    return false;
  }

  return data.user_id === userId;
};

const api = new Hono()
  .get("/pricing", (c) => c.json(getPricingCatalog()))
  .get(
    "/accounts/:user_id/checkout",
    zValidator(
      "query",
      z.object({
        plan: PricingPlanId,
        interval: PricingPlanInterval,
      })
    ),
    async (c) => {
      try {
        const stripe = createStripeClient();
        const { user, error } = await getUser();
        const userId = c.req.param("user_id");
        const plan = c.req.query("plan");
        const interval = c.req.query("interval");

        if (error || !user || !user.email || !plan || !interval) {
          console.log("🔴 error", error, user, plan, interval);
          axiom.ingest(AXIOM_DATASETS.stripe, {
            message: "Error loading checkout session",
            payload: { userId, plan, error, user },
            error: true,
          });
          return c.json(
            {
              error: "Error loading checkout session. Please contact support.",
            },
            { status: 500 }
          );
        }

        if (!isPricingPlanId(plan)) {
          console.log("🔴 !isPricingPlanId", plan);
          return c.json({ error: "Invalid plan" }, { status: 400 });
        }

        if (!isPricingPlanInterval(interval)) {
          console.log("🔴 !isPricingPlanInterval", interval);
          return c.json({ error: "Invalid interval" }, { status: 400 });
        }

        const checkoutPricing = getCheckoutPricing(plan, interval);

        if (!checkoutPricing) {
          console.log("🔴 invalid paid plan", plan, interval);
          return c.json({ error: "Invalid paid plan" }, { status: 400 });
        }

        const { lineItem, plan: selectedPlan } = checkoutPricing;
        const customer = await createOrRetrieveCustomer({
          userId: user.id,
          email: user.email,
        });

        const session = await stripe.checkout.sessions.create({
          customer: customer.id,
          mode: "subscription",
          allow_promotion_codes: true,
          success_url: `${BASE_URL}/account?success=true`,
          cancel_url: `${BASE_URL}/account?canceled=true`,
          subscription_data: {
            trial_period_days: getPricingCatalog().trialPeriodDays,
            metadata: {
              plan_id: selectedPlan.id,
            },
          },
          line_items: [lineItem],
        });

        if (!session.url) {
          console.log("🔴 !session.url", session.url);
          return c.json({ error: "Error creating session" }, { status: 500 });
        }

        console.log("session", session);

        return c.json({ url: session.url }, { status: 200 });
      } catch (error) {
        console.log("🔴 error", error);
        console.error(error);

        return c.json(
          { errorMessage: "Error creating session", error },
          { status: 500 }
        );
      }
    }
  )
  .get("/accounts/:user_id/customer-portal", async (c) => {
    try {
      const stripe = createStripeClient();
      const { user } = await getUser();

      if (!user) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      if (!user.email) {
        return c.json({ error: "User email not found" }, { status: 400 });
      }

      const customer = await createOrRetrieveCustomer({
        userId: user.id,
        email: user.email,
      });

      const session = await stripe.billingPortal.sessions.create({
        customer: customer.id,
        return_url: process.env.NEXT_PUBLIC_BASE_URL + "/account",
      });

      return c.json({ url: session.url }, { status: 200 });
    } catch (error) {
      console.error(error);
      return c.json(
        { error: "Error creating customer portal" },
        { status: 500 }
      );
    }
  })
  .get(
    "/blogs/:blog_id/usage",
    zValidator(
      "query",
      z.object({
        start_time: z.string(),
        end_time: z.string(),
      })
    ),
    async (c) => {
      const blogId = c.req.param("blog_id");
      const startTime = c.req.query("start_time");
      const endTime = c.req.query("end_time");

      if (!blogId || !startTime || !endTime) {
        return c.json({ error: "Missing parameters" }, { status: 400 });
      }
      console.log("🥬 all good so far");

      const res = await getApiUsageForBlog(blogId, startTime, endTime);
      console.log("🥬 res", res);

      return c.json(res);
    }
  )
  .get("/media/storage", async (c) => {
    const { user } = await getUser();
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    c.header("Cache-Control", "private, no-store");
    try {
      return c.json(await getMediaUsage(user.id), 200);
    } catch (error) {
      return mediaError(c, error);
    }
  })
  .get(
    "/blogs/:blog_id/media/upload-url",
    zValidator(
      "query",
      z.object({
        original_file_name: z.string().min(1),
        size_in_bytes: z.coerce.number().int().positive().safe(),
        content_type: z.string().min(1),
      })
    ),
    async (c) => {
      const blog = c.req.param("blog_id");
      const { user } = await getUser();
      if (!user || !(await getBlogOwnership(blog, user.id)))
        return c.json({ error: "Unauthorized" }, 401);
      const file = c.req.valid("query");
      c.header("Cache-Control", "private, no-store");
      try {
        return c.json(
          await signMediaUpload(
            user.id,
            blog,
            file.original_file_name,
            file.content_type,
            file.size_in_bytes
          ),
          200
        );
      } catch (error) {
        return mediaError(c, error);
      }
    }
  )
  .post(
    "/blogs/:blog_id/images",
    zValidator(
      "query",
      z.object({
        isVideo: z.string().optional(),
        convertToWebp: z.string().optional(),
        imageName: z.string().optional(),
      })
    ),
    zValidator(
      "form",
      z.object({
        image: z.instanceof(File),
      })
    ),
    async (c) => {
      try {
        const blogId = c.req.param("blog_id");

        // Check if the user owns the blog
        const { user } = await getUser();
        if (!user || !user.id) {
          console.log("🔴 !user || !user.id", user);
          return c.json({ error: "Unauthorized" }, { status: 401 });
        }

        const isOwner = await getBlogOwnership(blogId, user.id);

        if (!isOwner) {
          console.log("🔴 !isOwner", user.id, blogId);
          return c.json({ error: "Unauthorized" }, { status: 401 });
        }

        const convertToWebp = c.req.query("convertToWebp") === "true";
        const isVideo = c.req.query("isVideo") === "true";
        const providedName = c.req.query("imageName");

        // Get the file from the request
        const formData = await c.req.formData();
        const file = formData.get("image") as File;

        if (!file) {
          return c.json({ error: "No file provided" }, { status: 400 });
        }

        // Convert file to buffer
        const buffer = Buffer.from(await file.arrayBuffer());
        let processedBuffer: Buffer;
        let contentType: string;
        let fileExtension: string;

        if (isVideo) {
          // For videos, we don't process with Sharp
          processedBuffer = buffer;
          contentType = file.type;
          fileExtension = file.name.split(".").pop() || "mp4";
        } else {
          // Process image with Sharp
          let imageProcessor = sharp(buffer)
            .resize(2560, 2560, {
              // Max dimensions
              fit: "inside",
              withoutEnlargement: true, // Don't upscale
            })
            .jpeg({ quality: 80 }); // Compress

          if (convertToWebp) {
            imageProcessor = imageProcessor.webp({ quality: 80 });
          }

          processedBuffer = await imageProcessor.toBuffer();
          contentType = convertToWebp ? "image/webp" : "image/jpeg";
          fileExtension = convertToWebp ? "webp" : "jpg";
        }

        const uploaded = await storeMediaFile(
          user.id,
          blogId,
          `${providedName || (isVideo ? "video" : "image")}.${fileExtension}`,
          contentType,
          processedBuffer
        );
        return c.json(uploaded, 200);
      } catch (error) {
        return mediaError(c, error);
      }
    }
  )
  .delete(
    "/blogs/:blog_id/images",
    zValidator(
      "json",
      z.object({
        fileNames: z.array(z.string()),
      })
    ),
    async (c) => {
      try {
        const blogId = c.req.param("blog_id");
        const { fileNames } = await c.req.json();

        // Check if the user owns the blog
        const { user } = await getUser();
        if (!user || !user.id) {
          return c.json({ error: "Unauthorized" }, { status: 401 });
        }

        const isOwner = await getBlogOwnership(blogId, user.id);
        if (!isOwner) {
          return c.json({ error: "Unauthorized" }, { status: 401 });
        }

        await deleteMediaFiles(blogId, fileNames);
        return c.json({ message: "Images deleted successfully" }, 200);
      } catch (error) {
        return mediaError(c, error);
      }
    }
  )
  .post(
    "/blogs/:blog_id/authors",
    zValidator(
      "form",
      z.object({
        name: z.string(),
        slug: z.string(),
        image: z.instanceof(File).optional(),
        twitter: z.string().optional(),
        website: z.string().optional(),
        bio: z.string().optional(),
      })
    ),
    async (c) => {
      console.log("🥬 CREATING AUTHOR---", c.req.formData());

      const blogId = c.req.param("blog_id");
      const formData = await c.req.formData();
      const name = formData.get("name") as string;
      const image = formData.get("image") as File | null;
      const slug = formData.get("slug") as string;
      const twitter = formData.get("twitter") as string;
      const website = formData.get("website") as string;
      const bio = formData.get("bio") as string;
      const { user } = await getUser();

      if (!user || !user.id) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      const isOwner = await getBlogOwnership(blogId, user.id);

      if (!isOwner) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      // Upload author image to R2 if exists
      // validate slug is url friendly
      // Create author in supabase

      let imageUrl = "";
      if (image && image.size > 0) {
        try {
          const uploaded = await storeMediaFile(
            user.id,
            blogId,
            image.name,
            image.type,
            Buffer.from(await image.arrayBuffer())
          );
          imageUrl = uploaded.url;
        } catch (error) {
          return mediaError(c, error);
        }
      }

      const supabase = await createClient();
      const { error } = await supabase.from("authors").insert({
        name,
        blog_id: blogId,
        slug,
        image_url: imageUrl,
        twitter,
        website,
        bio,
      });

      if (error) {
        console.error("Database insert error:", error);
        return c.json({ error: "Failed to create author" }, { status: 500 });
      }

      return c.json({ message: "Author created" }, { status: 200 });
    }
  )
  .patch(
    "/blogs/:blog_id/authors/:author_slug",
    zValidator(
      "form",
      z.object({
        name: z.string().optional(),
        slug: z.string().optional(),
        image: z.instanceof(File).optional(),
        twitter: z.string().optional(),
        website: z.string().optional(),
        bio: z.string().optional(),
      })
    ),
    async (c) => {
      const blogId = c.req.param("blog_id");
      const authorSlug = c.req.param("author_slug");
      const formData = await c.req.formData();

      // Check authorization
      const { user } = await getUser();
      if (!user || !user.id) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      const isOwner = await getBlogOwnership(blogId, user.id);
      if (!isOwner) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      // Handle image upload if provided
      const image = formData.get("image") as File | null;
      let imageUrl: string | undefined;

      if (image && image.size > 0) {
        try {
          const uploaded = await storeMediaFile(
            user.id,
            blogId,
            image.name,
            image.type,
            Buffer.from(await image.arrayBuffer())
          );
          imageUrl = uploaded.url;
        } catch (error) {
          return mediaError(c, error);
        }
      }

      // Prepare update data
      const updateData: Record<string, any> = {};
      if (formData.get("name")) updateData.name = formData.get("name");
      if (formData.get("slug")) updateData.slug = formData.get("slug");
      if (formData.get("twitter")) updateData.twitter = formData.get("twitter");
      if (formData.get("website")) updateData.website = formData.get("website");
      if (formData.get("bio")) updateData.bio = formData.get("bio");
      if (imageUrl) updateData.image_url = imageUrl;

      // Update author in database
      const supabase = await createClient();
      const { error } = await supabase
        .from("authors")
        .update(updateData)
        .match({ blog_id: blogId, slug: authorSlug });

      if (error) {
        console.error("Database update error:", error);
        return c.json({ error: "Failed to update author" }, { status: 500 });
      }

      return c.json({ message: "Author updated" }, { status: 200 });
    }
  )
  .post(
    "/blogs/:blog_id/media/confirm-upload",
    zValidator(
      "json",
      z.object({
        fileName: z.string(), // The final name/key of the file in R2
        contentType: z.string(),
        sizeInBytes: z.number(),
      })
    ),
    async (c) => {
      const blogId = c.req.param("blog_id");
      const { fileName } = c.req.valid("json");
      const { user } = await getUser();

      if (!user || !user.id) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      const isOwner = await getBlogOwnership(blogId, user.id);
      if (!isOwner) {
        return c.json({ error: "Unauthorized" }, { status: 401 });
      }

      try {
        const url = await confirmMediaUpload(blogId, fileName);
        return c.json({ message: "Upload confirmed", url }, 200);
      } catch (error) {
        return mediaError(c, error);
      }
    }
  );

const app = new Hono()
  .basePath("/api")
  // MIDDLEWARE
  .use("*", logger())
  .use("*", prettyJSON())
  // ROUTES
  .route("/v2", api);

export type ManagementAPI = typeof app;

class NextFetchEventLike {
  constructor(readonly request: Request) {}
  respondWith(_promise: Response | Promise<Response>) {}
  passThroughOnException() {}
  waitUntil(_promise: Promise<void>) {}
}

const honoHandler = handle(app);

const routeHandler = (request: NextRequest) =>
  honoHandler(request, new NextFetchEventLike(request) as any);

export const OPTIONS = routeHandler;
export const GET = routeHandler;
export const POST = routeHandler;
export const PUT = routeHandler;
export const PATCH = routeHandler;
export const DELETE = routeHandler;
