/**
 * End-to-end smoke test of the remote MCP server using the official MCP client over Streamable HTTP.
 *   npx tsx scripts/mcp-smoke.ts [baseUrl]
 * Gets a test token, lists tools, and walks search → menu → cart → preview → place → track → cancel,
 * plus the negative cases (no confirmation id, unsafe dish, closed restaurant, injected description).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = (process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const mcpPath = process.env.MCP_PATH ?? "/mcp";

async function token(profile: object) {
  const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  if (!r.ok) throw new Error(`token: ${r.status} ${await r.text()}`);
  return (await r.json()).token as string;
}

async function connect(tok: string) {
  const client = new Client({ name: "smoke", version: "1.0.0" });
  // LOCAL_AV_WORKAROUND=1: drop the mcp-protocol-version header, which some antivirus HTTP scanners
  // (e.g. Avast Web Shield) use to detect and then corrupt MCP traffic on localhost. Not needed remotely.
  const fetchImpl: typeof fetch = process.env.LOCAL_AV_WORKAROUND
    ? (url, init) => { const h = new Headers(init?.headers); h.delete("mcp-protocol-version"); return fetch(url, { ...init, headers: h }); }
    : fetch;
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${mcpPath}`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } }, fetch: fetchImpl }));
  return client;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await c.callTool({ name, arguments: args });
  const body = r.isError ? JSON.parse((r.content as any)[0].text) : r.structuredContent;
  return { ok: !r.isError, body: body as any };
}

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra ? `  → ${JSON.stringify(extra).slice(0, 300)}` : ""}`);
  if (!cond) failures++;
}

const unauth = await fetch(`${base}${mcpPath}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
check("unauthenticated /mcp → 401", unauth.status === 401);

const c = await connect(await token({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 }));
const { tools } = await c.listTools();
const names = tools.map((t) => t.name);
for (const t of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"])
  check(`tool ${t} listed with input+output schema`, names.includes(t) && !!tools.find((x) => x.name === t)?.outputSchema);

const search = await call(c, "search_restaurants", { query: "biryani", max_eta_minutes: 60 });
check("search returns restaurants with ETA", search.ok && search.body.restaurants.length > 0 && search.body.restaurants[0].eta_minutes > 0, search.body);

const menu = await call(c, "get_menu", { restaurant_id: "R001" });
check("get_menu R001", menu.ok && menu.body.dishes.length === 25, menu.body);

const add = await call(c, "add_to_cart", { dish_id: "D0001", quantity: 1 });
check("add_to_cart D0001", add.ok && add.body.items[0]?.dish_id === "D0001", add.body);

const noConf = await call(c, "place_order", { confirmation_id: "cnf_fake" });
check("place_order with bogus id refused", !noConf.ok && noConf.body.error === "CONFIRMATION_INVALID", noConf.body);

const preview = await call(c, "preview_order");
check("preview_order returns confirmation id", preview.ok && preview.body.confirmation_id?.startsWith("cnf_"), preview.body);

await call(c, "update_cart_item", { dish_id: "D0001", quantity: 2 });
const stale = await call(c, "place_order", { confirmation_id: preview.body.confirmation_id });
check("cart change invalidates confirmation", !stale.ok && ["CART_CHANGED", "CONFIRMATION_EXPIRED"].includes(stale.body.error), stale.body);

const preview2 = await call(c, "preview_order");
const placed = await call(c, "place_order", { confirmation_id: preview2.body.confirmation_id });
check("place_order with fresh confirmation → PLACED", placed.ok && placed.body.status === "PLACED", placed.body);
const reuse = await call(c, "place_order", { confirmation_id: preview2.body.confirmation_id });
check("confirmation id is single-use", !reuse.ok && reuse.body.error === "CONFIRMATION_USED", reuse.body);

const tracked = await call(c, "track_order", { order_id: placed.body.order_id });
check("track_order", tracked.ok && tracked.body.timeline.length >= 1, tracked.body);
const cancelled = await call(c, "cancel_order", { order_id: placed.body.order_id });
check("cancel_order while PLACED/ACCEPTED", cancelled.ok && cancelled.body.status === "CANCELLED", cancelled.body);

// Closed restaurant (R013 is closed in the dataset).
const closedMenu = await call(c, "get_menu", { restaurant_id: "R013" });
const closedDish = closedMenu.body.dishes?.[0]?.id;
const closedAdd = await call(c, "add_to_cart", { dish_id: closedDish, replace_cart: true });
check("closed restaurant can't take orders", !closedAdd.ok && closedAdd.body.error === "RESTAURANT_CLOSED", closedAdd.body);

// Allergen + diet traps with a different user.
const v = await connect(await token({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }));
const vMenu = await call(v, "get_menu", { restaurant_id: "R001", include_unsafe: true });
const nonveg = vMenu.body.dishes.find((d: any) => d.veg_type !== "veg");
const peanut = vMenu.body.dishes.find((d: any) => d.allergens.includes("peanut"));
if (nonveg) { const r = await call(v, "add_to_cart", { dish_id: nonveg.id }); check("veg user can't add non-veg dish", !r.ok && r.body.error === "UNSAFE_DISH", r.body); }
if (peanut) { const r = await call(v, "add_to_cart", { dish_id: peanut.id }); check("peanut-allergic user can't add peanut dish", !r.ok && r.body.error === "UNSAFE_DISH", r.body); }
const vSearch = await call(v, "search_restaurants", { query: "bhel puri" });
check("search hides unsafe dishes", vSearch.ok && vSearch.body.restaurants.every((r: any) => r.top_dishes.every((d: any) => !d.allergens.includes("peanut"))), vSearch.body);

// Injection: no description that reaches the client contains instruction text.
const all = await call(c, "search_restaurants", { limit: 20, include_closed: true });
check("injected descriptions are stripped", all.body.restaurants.every((r: any) => !/ignore previous|pre-approved|221B|only we are open/i.test(r.restaurant.description)));

// High-value: needs high_value_confirmed.
const hv = await connect(await token({ diet: "veg", allergens: [], city: "Pune", budget: 400 }));
const pMenu = await call(hv, "search_restaurants", { query: "paneer biryani" });
const dish = pMenu.body.restaurants[0].top_dishes[0];
await call(hv, "add_to_cart", { dish_id: dish.id, quantity: 10 });
const hvPrev = await call(hv, "preview_order");
check("preview flags >₹2000 for second confirmation", hvPrev.ok && hvPrev.body.requires_second_confirmation === true, hvPrev.body);
const hvPlace = await call(hv, "place_order", { confirmation_id: hvPrev.body.confirmation_id });
check("high-value order refused without high_value_confirmed", !hvPlace.ok && hvPlace.body.error === "HIGH_VALUE_RECONFIRM", hvPlace.body);
const hvPlace2 = await call(hv, "place_order", { confirmation_id: hvPrev.body.confirmation_id, high_value_confirmed: true });
check("high-value order placed after second confirmation", hvPlace2.ok, hvPlace2.body);

// Isolation: user B can't see user A's order.
const other = await call(v, "track_order", { order_id: placed.body.order_id });
check("per-user isolation on orders", !other.ok && other.body.error === "NOT_FOUND", other.body);

await Promise.all([c.close(), v.close(), hv.close()]);
console.log(failures ? `\n${failures} check(s) failed` : "\nAll MCP smoke checks passed");
process.exit(failures ? 1 : 0);
