import { db, type Queryable } from "../db/index.js";
import { AppError } from "../errors.js";
import { config } from "../config.js";
import type { User } from "../auth/users.js";
import { checkDish, type Diet } from "./guardrails.js";
import { getDish, getRestaurant, isOpenNow, publicRestaurant, safetyContext } from "./catalog.js";
import { travelMinutes } from "./geo.js";

export interface ExtraConstraints { diet?: Diet; avoid_allergens?: string[] }

async function ensureCart(q: Queryable, userId: string) {
  await q.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
  const [cart] = await q.query<{ restaurant_id: string | null; version: number }>(
    "SELECT restaurant_id, version FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
  return cart;
}

async function bump(q: Queryable, userId: string, restaurantId: string | null) {
  await q.query("UPDATE carts SET restaurant_id = $2, version = version + 1, updated_at = now() WHERE user_id = $1", [userId, restaurantId]);
}

function assertSafe(user: User, dishId: string, extra?: ExtraConstraints) {
  const d = getDish(dishId);
  const verdict = checkDish(safetyContext(user, extra), d);
  if (!verdict.safe) {
    throw new AppError("UNSAFE_DISH",
      `Refused: ${d.name} (${d.id}) ${verdict.reasons.join("; ")}. It conflicts with the user's dietary profile/allergies and cannot be added. Suggest a safe alternative instead.`,
      { dish_id: d.id, reasons: verdict.reasons });
  }
  return d;
}

export async function addToCart(user: User, input: { dish_id: string; quantity?: number; replace_cart?: boolean } & ExtraConstraints) {
  const qty = input.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1 || qty > config.rules.maxQuantityPerItem)
    throw new AppError("VALIDATION", `Quantity must be between 1 and ${config.rules.maxQuantityPerItem}.`);
  const dish = assertSafe(user, input.dish_id, input);
  const r = getRestaurant(dish.restaurant_id);
  if (r.city !== user.city) throw new AppError("VALIDATION", `${r.name} is in ${r.city}; it doesn't deliver to ${user.city}.`);
  if (!isOpenNow(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed right now and can't take orders. Pick another restaurant.`);

  await db().tx(async (q) => {
    const cart = await ensureCart(q, user.id);
    const [{ n }] = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM cart_items WHERE user_id = $1", [user.id]);
    if (n > 0 && cart.restaurant_id && cart.restaurant_id !== r.id) {
      if (!input.replace_cart) {
        throw new AppError("CART_OTHER_RESTAURANT",
          `Your cart has items from ${getRestaurant(cart.restaurant_id).name}. A cart can hold one restaurant; ask the user, then retry with replace_cart=true to start a new cart.`);
      }
      await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    }
    const [existing] = await q.query<{ quantity: number }>("SELECT quantity FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dish.id]);
    const newQty = (existing?.quantity ?? 0) + qty;
    if (newQty > config.rules.maxQuantityPerItem) throw new AppError("VALIDATION", `Max ${config.rules.maxQuantityPerItem} of one dish per order.`);
    await q.query(
      `INSERT INTO cart_items (user_id,dish_id,quantity) VALUES ($1,$2,$3)
       ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`, [user.id, dish.id, newQty]);
    await bump(q, user.id, r.id);
  });
  return viewCart(user);
}

/** Set an item's quantity; 0 removes it. Used for "make it two" / swaps. */
export async function updateCartItem(user: User, input: { dish_id: string; quantity: number }) {
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > config.rules.maxQuantityPerItem)
    throw new AppError("VALIDATION", `Quantity must be between 0 and ${config.rules.maxQuantityPerItem}.`);
  const dishId = input.dish_id.toUpperCase();
  await db().tx(async (q) => {
    const cart = await ensureCart(q, user.id);
    const [existing] = await q.query("SELECT 1 FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dishId]);
    if (!existing) throw new AppError("NOT_FOUND", `${dishId} is not in the cart. Use add_to_cart to add it.`);
    if (input.quantity === 0) await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dishId]);
    else await q.query("UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2", [user.id, dishId, input.quantity]);
    const [{ n }] = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM cart_items WHERE user_id = $1", [user.id]);
    await bump(q, user.id, n ? cart.restaurant_id : null);
  });
  return viewCart(user);
}

export async function clearCart(user: User) {
  await db().tx(async (q) => {
    await ensureCart(q, user.id);
    await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    await bump(q, user.id, null);
  });
  return viewCart(user);
}

export interface CartLine { dish_id: string; name: string; unit_price: number; quantity: number; line_total: number; prep_minutes: number; veg_type: string; allergens: string[] }

export async function readCart(q: Queryable, user: User) {
  const [cart] = await q.query<{ restaurant_id: string | null; version: number }>(
    "SELECT restaurant_id, version FROM carts WHERE user_id = $1", [user.id]);
  const rows = await q.query<{ dish_id: string; quantity: number }>(
    "SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY dish_id", [user.id]);
  const items: CartLine[] = rows.map((r) => {
    const d = getDish(r.dish_id);
    return { dish_id: d.id, name: d.name, unit_price: d.price, quantity: r.quantity, line_total: d.price * r.quantity,
      prep_minutes: d.prep_minutes, veg_type: d.veg_type, allergens: d.allergens };
  });
  const restaurantId = items.length ? cart?.restaurant_id ?? getDish(items[0].dish_id).restaurant_id : null;
  return { version: cart?.version ?? 0, restaurantId, items };
}

export async function viewCart(user: User) {
  const { version, restaurantId, items } = await readCart(db(), user);
  const total = items.reduce((s, i) => s + i.line_total, 0);
  const r = restaurantId ? getRestaurant(restaurantId) : null;
  const eta = r && items.length ? Math.max(...items.map((i) => i.prep_minutes)) + travelMinutes(r, user) : null;
  const warnings: string[] = [];
  if (total > user.budget) warnings.push(`Total ₹${total} is above the user's default budget of ₹${user.budget}.`);
  if (total > config.rules.highValueThreshold) warnings.push(`Total is above ₹${config.rules.highValueThreshold}: the order needs an explicit second confirmation.`);
  if (r && !isOpenNow(r)) warnings.push(`${r.name} is closed now; this cart can't be ordered.`);
  return {
    restaurant: r ? publicRestaurant(r, user) : null,
    items: items.map(({ prep_minutes: _p, ...i }) => i),
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    total,
    currency: "INR",
    eta_minutes: eta,
    budget: user.budget,
    cart_version: version,
    warnings,
  };
}
