import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { db, type Queryable } from "../db/index.js";
import { AppError } from "../errors.js";
import { config } from "../config.js";
import type { User } from "../auth/users.js";
import { checkDish } from "./guardrails.js";
import { getDish, getRestaurant, isOpenNow, publicRestaurant, safetyContext } from "./catalog.js";
import { readCart, type ExtraConstraints } from "./cart.js";
import { travelMinutes } from "./geo.js";

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof STATUSES)[number] | "CANCELLED";
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];

/** In-process pub/sub for live tracking (SSE). Key: user id. */
export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(0);

const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;

/** Re-validates every line against the user's constraints. Called at preview AND at placement. */
function assertCartSafe(user: User, items: { dish_id: string }[], extra?: ExtraConstraints) {
  const ctx = safetyContext(user, extra);
  for (const i of items) {
    const v = checkDish(ctx, getDish(i.dish_id));
    if (!v.safe) throw new AppError("UNSAFE_DISH", `Cart contains ${getDish(i.dish_id).name} which ${v.reasons.join("; ")}. Remove it first.`, { dish_id: i.dish_id });
  }
}

/**
 * preview_order: snapshot the cart and mint a short-lived, single-use confirmation id bound to
 * (user, cart version, total). Any cart change after this invalidates it.
 */
