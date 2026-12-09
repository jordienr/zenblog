import { createSupabaseBrowserClient } from "@/lib/supabase";
import { useUser } from "@/utils/supabase/browser";
import { useQuery } from "@tanstack/react-query";
import Stripe from "stripe";

const SUBSCRIPTION_KEYS = ["subscription"];

/**
 * Returns the user's subscription data.
 * @returns
 * - plan: The user's subscription plan.
 * - interval: The user's subscription interval.
 * - status: The user's subscription status.
 * - isValidSubscription: Whether the user's subscription is valid (active, trialing, or past due).
 */
export function useSubscriptionQuery({ waitForPro = false } = {}) {
  const sb = createSupabaseBrowserClient();
  const user = useUser();

  return useQuery({
    queryKey: [...SUBSCRIPTION_KEYS, user?.id],
    enabled: !!user,
    refetchInterval: (query) =>
      waitForPro && query.state.data?.plan !== "pro" ? 3000 : false,
    queryFn: async () => {
      const { data } = await sb
        .from("subscriptions")
        .select("plan, status, subscription")
        .eq("user_id", user?.id || "")
        .limit(1)
        .throwOnError();

      const row = data?.[0];
      const res = row?.subscription as unknown as
        | Stripe.Subscription
        | undefined;
      const status = row?.status;
      const isValidSubscription = ["active", "trialing", "past_due"].includes(
        status ?? ""
      );
      const plan = isValidSubscription && row?.plan === "pro" ? "pro" : "free";
      const interval = res?.items?.data[0]?.plan?.interval;

      return {
        plan: plan as "pro" | "free",
        interval,
        status,
        isValidSubscription,
        subscription: res,
      };
    },
  });
}
