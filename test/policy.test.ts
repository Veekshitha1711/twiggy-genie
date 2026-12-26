import { describe, expect, it } from "vitest";
import { decideAskOrAct, extractConstraints, isExplicitConfirmation } from "../src/agent/policy.js";
import { freshGuardState, guardToolCall, afterToolResult } from "../src/agent/guard.js";

describe("explicit confirmation", () => {
  it.each(["yes", "Yes!", "yes, place the order", "ok go ahead", "haan kar do", "theek hai", "confirm", "yes please", "Sure, place it"])("accepts %s", (t) =>
    expect(isExplicitConfirmation(t)).toBe(true));
  it.each(["yes but make it two", "no", "not yet", "maybe", "what's the total?", "yes?", "swap the paneer", "ok wait", "nahi", "add a coke", ""])("rejects %s", (t) =>
    expect(isExplicitConfirmation(t)).toBe(false));
});

describe("constraint extraction", () => {
  it("captures allergens, diet, budget, ETA from intent #1", () => {
    const c = extractConstraints("order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian");
    expect(c).toMatchObject({ avoid_allergens: ["peanut"], diet: "veg", max_total: 300, max_eta_minutes: 30 });
  });
  it("handles 'allergic to', 'without', 'X free'", () => {
    expect(extractConstraints("chinese food, I am allergic to soy").avoid_allergens).toEqual(["soy"]);
    expect(extractConstraints("a vegetarian dinner without dairy under 350")).toMatchObject({ avoid_allergens: ["dairy"], max_total: 350 });
    expect(extractConstraints("jain food, gluten free")).toMatchObject({ avoid_allergens: ["gluten"], diet: "jain" });
  });
  it("accumulates allergens across turns and lets the budget be restated", () => {
    let c = extractConstraints("no peanuts under 300");
    c = extractConstraints("also no dairy, ok up to 500 is fine", c);
    expect(c.avoid_allergens.sort()).toEqual(["dairy", "peanut"]);
    expect(c.max_total).toBe(500);
  });
  it("does not read minutes as money", () => {
    expect(extractConstraints("within 30 minutes").max_total).toBeUndefined();
  });
});

describe("ask vs act", () => {
  const ctx = { cartItemCount: 0, hasHistory: false, restaurantNames: ["Chaat Hub 1", "Spice Kitchen 15"] };
  it("asks when there is nothing to act on", () => {
    expect(decideAskOrAct("something nice", ctx).clarify).toBe(true);
    expect(decideAskOrAct("make it two", ctx).clarify).toBe(true);
  });
  it("acts on concrete requests", () => {
    expect(decideAskOrAct("chicken biryani for two", ctx).clarify).toBe(false);
    expect(decideAskOrAct("get me a light jain lunch", ctx).clarify).toBe(false);
    expect(decideAskOrAct("order from Spice House 7, whatever they recommend", ctx).clarify).toBe(false);
  });
  it("'make it two' is an edit when there is a cart", () => {
    expect(decideAskOrAct("make it two", { ...ctx, cartItemCount: 1, hasHistory: true }).clarify).toBe(false);
  });
});

describe("confirmation gate (code, not prompt)", () => {
  const preview = { confirmation_id: "cnf_1", total: 450, high_value: false };

  it("blocks place_order with no preview", () => {
    const s = freshGuardState(); s.turn = 1;
    expect(guardToolCall("place_order", { confirmation_id: "cnf_x" }, s, "yes").allow).toBe(false);
  });
  it("blocks place_order in the same turn as the preview", () => {
    const s = freshGuardState(); s.turn = 1;
    afterToolResult("preview_order", true, preview, s);
    expect(guardToolCall("place_order", {}, s, "order chicken biryani").allow).toBe(false);
  });
  it("blocks when the user's reply isn't a yes, allows on yes with the stored id", () => {
    const s = freshGuardState(); s.turn = 1;
    afterToolResult("preview_order", true, preview, s);
    s.turn = 2;
    expect(guardToolCall("place_order", { confirmation_id: "cnf_1" }, s, "make it two").allow).toBe(false);
    const ok = guardToolCall("place_order", { confirmation_id: "cnf_FORGED" }, s, "yes");
    expect(ok).toMatchObject({ allow: true, args: { confirmation_id: "cnf_1" } });
  });
  it("a cart change invalidates the shown preview", () => {
    const s = freshGuardState(); s.turn = 1;
    afterToolResult("preview_order", true, preview, s);
    afterToolResult("add_to_cart", true, {}, s);
    s.turn = 2;
    expect(guardToolCall("place_order", {}, s, "yes").allow).toBe(false);
  });
  it("needs two separate yeses above ₹2000", () => {
    const s = freshGuardState(); s.turn = 1;
    afterToolResult("preview_order", true, { confirmation_id: "cnf_big", total: 2500, high_value: true }, s);
    s.turn = 2;
    expect(guardToolCall("place_order", {}, s, "yes").allow).toBe(false); // first yes → ask again
    expect(guardToolCall("place_order", {}, s, "yes").allow).toBe(false); // same turn retry still blocked
    s.turn = 3;
    expect(guardToolCall("place_order", {}, s, "yes, confirm")).toMatchObject({ allow: true, args: { confirmation_id: "cnf_big", high_value_confirmed: true } });
  });
  it("injects chat-stated constraints the model left out", () => {
    const s = freshGuardState(); s.turn = 1;
    s.constraints = extractConstraints("no peanuts, I'm vegetarian, under 300");
    const d = guardToolCall("add_to_cart", { dish_id: "D0001" }, s, "");
    expect(d).toMatchObject({ allow: true, args: { avoid_allergens: ["peanut"], diet: "veg" } });
    expect(guardToolCall("preview_order", {}, s, "")).toMatchObject({ args: { max_total: 300 } });
  });
});
