import { NextApiHandler } from "next";
import { createStripeClient } from "@/lib/server/stripe";
import getRawBody from "raw-body";
import Stripe from "stripe";
import type { Json } from "@/types/supabase";
import { createAdminClient } from "@/lib/server/supabase/admin";
import { axiom, AXIOM_DATASETS } from "lib/axiom";

const stripe = createStripeClient();
const supabase = createAdminClient();

const validEvents = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.trial_will_end",
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
];

async function upsertSubscription(event: Stripe.Event) {
  if (!validEvents.includes(event.type)) {
    return;
  }

  const eventSubscription = event.data.object as Stripe.Subscription;
  const customerId = eventSubscription.customer;
  if (typeof customerId !== "string")
    throw new Error("Missing Stripe customer");
  const customer = await stripe.customers.retrieve(customerId);
  const userId = customer.deleted ? null : customer.metadata.userId;
  if (!userId) throw new Error("Missing Zenblog user for Stripe customer");

  const table = supabase.from("subscriptions");
  const { data: current } = await table
    .select(
      "stripe_subscription_id, status, plan, created:subscription->>created"
    )
    .eq("user_id", userId)
    .maybeSingle()
    .throwOnError();

  const sameSubscription =
    current?.stripe_subscription_id === eventSubscription.id;
  if (
    current &&
    !sameSubscription &&
    Number(current.created) > eventSubscription.created
  ) {
    return; // A delayed event for an older subscription.
  }
  // Stripe can retry after a more recent change, including cancellation.
  const subscription = await stripe.subscriptions.retrieve(
    eventSubscription.id
  );
  const plan =
    subscription.metadata.plan_id || (sameSubscription ? current?.plan : null);
  const row = {
    user_id: userId,
    stripe_subscription_id: subscription.id,
    status: subscription.status,
    plan: subscription.status === "canceled" ? null : plan ?? null,
    subscription: subscription as unknown as Json,
  };

  if (current) {
    // A concurrent plan change should trigger a retry with a fresh read.
    await table
      .update(row)
      .eq("user_id", userId)
      .eq("stripe_subscription_id", current.stripe_subscription_id)
      .eq("status", current.status)
      .select("user_id")
      .single()
      .throwOnError();
  } else {
    await table.insert(row).throwOnError();
  }
  axiom.ingest(AXIOM_DATASETS.stripe, {
    message: "Stripe subscription upserted",
    payload: { eventId: event.id, subscriptionId: subscription.id },
  });
}

export const config = {
  api: {
    bodyParser: false,
  },
};
const handler: NextApiHandler = async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).send("Method not allowed");
    }
    const signature = req.headers["stripe-signature"];
    const whSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const rawBody = await getRawBody(req);

    if (typeof signature !== "string") {
      return res.status(400).send("Invalid signature");
    }
    if (!whSecret) {
      console.log("Missing process.env.STRIPE_WEBHOOK_SECRET");
      res
        .status(500)
        .json({ error: "Missing process.env.STRIPE_WEBHOOK_SECRET" });
      return;
    }

    const event = stripe.webhooks.constructEvent(rawBody, signature, whSecret);

    if (!event) {
      console.error("Invalid event");
      res.status(400).send("Invalid event");
      return;
    }

    type EventHandler = (event: Stripe.Event) => Promise<void>;
    type EventKey = Stripe.Event["type"];
    type EventMap = {
      [key in EventKey]?: EventHandler;
    };

    const eventMap: EventMap = {
      "customer.subscription.created": upsertSubscription,
      "customer.subscription.updated": upsertSubscription,
      "customer.subscription.deleted": upsertSubscription,
      "customer.subscription.paused": upsertSubscription,
      "customer.subscription.resumed": upsertSubscription,
      "customer.subscription.trial_will_end": upsertSubscription,
      "customer.subscription.pending_update_applied": upsertSubscription,
      "customer.subscription.pending_update_expired": upsertSubscription,
    };

    const handler = eventMap[event.type];

    if (!handler) {
      // If there isnt a handler just return 200, we dont need to handle this event
      res.status(200).send("OK");
      return;
    }

    console.log("🟢 Stripe: ", event.type);
    await handler(event);
    res.status(200).send("OK");
  } catch (error: any) {
    console.error(error.message);
    res.status(500).json({ error: "Error updating subscription" });
  }
};

export default handler;
