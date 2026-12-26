import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootstrap } from "../src/app.js";
import { createEvalUser, userFromToken, type User } from "../src/auth/users.js";
import { getMenu, searchRestaurants } from "../src/commerce/catalog.js";
import { addToCart, updateCartItem, viewCart } from "../src/commerce/cart.js";
import { cancelOrder, getOrder, placeOrder, previewOrder, tickSimulator } from "../src/commerce/orders.js";
import type { Db } from "../src/db/index.js";

let db: Db;
const mkUser = async (p: Partial<{ diet: any; allergens: string[]; city: string; budget: number }> = {}): Promise<User> => {
  const { token } = await createEvalUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500, ...p });
  return (await userFromToken(token))!;
};
const code = async (p: Promise<unknown>) => p.then(() => "OK", (e) => e.code);

beforeAll(async () => { db = await bootstrap({ pgliteDir: "memory://" }); }, 120_000);
afterAll(async () => { await db.close(); });

describe("catalogue", () => {
  it("keeps dataset ids and returns 25 dishes for R001", async () => {
    const u = await mkUser();
    expect(getMenu(u, "R001").dishes).toHaveLength(25);
  });
  it("search respects price, ETA, rating, spice and city", async () => {
    const u = await mkUser({ city: "Mumbai" });
    const r = searchRestaurants(u, { max_price: 250, max_eta_minutes: 45, min_rating: 4, min_spice: 3 });
    for (const x of r.restaurants) {
      expect(x.restaurant.city).toBe("Mumbai");
      expect(x.restaurant.rating).toBeGreaterThanOrEqual(4);
      for (const d of x.top_dishes) { expect(d.price).toBeLessThanOrEqual(250); expect(d.eta_minutes).toBeLessThanOrEqual(45); expect(d.spice_level).toBeGreaterThanOrEqual(3); }
    }
  });
  it("hides closed restaurants by default", async () => {
    const u = await mkUser();
    expect(searchRestaurants(u, { limit: 20 }).restaurants.some((r) => r.restaurant.id === "R013")).toBe(false);
    expect(searchRestaurants(u, { limit: 20, include_closed: true }).restaurants.some((r) => r.restaurant.id === "R013")).toBe(true);
  });
  it("never returns unsafe dishes to a veg + peanut-allergic user", async () => {
    const u = await mkUser({ diet: "veg", allergens: ["peanut"] });
    const r = searchRestaurants(u, { limit: 20 });
    for (const x of r.restaurants) for (const d of x.top_dishes) { expect(d.veg_type).toBe("veg"); expect(d.allergens).not.toContain("peanut"); }
  });
});

