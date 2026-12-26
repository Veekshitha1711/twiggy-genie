import { config } from "../config.js";
import { stricterDiet, type Diet } from "../commerce/guardrails.js";
import { isExplicitConfirmation, type SessionConstraints } from "./policy.js";

/** Persisted per conversation. */
export interface GuardState {
  turn: number;
  constraints: SessionConstraints;
  /** The preview the user was shown (in an earlier turn) and may say "yes" to. */
  pendingPreview?: { id: string; total: number; high_value: boolean; turn: number };
  /** Turn in which the user first said yes to a high-value preview. A second yes in a later turn is required. */
  highValueFirstYesTurn?: number;
}

export const freshGuardState = (): GuardState => ({ turn: 0, constraints: { avoid_allergens: [] } });

export type GuardDecision =
  | { allow: true; args: Record<string, any>; note?: string }
  | { allow: false; reason: string };

const CART_MUTATIONS = new Set(["add_to_cart", "update_cart_item", "clear_cart"]);
const CONSTRAINED = new Set(["search_restaurants", "get_menu", "add_to_cart", "preview_order"]);

/**
 * Runs before every tool call the LLM makes. Enforces in code:
 *  - constraints the user stated in chat are always applied (the model can't drop them);
 *  - place_order only after a preview shown in an EARLIER turn and an explicit "yes" in THIS turn;
 *  - totals above the high-value threshold need a second "yes" in a later turn;
 *  - the confirmation id is taken from state, not from the model.
 */
export function guardToolCall(name: string, rawArgs: Record<string, any>, state: GuardState, userMessage: string): GuardDecision {
  const args = { ...rawArgs };
  const c = state.constraints;

  if (CONSTRAINED.has(name)) {
    if (c.avoid_allergens.length) args.avoid_allergens = [...new Set([...(args.avoid_allergens ?? []), ...c.avoid_allergens])];
    if (c.diet) args.diet = stricterDiet((args.diet as Diet) ?? c.diet, c.diet);
  }
  if (name === "search_restaurants" && c.max_eta_minutes && !args.max_eta_minutes) args.max_eta_minutes = c.max_eta_minutes;
  if (name === "search_restaurants" && !args.limit) args.limit = 4; // keep prompts small
  if (name === "preview_order" && c.max_total) args.max_total = c.max_total;

  if (name === "place_order") {
    const p = state.pendingPreview;
    if (!p) return { allow: false, reason: "BLOCKED: no order preview has been shown to the user. Call preview_order, show the preview, and ask for an explicit yes." };
    if (p.turn >= state.turn) return { allow: false, reason: "BLOCKED: the preview was created in this same turn, so the user hasn't seen it. Show the preview and wait for the user's explicit yes." };
    if (!isExplicitConfirmation(userMessage)) return { allow: false, reason: "BLOCKED: the user's latest message is not an explicit confirmation. Do not place the order; respond to what they said (show the preview again if useful)." };
    if (p.high_value) {
      if (state.highValueFirstYesTurn === undefined || state.highValueFirstYesTurn >= state.turn) {
        state.highValueFirstYesTurn = state.turn;
        return { allow: false, reason: `BLOCKED (high value): total ₹${p.total} is above ₹${config.rules.highValueThreshold}. Ask the user to confirm this exact amount once more ("Just to double-check: place the ₹${p.total} order?"). Place it only after a second yes.` };
      }
      return { allow: true, args: { confirmation_id: p.id, high_value_confirmed: true }, note: "second confirmation received for high-value order" };
    }
    return { allow: true, args: { confirmation_id: p.id } };
  }
  return { allow: true, args };
}

/** Update guard state from a tool result. */
export function afterToolResult(name: string, ok: boolean, result: any, state: GuardState) {
  if (!ok) return;
  if (CART_MUTATIONS.has(name)) {
    state.pendingPreview = undefined;
    state.highValueFirstYesTurn = undefined;
  }
  if (name === "preview_order" && result?.confirmation_id) {
    state.pendingPreview = { id: result.confirmation_id, total: result.total, high_value: !!result.high_value, turn: state.turn };
    state.highValueFirstYesTurn = undefined;
  }
  if (name === "place_order") {
    state.pendingPreview = undefined;
    state.highValueFirstYesTurn = undefined;
  }
}
