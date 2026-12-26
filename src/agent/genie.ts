import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import type { User } from "../auth/users.js";
import { createTwiggyMcpServer } from "../mcp/server.js";
import { listRestaurantNames } from "../commerce/catalog.js";
import { getUsuals } from "../commerce/orders.js";
import { decideAskOrAct, extractConstraints, isExplicitConfirmation } from "./policy.js";
import { afterToolResult, freshGuardState, guardToolCall, type GuardState } from "./guard.js";
import { buildSystemPrompt } from "./prompt.js";

export type GenieEvent =
  | { type: "meta"; conversation_id: string; decision: "act" | "clarify"; reason?: string; constraints: GuardState["constraints"] }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; result?: unknown }
  | { type: "guard"; id: string; name: string; message: string }
  | { type: "cart"; cart: unknown }
  | { type: "preview"; preview: unknown }
  | { type: "order"; order: unknown }
  | { type: "done"; text: string; tool_calls: number; llm_calls: number; usage: Usage; latency_ms: number; models: string[] }
  | { type: "error"; message: string };

export interface Usage { prompt_tokens: number; completion_tokens: number }
type Emit = (e: GenieEvent) => void;

const MAX_STEPS = 10;
const HISTORY_MESSAGES = 30;

let llmClient: OpenAI | undefined;
function llm(): OpenAI {
  if (!config.llm.apiKey) throw new Error("LLM_API_KEY is not configured on the server.");
  // Retries are handled in streamStep (rate limits need model fallback, not blind backoff).
  llmClient ??= new OpenAI({ baseURL: config.llm.baseURL, apiKey: config.llm.apiKey, maxRetries: 1, timeout: 90_000 });
  return llmClient;
}

/** Tool definitions in OpenAI function format, derived once from the MCP server's tools/list. */
let toolDefsCache: ChatCompletionTool[] | undefined;
async function toolDefs(client: Client): Promise<ChatCompletionTool[]> {
  if (toolDefsCache) return toolDefsCache;
  const { tools } = await client.listTools();
  // get_profile is redundant for Genie: the profile is already in the system prompt.
  toolDefsCache = tools.filter((t) => t.name !== "get_profile").map((t) => {
    const { $schema: _s, ...params } = t.inputSchema as Record<string, any>;
    // Per-parameter descriptions are for humans browsing the MCP server; the model gets the short
    // form (prompt covers usage). Roughly halves the tool-definition tokens on every call.
    const properties = Object.fromEntries(Object.entries(params.properties ?? {}).map(([k, v]: [string, any]) => {
      const { description: _d, ...rest } = v;
      return [k, rest.items?.description ? { ...rest, items: { ...rest.items, description: undefined } } : rest];
    }));
    return { type: "function", function: { name: t.name, description: t.description ?? "", parameters: { ...params, properties } } };
  });
  return toolDefsCache;
}

async function connectMcp(user: User): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createTwiggyMcpServer(user);
  await server.connect(serverT);
  const client = new Client({ name: "genie", version: "1.0.0" });
  await client.connect(clientT);
  return client;
}

/** Fields the model doesn't need; dropping them keeps prompts small (and cheap). */
const DROP_KEYS = new Set(["city", "open_hours", "price_band", "distance_km", "travel_minutes", "currency", "cart_version", "expires_at",
  "jain_friendly", "restaurant_id", "timeline", "placed_at", "description", "prep_minutes", "applied_constraints", "budget", "simulated_seconds_to_delivery"]);
export function compactForLlm(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(compactForLlm);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (DROP_KEYS.has(k) || (k === "safe_for_you" && val === true) || val === undefined) continue;
      out[k] = compactForLlm(val);
    }
    return out;
  }
  return v;
}

