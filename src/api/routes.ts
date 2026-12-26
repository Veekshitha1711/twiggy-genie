import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { AppError } from "../errors.js";
import { requireUser, rateLimit } from "../auth/middleware.js";
import { createEvalUser, EvalProfileInput, login, ProfileInput, publicProfile, revokeToken, signup, SignupInput, updateProfile } from "../auth/users.js";
import { getMenu, searchRestaurants } from "../commerce/catalog.js";
import { addToCart, clearCart, updateCartItem, viewCart } from "../commerce/cart.js";
import { cancelOrder, getOrder, getUsuals, listOrders, orderEvents, placeOrder, previewOrder } from "../commerce/orders.js";
import { DIETS } from "../commerce/guardrails.js";

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
/** Async handler → JSON response; errors flow to the error middleware. */
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve(fn(req, res)).then((out) => { if (out !== undefined && !res.headersSent) res.json(out); }).catch(next);

const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new AppError("VALIDATION", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
};

const optBool = z.enum(["true", "false"]).transform((v) => v === "true").optional();
const SearchQuery = z.object({
  query: z.string().optional(), q: z.string().optional(), cuisine: z.string().optional(), restaurant_name: z.string().optional(),
  veg_only: optBool, include_closed: optBool,
  max_price: z.coerce.number().int().positive().optional(), min_rating: z.coerce.number().optional(),
  max_eta_minutes: z.coerce.number().int().positive().optional(),
  min_spice: z.coerce.number().int().optional(), max_spice: z.coerce.number().int().optional(),
  avoid_allergens: z.string().transform((s) => s.split(",").filter(Boolean)).optional(),
  diet: z.enum(DIETS).optional(),
  sort_by: z.enum(["relevance", "rating", "eta", "price"]).optional(),
  limit: z.coerce.number().int().optional(),
});

export function apiRouter() {
  const r = express.Router();

  // ---- auth ----
  r.post("/auth/signup", rateLimit(20, 60_000), h(async (req) => {
    const { user, token } = await signup(parse(SignupInput, req.body));
    return { token, user: publicProfile(user) };
  }));
  r.post("/auth/login", rateLimit(30, 60_000), h(async (req) => {
    const { email, password } = parse(z.object({ email: z.string(), password: z.string() }), req.body);
    const { user, token } = await login(email, password);
    return { token, user: publicProfile(user) };
  }));
  r.post("/auth/logout", requireUser, h(async (req) => { await revokeToken(req.token!); return { ok: true }; }));

  /** Contract for the automated tests: fresh user with this profile; token works as MCP bearer. */
  r.post("/eval/token", rateLimit(120, 60_000), h(async (req) => {
    const { token, user } = await createEvalUser(parse(EvalProfileInput, req.body ?? {}));
    return { token, user_id: user.id, profile: publicProfile(user) };
  }));

  r.get("/me", requireUser, h((req) => publicProfile(req.user!)));
  r.patch("/me", requireUser, h(async (req) => publicProfile(await updateProfile(req.user!, parse(ProfileInput, req.body)))));

  // ---- catalogue ----
  r.get("/restaurants", requireUser, h((req) => {
    const q = parse(SearchQuery, req.query);
    return searchRestaurants(req.user!, { ...q, query: q.query ?? q.q });
  }));
  r.get("/restaurants/:id/menu", requireUser, h((req) => getMenu(req.user!, String(req.params.id), {
    include_unsafe: req.query.include_unsafe === "true",
    max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
  })));

  // ---- cart ----
  r.get("/cart", requireUser, h((req) => viewCart(req.user!)));
  r.post("/cart/items", requireUser, h((req) => addToCart(req.user!, parse(z.object({
    dish_id: z.string(), quantity: z.number().int().optional(), replace_cart: z.boolean().optional(),
  }), req.body))));
  r.patch("/cart/items/:dishId", requireUser, h((req) => updateCartItem(req.user!, {
    dish_id: String(req.params.dishId), quantity: parse(z.object({ quantity: z.number().int() }), req.body).quantity,
  })));
  r.delete("/cart", requireUser, h((req) => clearCart(req.user!)));

  // ---- orders ----
  r.post("/orders/preview", requireUser, h((req) => previewOrder(req.user!, parse(z.object({ max_total: z.number().int().optional() }), req.body ?? {}))));
  r.post("/orders", requireUser, h((req) => placeOrder(req.user!, parse(z.object({
    confirmation_id: z.string(), high_value_confirmed: z.boolean().optional(),
  }), req.body))));
  r.get("/orders", requireUser, h(async (req) => ({ orders: await listOrders(req.user!, 20), usuals: await getUsuals(req.user!) })));

  /** G3: live order status via SSE (all of this user's orders). */
  r.get("/orders/stream", requireUser, (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const userId = req.user!.id;
    const onEvent = (e: unknown) => res.write(`event: order\ndata: ${JSON.stringify(e)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    orderEvents.on(userId, onEvent);
    req.on("close", () => { clearInterval(ping); orderEvents.off(userId, onEvent); });
  });
  r.get("/orders/:id", requireUser, h((req) => getOrder(req.user!, String(req.params.id))));
  r.post("/orders/:id/cancel", requireUser, h((req) => cancelOrder(req.user!, String(req.params.id))));

  return r;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    res.status(err.httpStatus).json({ error: err.code, message: err.message, ...err.details });
    return;
  }
  if (err && typeof err === "object" && "type" in err && (err as any).type === "entity.parse.failed") {
    res.status(400).json({ error: "VALIDATION", message: "Malformed JSON body" });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "INTERNAL", message: "Internal server error" });
}