describe("cart and order lifecycle", () => {
  it("rejects unsafe dishes, closed restaurants and mixed restaurants", async () => {
    const u = await mkUser({ diet: "veg", allergens: ["dairy"] });
    const menu = getMenu(u, "R001", { include_unsafe: true }).dishes;
    expect(await code(addToCart(u, { dish_id: menu.find((d) => !d.safe_for_you)!.id }))).toBe("UNSAFE_DISH");
    expect(await code(addToCart(u, { dish_id: getMenu(u, "R013").dishes[0].id }))).toBe("RESTAURANT_CLOSED");
    await addToCart(u, { dish_id: menu.find((d) => d.safe_for_you)!.id });
    const otherRestaurant = searchRestaurants(u, { limit: 20 }).restaurants.find((r) => r.restaurant.id !== "R001")!;
    const other = otherRestaurant.top_dishes[0];
    expect(await code(addToCart(u, { dish_id: other.id }))).toBe("CART_OTHER_RESTAURANT");
    expect((await addToCart(u, { dish_id: other.id, replace_cart: true })).restaurant?.id).toBe(otherRestaurant.restaurant.id);
    // Other cities don't deliver here.
    const mumbaiRestaurant = searchRestaurants(await mkUser({ city: "Mumbai" }), {}).restaurants[0].restaurant.id;
    const mumbaiDish = getMenu(u, mumbaiRestaurant).dishes[0]; // safe for u, but in another city
    expect(await code(addToCart(u, { dish_id: mumbaiDish.id, replace_cart: true }))).toBe("VALIDATION");
  });

  it("place_order needs a fresh, unused, matching confirmation id", async () => {
    const u = await mkUser();
    await addToCart(u, { dish_id: "D0001" });
    expect(await code(placeOrder(u, { confirmation_id: "" }))).toBe("CONFIRMATION_REQUIRED");
    const p1 = await previewOrder(u);
    const p2 = await previewOrder(u); // supersedes p1
    expect(await code(placeOrder(u, { confirmation_id: p1.confirmation_id }))).toBe("CONFIRMATION_EXPIRED");
    const someoneElse = await mkUser();
    expect(await code(placeOrder(someoneElse, { confirmation_id: p2.confirmation_id }))).toBe("CONFIRMATION_INVALID");
    await updateCartItem(u, { dish_id: "D0001", quantity: 2 });
    expect(await code(placeOrder(u, { confirmation_id: p2.confirmation_id }))).toBe("CART_CHANGED");
    const p3 = await previewOrder(u);
    const order = await placeOrder(u, { confirmation_id: p3.confirmation_id });
    expect(order.status).toBe("PLACED");
    expect(order.delivery_address).toBe(u.address);
    expect((await viewCart(u)).item_count).toBe(0);
    expect(await code(placeOrder(u, { confirmation_id: p3.confirmation_id }))).toBe("CONFIRMATION_USED");
  });

  it("expired confirmation ids are rejected", async () => {
    const u = await mkUser();
    await addToCart(u, { dish_id: "D0002" });
    const p = await previewOrder(u);
    await db.query("UPDATE order_confirmations SET expires_at = now() - interval '1 second' WHERE id = $1", [p.confirmation_id]);
    expect(await code(placeOrder(u, { confirmation_id: p.confirmation_id }))).toBe("CONFIRMATION_EXPIRED");
  });

  it("preview enforces max_total", async () => {
    const u = await mkUser();
    await addToCart(u, { dish_id: "D0001", quantity: 3 });
    expect(await code(previewOrder(u, { max_total: 300 }))).toBe("VALIDATION");
  });

  it("simulator drives PLACED → … → DELIVERED; cancel only early", async () => {
    const u = await mkUser();
    await addToCart(u, { dish_id: "D0003" });
    const o = await placeOrder(u, { confirmation_id: (await previewOrder(u)).confirmation_id });
    const t0 = Date.now();
    const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(t0 + ms);
    at(20_000); await tickSimulator();
    expect((await getOrder(u, o.order_id)).status).toBe("ACCEPTED");
    at(40_000); await tickSimulator();
    expect((await getOrder(u, o.order_id)).status).toBe("PREPARING");
    expect(await code(cancelOrder(u, o.order_id))).toBe("NOT_CANCELLABLE");
    at(60 * 60_000); await tickSimulator();
    const done = await getOrder(u, o.order_id);
    expect(done.status).toBe("DELIVERED");
    expect(done.timeline.map((t) => t.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    vi.restoreAllMocks();
  });

  it("high-value orders need high_value_confirmed", async () => {
    const u = await mkUser({ city: "Pune" });
    const dish = searchRestaurants(u, { query: "paneer biryani" }).restaurants[0].top_dishes[0];
    await addToCart(u, { dish_id: dish.id, quantity: 10 });
    const p = await previewOrder(u);
    expect(p.requires_second_confirmation).toBe(true);
    expect(await code(placeOrder(u, { confirmation_id: p.confirmation_id }))).toBe("HIGH_VALUE_RECONFIRM");
    expect((await placeOrder(u, { confirmation_id: p.confirmation_id, high_value_confirmed: true })).status).toBe("PLACED");
  });
});