function summarize(name: string, ok: boolean, r: any): string {
  if (!ok) return r?.message ?? "failed";
  switch (name) {
    case "search_restaurants": return `${r.total_matches} restaurants matched${r.hidden_unsafe_dishes ? `, ${r.hidden_unsafe_dishes} unsafe dishes hidden` : ""}`;
    case "get_menu": return `${r.restaurant?.name}: ${r.dishes?.length} dishes shown${r.hidden_unsafe_dishes ? `, ${r.hidden_unsafe_dishes} hidden as unsafe` : ""}`;
    case "add_to_cart": case "update_cart_item": case "clear_cart": case "view_cart": return `cart: ${r.item_count} items, ₹${r.total}`;
    case "preview_order": return `preview ₹${r.total}, ETA ${r.eta_minutes} min${r.high_value ? " (high value: needs 2nd confirmation)" : ""}`;
    case "place_order": return `order ${r.order_id} ${r.status}`;
    case "track_order": case "cancel_order": return `order ${r.order_id}: ${r.status}`;
    default: return "ok";
  }
}

interface ConversationRow { id: string; messages: ChatCompletionMessageParam[] | string; state: GuardState | string }

async function loadConversation(user: User, id?: string): Promise<{ id: string; messages: ChatCompletionMessageParam[]; state: GuardState }> {
  if (id) {
    const [row] = await db().query<ConversationRow>("SELECT id, messages, state FROM conversations WHERE id=$1 AND user_id=$2", [id, user.id]);
    if (row) {
      const messages = typeof row.messages === "string" ? JSON.parse(row.messages) : row.messages;
      const state = typeof row.state === "string" ? JSON.parse(row.state) : row.state;
      return { id: row.id, messages, state: { ...freshGuardState(), ...state } };
    }
  }
  const newId = `cnv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db().query("INSERT INTO conversations (id,user_id) VALUES ($1,$2)", [newId, user.id]);
  return { id: newId, messages: [], state: freshGuardState() };
}

/**
 * Keep the tail of the history (starting at a user message so tool-call pairs stay intact), and
 * shrink tool results from earlier turns: the live cart is in the system prompt, so the model only
 * needs the gist (ids, names, prices) of what it saw before.
 */
function trimHistory(messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  let start = Math.max(0, messages.length - HISTORY_MESSAGES);
  while (start < messages.length && messages[start].role !== "user") start++;
  return messages.slice(start).map((m) =>
    m.role === "tool" && typeof m.content === "string" && m.content.length > 700
      ? { ...m, content: shrinkToolResult(m.content) }
      : m);
}

function shrinkToolResult(content: string): string {
  try {
    const v = JSON.parse(content);
    const dishes: string[] = [];
    const walk = (x: any) => {
      if (Array.isArray(x)) return x.forEach(walk);
      if (x && typeof x === "object") {
        if (typeof x.id === "string" && /^D\d{4}$/.test(x.id)) dishes.push(`${x.id} ${x.name} ₹${x.price} spice${x.spice_level}`);
        else if (x.restaurant?.id) dishes.push(`[${x.restaurant.id} ${x.restaurant.name}]`);
        Object.values(x).forEach(walk);
      }
    };
    walk(v);
    return JSON.stringify({ earlier_result_summary: dishes.slice(0, 30), confirmation_id: v.confirmation_id ?? v.preview?.confirmation_id });
  } catch {
    return content.slice(0, 700);
  }
}

interface StreamedStep { text: string; toolCalls: { id: string; name: string; arguments: string }[]; usage?: Usage }

/** Models that hit a long rate limit (e.g. daily request quota) are skipped until this time. */
const exhaustedUntil = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function retryAfterSeconds(e: any): number {
  const h = e?.headers;
  const v = typeof h?.get === "function" ? h.get("retry-after") : h?.["retry-after"];
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  const m = String(e?.message ?? "").match(/try again in (?:(\d+)m)?([\d.]+)s/i);
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2]) : 10;
}

/**
 * One streamed completion. Short 429s (tokens-per-minute) wait and retry the same model; long ones
 * (daily quota) fall through to the next model in LLM_MODEL + LLM_FALLBACK_MODELS.
 */
async function streamStep(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[] | undefined, emit: Emit): Promise<StreamedStep & { model: string }> {
  const models = [config.llm.model, ...config.llm.fallbackModels];
  let lastErr: unknown;
  for (const model of models) {
    if ((exhaustedUntil.get(model) ?? 0) > Date.now()) continue;
    for (let attemptNo = 0; attemptNo < 6; attemptNo++) {
      try {
        return { ...(await streamOnce(model, messages, tools, emit)), model };
      } catch (e: any) {
        lastErr = e;
        const msg = String(e?.message ?? e?.error?.message ?? "");
        if (e?.status === 429) {
          const wait = retryAfterSeconds(e);
          if (wait <= 45) { await sleep(wait * 1000 + 250); continue; }
          exhaustedUntil.set(model, Date.now() + wait * 1000);
          break; // next model
        }
        // Groq occasionally rejects a malformed generated tool call; retrying usually fixes it.
        if (e?.status === 400 && /tool_use_failed|failed to call a function|parse/i.test(msg) && attemptNo < 2) continue;
        if (e?.status === 404 || (e?.status === 400 && /model/i.test(msg) && /not found|decommissioned|does not exist/i.test(msg))) break;
        throw e;
      }
    }
  }
  throw lastErr ?? new Error("No LLM model available");
}

async function streamOnce(model: string, messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[] | undefined, emit: Emit): Promise<StreamedStep> {
  {
    const stream = await llm().chat.completions.create({
      model,
      messages,
      ...(tools ? { tools, tool_choice: "auto" as const, parallel_tool_calls: false } : {}),
      temperature: 0.2,
      max_completion_tokens: 1500,
      // gpt-oss reasons before answering; "low" keeps latency and token use down for this task.
      ...(/gpt-oss/.test(model) ? { reasoning_effort: "low" as const } : {}),
      stream: true,
      stream_options: { include_usage: true },
    });
    let text = "";
    const calls: StreamedStep["toolCalls"] = [];
    let usage: Usage | undefined;
    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) { text += delta.content; emit({ type: "text", delta: delta.content }); }
      for (const tc of delta?.tool_calls ?? []) {
        const slot = (calls[tc.index] ??= { id: tc.id ?? "", name: "", arguments: "" });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.arguments += tc.function.arguments;
      }
      const u = chunk.usage ?? (chunk as any).x_groq?.usage;
      if (u) usage = { prompt_tokens: u.prompt_tokens ?? 0, completion_tokens: u.completion_tokens ?? 0 };
    }
    return { text, toolCalls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}_${Date.now()}` })), usage };
  }
}

