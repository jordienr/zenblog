import { Readable } from "node:stream";
import Stripe from "stripe";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  current: vi.fn(),
  latest: vi.fn(),
  save: vi.fn(),
}));
vi.mock("@/lib/server/stripe", async () => {
  const { default: Stripe } = await import("stripe");
  return {
    createStripeClient: () => ({
      webhooks: new Stripe("sk_test_fixture").webhooks,
      customers: { retrieve: async () => ({ metadata: { userId: "owner" } }) },
      subscriptions: { retrieve: mocks.latest },
    }),
  };
});
vi.mock("@/lib/server/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: () => ({ throwOnError: mocks.current }) }),
      }),
      insert: (row: unknown) => ({ throwOnError: () => mocks.save(row) }),
      update: (row: unknown) => {
        const match = {
          eq: () => match,
          select: () => ({
            single: () => ({ throwOnError: () => mocks.save(row) }),
          }),
        };
        return match;
      },
    }),
  }),
}));
vi.mock("lib/axiom", () => ({
  axiom: { ingest: vi.fn() },
  AXIOM_DATASETS: { stripe: "test" },
}));

import handler from "../../pages/api/webhooks/stripe";

const subscription = {
  id: "sub_fixture",
  customer: "cus_fixture",
  created: 100,
  status: "active",
  metadata: { plan_id: "pro" },
};
async function deliver() {
  const payload = JSON.stringify({
    id: "evt_fixture",
    type: "customer.subscription.created",
    data: { object: subscription },
  });
  const signature = new Stripe(
    "sk_test_fixture"
  ).webhooks.generateTestHeaderString({ payload, secret: "whsec_fixture" });
  const req = Object.assign(Readable.from([Buffer.from(payload)]), {
    method: "POST",
    headers: { "stripe-signature": signature },
  });
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    send: vi.fn(),
  };
  await handler(
    req as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
  return res.status.mock.calls[0]?.[0];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fixture");
  mocks.current.mockResolvedValue({ data: null });
  mocks.latest.mockResolvedValue(subscription);
});
afterEach(() => vi.unstubAllEnvs());

it("returns 500 on a failed save and 200 after the same delivery saves Pro", async () => {
  mocks.save
    .mockRejectedValueOnce(new Error("temporary database failure"))
    .mockResolvedValueOnce({});
  expect(await deliver()).toBe(500);
  expect(await deliver()).toBe(200);
  expect(mocks.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ plan: "pro", user_id: "owner" })
  );
});

it("keeps a legacy Pro plan when Stripe omits its metadata", async () => {
  mocks.current.mockResolvedValue({
    data: {
      stripe_subscription_id: subscription.id,
      plan: "pro",
      status: "active",
    },
  });
  mocks.latest.mockResolvedValue({ ...subscription, metadata: {} });
  expect(await deliver()).toBe(200);
  expect(mocks.save).toHaveBeenCalledWith(
    expect.objectContaining({ plan: "pro" })
  );
});

it("uses the current canceled status on a late delivery", async () => {
  mocks.latest.mockResolvedValue({ ...subscription, status: "canceled" });
  expect(await deliver()).toBe(200);
  expect(mocks.save).toHaveBeenCalledWith(
    expect.objectContaining({ plan: null, status: "canceled" })
  );
});

it("ignores an old subscription after a customer subscribes again", async () => {
  mocks.current.mockResolvedValue({
    data: { stripe_subscription_id: "sub_new", created: "110" },
  });
  expect(await deliver()).toBe(200);
  expect(mocks.save).not.toHaveBeenCalled();
});
