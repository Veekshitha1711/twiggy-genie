export interface Profile {
  id: string; email?: string; name: string; diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[]; budget: number; city: string; address: string;
}
export interface CartItem { dish_id: string; name: string; unit_price: number; quantity: number; line_total: number; veg_type: string; allergens: string[] }
export interface Cart {
  restaurant: { id: string; name: string; cuisine: string; rating: number } | null;
  items: CartItem[]; item_count: number; total: number; eta_minutes: number | null; budget: number; warnings: string[];
}
export interface Order {
  order_id: string; status: string; restaurant: { id: string; name: string }; items: { name: string; quantity: number }[];
  total: number; placed_at: string; eta_minutes?: number; cancellable?: boolean;
}

const TOKEN_KEY = "twiggy.token";
export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
export const setToken = (t: string | null) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ } };

export class ApiError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "ERROR", data.message ?? res.statusText);
  return data as T;
}

export type GenieEvent =
  | { type: "meta"; conversation_id: string; decision: "act" | "clarify"; reason?: string; constraints: any }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; result?: unknown }
  | { type: "guard"; id: string; name: string; message: string }
  | { type: "cart"; cart: Cart }
  | { type: "preview"; preview: any }
  | { type: "order"; order: Order }
  | { type: "done"; text: string; tool_calls: number; llm_calls: number; usage: { prompt_tokens: number; completion_tokens: number }; latency_ms: number }
  | { type: "error"; message: string };

/** POST /api/chat and parse the SSE stream. */
export async function streamChat(body: { message: string; conversation_id?: string }, onEvent: (e: GenieEvent) => void) {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${getToken()}` },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? "ERROR", data.message ?? "Chat failed");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = frame.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
      if (data) onEvent(JSON.parse(data));
    }
  }
}