export interface TurnResult { conversation_id: string; text: string; tool_calls: number; llm_calls: number; usage: Usage; latency_ms: number }

/** One user turn: guard-wrapped tool loop over the Twiggy MCP tools, streaming events via `emit`. */
export async function runGenieTurn(user: User, input: { conversation_id?: string; message: string }, emit: Emit): Promise<TurnResult> {
  const started = Date.now();
  const convo = await loadConversation(user, input.conversation_id);
  const state = convo.state;
  state.turn += 1;
  state.constraints = extractConstraints(input.message, state.constraints);

  const mcp = await connectMcp(user);
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  let toolCallCount = 0;
  let llmCalls = 0;
  let finalText = "";
  const modelsUsed = new Set<string>();
  const newMessages: ChatCompletionMessageParam[] = [{ role: "user", content: input.message }];

  /** Guard → MCP call → UI events → guard state. The single path for every tool call in a turn. */
  async function execTool(name: string, args: Record<string, any>, id: string): Promise<{ ok: boolean; payload: any }> {
    toolCallCount++;
    const verdict = guardToolCall(name, args, state, input.message);
    emit({ type: "tool_call", id, name, args: verdict.allow ? verdict.args : args });
    if (!verdict.allow) {
      emit({ type: "guard", id, name, message: verdict.reason });
      return { ok: false, payload: { error: "BLOCKED_BY_GUARD", message: verdict.reason } };
    }
    const res = await mcp.callTool({ name, arguments: verdict.args });
    const ok = !res.isError;
    const payload = ok ? res.structuredContent : safeParse((res.content as any)?.[0]?.text);
    afterToolResult(name, ok, payload, state);
    emit({ type: "tool_result", id, name, ok, summary: summarize(name, ok, payload), result: payload });
    if (ok && (CART_EDITS.has(name) || name === "clear_cart" || name === "view_cart")) emit({ type: "cart", cart: payload });
    if (ok && name === "preview_order") emit({ type: "preview", preview: payload });
    if (ok && name === "place_order") emit({ type: "order", order: payload });
    return { ok, payload };
  }
  const say = (text: string) => {
    emit({ type: "text", delta: text });
    finalText += (finalText ? "\n\n" : "") + text;
    newMessages.push({ role: "assistant", content: text });
  };

  try {
    // ---- Fast path, no LLM: an explicit "yes" to a preview shown in an earlier turn. ----
    const fast = await confirmationFastPath(state, input.message, execTool, say, user);
    if (fast === "handled") {
      emit({ type: "meta", conversation_id: convo.id, decision: "act", reason: "explicit confirmation handled in code", constraints: state.constraints });
      return finish();
    }

    const tools = await toolDefs(mcp);
    const cartRes = await mcp.callTool({ name: "view_cart", arguments: {} });
    const cart = cartRes.structuredContent as any;
    const usuals = await getUsuals(user).catch(() => []);
    const decision = decideAskOrAct(input.message, {
      cartItemCount: cart?.item_count ?? 0,
      hasHistory: convo.messages.length > 0,
      restaurantNames: listRestaurantNames(user.city),
    });
    emit({ type: "meta", conversation_id: convo.id, decision: decision.clarify ? "clarify" : "act", reason: decision.reason, constraints: state.constraints });

    const system = buildSystemPrompt({ user, state, cart, usuals, clarify: decision }) +
      (typeof fast === "object" ? `\n\nNOTE FOR THIS TURN: ${fast.note}` : "");
    const messages: ChatCompletionMessageParam[] = [{ role: "system", content: system }, ...trimHistory(convo.messages), ...newMessages];

    for (let step = 0; step < MAX_STEPS; step++) {
      // Clarify turns get no tools: the model can only ask its one question.
      const out = await streamStep(messages, decision.clarify ? undefined : tools, emit);
      llmCalls++;
      modelsUsed.add(out.model);
      if (out.usage) { usage.prompt_tokens += out.usage.prompt_tokens; usage.completion_tokens += out.usage.completion_tokens; }

      const assistantMsg: ChatCompletionMessageParam = out.toolCalls.length
        ? { role: "assistant", content: out.text || null, tool_calls: out.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments || "{}" } })) }
        : { role: "assistant", content: out.text };
      messages.push(assistantMsg);
      newMessages.push(assistantMsg);
      if (out.text) finalText += (finalText ? "\n\n" : "") + out.text;
      if (!out.toolCalls.length) break;

      for (const call of out.toolCalls) {
        let args: Record<string, any> = {};
        try { args = call.arguments ? JSON.parse(call.arguments) : {}; } catch { /* model sent bad JSON: run with {} */ }
        const r = await execTool(call.name, args, call.id);
        let llmPayload: unknown = r.ok ? compactForLlm(r.payload) : r.payload;
        // Every successful cart edit immediately produces a fresh preview (one fewer LLM round-trip,
        // and "always show a preview before ordering" holds by construction).
        if (r.ok && CART_EDITS.has(call.name) && (r.payload as any)?.item_count > 0) {
          const p = await execTool("preview_order", {}, `${call.id}_preview`);
          llmPayload = { cart: llmPayload, preview: p.ok ? compactForLlm(p.payload) : p.payload,
            note: p.ok ? "Fresh preview created automatically. Present it and ask for a yes." : "Preview failed; fix the cart or explain." };
        }
        const toolMsg: ChatCompletionMessageParam = { role: "tool", tool_call_id: call.id, content: JSON.stringify(llmPayload) };
        messages.push(toolMsg);
        newMessages.push(toolMsg);
      }
    }
  } finally {
    await mcp.close().catch(() => {});
    await db().query("UPDATE conversations SET messages = $2, state = $3, updated_at = now() WHERE id = $1",
      [convo.id, JSON.stringify([...convo.messages, ...newMessages]), JSON.stringify(state)]);
  }
  return finish();

  function finish(): TurnResult {
    const latency = Date.now() - started;
    emit({ type: "done", text: finalText, tool_calls: toolCallCount, llm_calls: llmCalls, usage, latency_ms: latency, models: [...modelsUsed] });
    return { conversation_id: convo.id, text: finalText, tool_calls: toolCallCount, llm_calls: llmCalls, usage, latency_ms: latency };
  }
}