export async function previewOrder(user: User, extra?: ExtraConstraints & { max_total?: number }) {
  return db().tx(async (q) => {
    const cart = await readCart(q, user);
    if (!cart.items.length || !cart.restaurantId) throw new AppError("CART_EMPTY", "The cart is empty. Add dishes before previewing.");
    const r = getRestaurant(cart.restaurantId);
    if (!isOpenNow(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and can't take orders.`);
    assertCartSafe(user, cart.items, extra);
    const total = cart.items.reduce((s, i) => s + i.line_total, 0);
    if (extra?.max_total !== undefined && total > extra.max_total)
      throw new AppError("VALIDATION", `Cart total ₹${total} exceeds the requested max of ₹${extra.max_total}. Adjust the cart first.`, { total });
    const highValue = total > config.rules.highValueThreshold;
    const eta = Math.max(...cart.items.map((i) => i.prep_minutes)) + travelMinutes(r, user);

    // Only the newest preview is valid.
    await q.query("UPDATE order_confirmations SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()", [user.id]);
    const id = newId("cnf");
    const [row] = await q.query<{ expires_at: Date }>(
      `INSERT INTO order_confirmations (id,user_id,cart_version,restaurant_id,total,items,high_value,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' seconds')::interval) RETURNING expires_at`,
      [id, user.id, cart.version, r.id, total, JSON.stringify(cart.items), highValue, String(config.rules.confirmationTtlSeconds)]);

    return {
      confirmation_id: id,
      expires_at: new Date(row.expires_at).toISOString(),
      restaurant: publicRestaurant(r, user),
      items: cart.items.map(({ prep_minutes: _p, ...i }) => i),
      total,
      currency: "INR",
      eta_minutes: eta,
      delivery_address: user.address,
      over_budget: total > user.budget,
      budget: user.budget,
      high_value: highValue,
      requires_second_confirmation: highValue,
      next_step: highValue
        ? `Show this preview. Total ₹${total} is above ₹${config.rules.highValueThreshold}: ask the user to confirm the amount explicitly a second time, then call place_order with this confirmation_id and high_value_confirmed=true.`
        : "Show this preview to the user and wait for an explicit yes. Then call place_order with this confirmation_id.",
    };
  });
}

/** place_order: the ONLY way to create an order. Requires a valid, unexpired, unused confirmation id. */
export async function placeOrder(user: User, input: { confirmation_id: string; high_value_confirmed?: boolean }) {
  const order = await db().tx(async (q) => {
    if (!input.confirmation_id) throw new AppError("CONFIRMATION_REQUIRED", "place_order needs the confirmation_id returned by preview_order.");
    const [c] = await q.query<{ id: string; user_id: string; cart_version: number; restaurant_id: string; total: number; high_value: boolean; expired: boolean; used_at: Date | null }>(
      `SELECT id,user_id,cart_version,restaurant_id,total,high_value,(expires_at <= now()) AS expired,used_at
         FROM order_confirmations WHERE id = $1 FOR UPDATE`, [input.confirmation_id]);
    // Same error for "doesn't exist" and "belongs to someone else": no cross-user oracle.
    if (!c || c.user_id !== user.id) throw new AppError("CONFIRMATION_INVALID", "Unknown confirmation_id. Call preview_order to get a fresh one.");
    if (c.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation_id was already used. Call preview_order again for a new order.");
    if (c.expired) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation_id has expired (or was superseded by a newer preview). Call preview_order again and re-confirm with the user.");

    const cart = await readCart(q, user);
    if (cart.version !== c.cart_version || cart.restaurantId !== c.restaurant_id)
      throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and show the user the new preview.");
    if (c.high_value && input.high_value_confirmed !== true)
      throw new AppError("HIGH_VALUE_RECONFIRM",
        `Total ₹${c.total} is above ₹${config.rules.highValueThreshold}. Ask the user to confirm this amount again, explicitly, then retry with high_value_confirmed=true.`, { total: c.total });

    const r = getRestaurant(c.restaurant_id);
    if (!isOpenNow(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and can't take orders.`);
    assertCartSafe(user, cart.items);

    const prep = Math.max(...cart.items.map((i) => i.prep_minutes));
    const travel = travelMinutes(r, user);
    const s = config.simulator;
    const t0 = Date.now();
    const accepted = t0 + s.acceptAfterS * 1000;
    const preparing = accepted + s.startPrepAfterS * 1000;
    const out = preparing + prep * s.secondsPerMinute * 1000;
    const delivered = out + travel * s.secondsPerMinute * 1000;
    const schedule = { PLACED: t0, ACCEPTED: accepted, PREPARING: preparing, OUT_FOR_DELIVERY: out, DELIVERED: delivered };

    const id = newId("ord");
    await q.query("UPDATE order_confirmations SET used_at = now() WHERE id = $1", [c.id]);
    await q.query(
      `INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,items,total,address,status,eta_minutes,schedule)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PLACED',$8,$9)`,
      [id, user.id, r.id, c.id, JSON.stringify(cart.items.map(({ prep_minutes: _p, ...i }) => i)), c.total, user.address, prep + travel, JSON.stringify(schedule)]);
    await q.query("INSERT INTO order_events (order_id,status) VALUES ($1,'PLACED')", [id]);
    await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    await q.query("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = now() WHERE user_id = $1", [user.id]);
    return id;
  });
  orderEvents.emit(user.id, { order_id: order, status: "PLACED" });
  return getOrder(user, order);
}

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; items: any; total: number; address: string;
  status: OrderStatus; eta_minutes: number; schedule: any; created_at: Date;
}

const parseJson = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);

/** Moves an order forward according to its schedule. Idempotent; used by the ticker and on read. */
async function advance(q: Queryable, o: OrderRow): Promise<OrderStatus> {
  if (o.status === "CANCELLED" || o.status === "DELIVERED") return o.status;
  const schedule = parseJson(o.schedule) as Record<string, number>;
  const now = Date.now();
  let idx = STATUSES.indexOf(o.status as any);
  const reached: OrderStatus[] = [];
  while (idx + 1 < STATUSES.length && schedule[STATUSES[idx + 1]] <= now) reached.push(STATUSES[++idx]);
  if (!reached.length) return o.status;
  const next = reached[reached.length - 1];
  const updated = await q.query("UPDATE orders SET status=$2, updated_at=now() WHERE id=$1 AND status=$3 RETURNING id", [o.id, next, o.status]);
  if (!updated.length) return o.status; // someone else (cancel/ticker) moved it
  for (const st of reached) {
    await q.query("INSERT INTO order_events (order_id,status,at) VALUES ($1,$2,to_timestamp($3/1000.0))", [o.id, st, schedule[st]]);
    orderEvents.emit(o.user_id, { order_id: o.id, status: st });
  }
  return next;
}

export async function tickSimulator() {
  const active = await db().query<OrderRow>("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
  for (const o of active) await advance(db(), o);
}

let timer: NodeJS.Timeout | undefined;
export function startSimulator() {
  timer ??= setInterval(() => tickSimulator().catch((e) => console.error("simulator tick failed", e)), config.simulator.tickMs);
}
export function stopSimulator() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

async function loadOwnOrder(user: User, orderId: string): Promise<OrderRow> {
  const [o] = await db().query<OrderRow>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", [orderId, user.id]);
  if (!o) throw new AppError("NOT_FOUND", `Order ${orderId} not found.`);
  return o;
}

export async function getOrder(user: User, orderId: string) {
  const o = await loadOwnOrder(user, orderId);
  o.status = await advance(db(), o);
  const events = await db().query<{ status: string; at: Date }>("SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY at, id", [o.id]);
  const schedule = parseJson(o.schedule) as Record<string, number>;
  const remainingSimSeconds = o.status === "DELIVERED" || o.status === "CANCELLED" ? 0 : Math.max(0, Math.round((schedule.DELIVERED - Date.now()) / 1000));
  const r = getRestaurant(o.restaurant_id);
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { id: r.id, name: r.name },
    items: parseJson(o.items),
    total: o.total,
    currency: "INR",
    delivery_address: o.address,
    eta_minutes: o.eta_minutes,
    simulated_seconds_to_delivery: remainingSimSeconds,
    cancellable: CANCELLABLE.includes(o.status),
    placed_at: new Date(o.created_at).toISOString(),
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}

export async function cancelOrder(user: User, orderId: string) {
  const o = await loadOwnOrder(user, orderId);
  const status = await advance(db(), o);
  if (!CANCELLABLE.includes(status))
    throw new AppError("NOT_CANCELLABLE", `Order is ${status}; it can only be cancelled before the kitchen starts preparing it (PLACED or ACCEPTED).`);
  const rows = await db().query("UPDATE orders SET status='CANCELLED', updated_at=now() WHERE id=$1 AND status = ANY($2::text[]) RETURNING id", [o.id, CANCELLABLE]);
  if (!rows.length) throw new AppError("NOT_CANCELLABLE", "Order moved past the cancellable stage just now.");
  await db().query("INSERT INTO order_events (order_id,status) VALUES ($1,'CANCELLED')", [o.id]);
  orderEvents.emit(user.id, { order_id: o.id, status: "CANCELLED" });
  return getOrder(user, o.id);
}

export async function listOrders(user: User, limit = 10) {
  const rows = await db().query<OrderRow>("SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2", [user.id, limit]);
  for (const o of rows) o.status = await advance(db(), o);
  return rows.map((o) => ({
    order_id: o.id, status: o.status, restaurant: { id: o.restaurant_id, name: getRestaurant(o.restaurant_id).name },
    items: parseJson(o.items).map((i: any) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity })),
    total: o.total, placed_at: new Date(o.created_at).toISOString(),
  }));
}

/** G2: "your usual" = most frequently ordered (restaurant, dish) pairs that are still safe and open. */
export async function getUsuals(user: User) {
  const rows = await db().query<OrderRow>("SELECT * FROM orders WHERE user_id=$1 AND status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 50", [user.id]);
  const counts = new Map<string, { dish_id: string; times: number; quantity: number }>();
  for (const o of rows) for (const i of parseJson(o.items)) {
    const c = counts.get(i.dish_id) ?? { dish_id: i.dish_id, times: 0, quantity: 0 };
    c.times++; c.quantity = i.quantity;
    counts.set(i.dish_id, c);
  }
  const ctx = safetyContext(user);
  return [...counts.values()].sort((a, b) => b.times - a.times).slice(0, 5).map((c) => {
    const d = getDish(c.dish_id); const r = getRestaurant(d.restaurant_id);
    return { dish_id: d.id, name: d.name, restaurant_id: r.id, restaurant_name: r.name, times_ordered: c.times,
      usual_quantity: c.quantity, price: d.price, still_safe_for_you: checkDish(ctx, d).safe, restaurant_open: isOpenNow(r) };
  });
}
