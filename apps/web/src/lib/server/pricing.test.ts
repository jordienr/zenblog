import {
  formatPrice,
  getYearlySavingsPercentage,
} from "../pricing.constants";
import {
  getCheckoutPricing,
  getCheckoutReturnURLs,
  getPricingCatalog,
  getPricingPlan,
} from "./pricing";
import { describe, expect, test } from "vitest";

describe("server pricing", () => {
  test("keeps the Pro prices in backend cents", () => {
    const pro = getPricingPlan("pro");

    expect(pro?.prices.month).toEqual({
      currency: "usd",
      unitAmount: 999,
    });
    expect(pro?.prices.year).toEqual({
      currency: "usd",
      unitAmount: 6000,
    });
  });

  test("builds Stripe line items from the same backend prices", () => {
    expect(getCheckoutPricing("pro", "month")?.lineItem).toMatchObject({
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: 999,
        recurring: { interval: "month" },
      },
    });
    expect(getCheckoutPricing("pro", "year")?.lineItem).toMatchObject({
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: 6000,
        recurring: { interval: "year" },
      },
    });
    expect(getCheckoutPricing("free", "month")).toBeNull();
  });

  test("pins production checkout returns to the public Zenblog URL", () => {
    expect(
      getCheckoutReturnURLs("http://127.0.0.1:8082", "production")
    ).toEqual({
      success_url: "https://www.zenblog.com/account?success=true",
      cancel_url: "https://www.zenblog.com/account?canceled=true",
    });
    expect(
      getCheckoutReturnURLs("http://127.0.0.1:8082", "development").success_url
    ).toBe("http://127.0.0.1:8082/account?success=true");
  });

  test("exposes matching UI values and trial", () => {
    const catalog = getPricingCatalog();
    const pro = getPricingPlan("pro");

    expect(catalog.plans.map(({ id }) => id)).toEqual(["pro"]);
    expect(getPricingPlan("free")).toBeUndefined();
    expect(catalog.trialPeriodDays).toBe(14);
    expect(pro).toBeDefined();
    expect(formatPrice(pro!.prices.month)).toBe("$9.99");
    expect(formatPrice(pro!.prices.year)).toBe("$60");
    expect(getYearlySavingsPercentage(pro!)).toBe(50);
  });
});