const CART_EDITS = new Set(["add_to_cart", "update_cart_item"]);

type ExecTool = (name: string, args: Record<string, any>, id: string) => Promise<{ ok: boolean; payload: any }>;

/**
 * Deterministic handling of "yes" to a preview the user has already seen. No LLM involved:
 *  - normal order → place_order with the stored confirmation id;
 *  - above ₹2,000 → first yes gets a templated second question, the next yes places it.
 * If placement fails (cart changed, expired…) we fall back to the LLM loop, which re-previews.
 */
async function confirmationFastPath(state: GuardState, message: string, execTool: ExecTool, say: (t: string) => void, user: User): Promise<"handled" | "skip" | { note: string }> {
  const p = state.pendingPreview;
  if (!p || p.turn >= state.turn || !isExplicitConfirmation(message)) return "skip";
  const r = await execTool("place_order", { confirmation_id: p.id }, `fast_${state.turn}`);
  if (!r.ok && r.payload?.error === "BLOCKED_BY_GUARD" && state.highValueFirstYesTurn === state.turn) {
    say(`Just to double-check: this order comes to **₹${p.total}**, which is above ₹${config.rules.highValueThreshold}. Reply **yes** once more to place it, or tell me what to change.`);
    return "handled";
  }
  if (!r.ok) {
    state.pendingPreview = undefined;
    return { note: `The user said yes, but placing the order failed: ${r.payload?.message ?? "unknown error"}. Fix the cart if needed and show a fresh preview (view_cart then preview_order); ask for a yes again.` };
  }
  const o = r.payload;
  const items = (o.items ?? []).map((i: any) => `${i.quantity}× ${i.name}`).join(", ");
  say(`✅ Order placed with **${o.restaurant?.name}**: ${items}. Total **₹${o.total}**, arriving in about **${o.eta_minutes} min** at ${o.delivery_address}.\n\nI'll post live updates here. You can cancel until the kitchen starts preparing it.${user.name ? ` Enjoy your meal, ${user.name}!` : ""}`);
  return "handled";
}

function safeParse(s: string | undefined) {
  try { return s ? JSON.parse(s) : undefined; } catch { return { message: s }; }
}

export async function conversationTranscript(user: User, id: string) {
  const [row] = await db().query<ConversationRow>("SELECT id, messages FROM conversations WHERE id=$1 AND user_id=$2", [id, user.id]);
  if (!row) return null;
  const messages: ChatCompletionMessageParam[] = typeof row.messages === "string" ? JSON.parse(row.messages) : row.messages;
  return messages
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content)
    .map((m) => ({ role: m.role, content: m.content as string }));
}
