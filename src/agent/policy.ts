/**
 * Deterministic, code-level parts of Genie's behaviour. The LLM chooses *what* to order;
 * this module decides *whether it may*: confirmation detection, constraint capture, ask-vs-act.
 */
import { normalizeAllergens, type Allergen, type Diet } from "../commerce/guardrails.js";

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9₹\s']/g, " ").replace(/\s+/g, " ").trim();

// ---------- explicit confirmation ----------

const AFFIRM = [
  "yes", "y", "yep", "yeah", "yup", "ya", "ok", "okay", "k", "sure", "confirm", "confirmed", "go ahead", "go for it",
  "place it", "place the order", "place order", "order it", "do it", "proceed", "done", "sounds good", "perfect", "great",
  "looks good", "all good", "correct", "absolutely", "please do", "yes please", "yes place it", "book it",
  // Hinglish
  "haan", "han", "ha", "haa", "haanji", "haan ji", "ji", "ji haan", "theek hai", "thik hai", "theek", "chalega", "kar do",
  "kardo", "order kar do", "order kardo", "haan kar do", "haan order kar do", "bilkul", "pakka",
];
const AFFIRM_ALT = [...AFFIRM].sort((a, b) => b.length - a.length).map((a) => a.replace(/ /g, "\\s+")).join("|");
const FILLER = "please|pls|plz|thanks|thank you|bhai|yaar|dear|genie|now|the order|order";
/** One or more affirmations, optionally with filler: "yes", "yes, place the order", "ok go ahead thanks", "haan kar do bhai". */
const AFFIRM_RE = new RegExp(`^(?:${AFFIRM_ALT})(?:\\s+(?:${AFFIRM_ALT}|${FILLER}))*$`);
/** Anything that changes the order or hesitates means it's NOT a confirmation. */
const HEDGE_RE = /\b(but|change|instead|add|remove|swap|replace|make it|more|less|another|wait|hold|no|not|don't|dont|nahi|nahin|mat|cancel|stop|without|except|cheaper|bigger|smaller|first|actually|hmm)\b/;

export function isExplicitConfirmation(text: string): boolean {
  const t = norm(text);
  if (!t || t.length > 60) return false;
  if (HEDGE_RE.test(t) || text.includes("?")) return false; // a question is not a yes
  return AFFIRM_RE.test(t);
}

// ---------- per-conversation constraints stated in chat ----------

export interface SessionConstraints {
  avoid_allergens: Allergen[];
  diet?: Diet;
  max_total?: number;
  max_eta_minutes?: number;
}

const ALLERGEN_WORDS = "peanuts?|groundnuts?|nuts?|tree ?nuts?|cashews?|almonds?|dairy|milk|lactose|paneer|cheese|gluten|wheat|soya?|eggs?|shellfish|prawns?|shrimps?|crabs?|seafood";
const NEG_ALLERGEN_RE = new RegExp(
  `\\b(?:no|without|avoid|allergic to|allergy to|free of|zero|skip|hold the)\\s+((?:(?:${ALLERGEN_WORDS})(?:\\s*(?:,|and|or|&)\\s*)?)+)` +
  `|\\b(${ALLERGEN_WORDS})[\\s-]*(?:free|allergy|allergic)\\b` +
  `|\\b(${ALLERGEN_WORDS})\\s+(?:nahi|nahin|mat)\\b`, "g");

export function extractConstraints(text: string, prev: SessionConstraints = { avoid_allergens: [] }): SessionConstraints {
  const t = norm(text);
  const out: SessionConstraints = { ...prev, avoid_allergens: [...prev.avoid_allergens] };

  for (const m of t.matchAll(NEG_ALLERGEN_RE)) {
    const words = (m[1] ?? m[2] ?? m[3] ?? "").split(/\s*(?:,|and|or|&)\s*|\s+/).filter(Boolean);
    // "paneer"/"cheese" in a negation means dairy is off; "egg" means egg.
    for (const a of normalizeAllergens(words)) if (!out.avoid_allergens.includes(a)) out.avoid_allergens.push(a);
  }

  // Diet statements only ever tighten.
  const order: Diet[] = ["nonveg", "eggetarian", "veg", "jain"];
  const tighten = (d: Diet) => { if (!out.diet || order.indexOf(d) > order.indexOf(out.diet)) out.diet = d; };
  if (/\bjain\b/.test(t)) tighten("jain");
  else if (/\b(eggetarian|egg ?only veg)\b/.test(t)) tighten("eggetarian");
  else if (/\b(i ?am|i'm|im|we are|we're|i eat|only|pure|strictly)\s+(a\s+)?(veg|vegetarian|vegan)\b|\b(veg only|pure veg|vegetarian only|no meat|no non ?veg|shakahari)\b/.test(t)) tighten("veg");

  // Budget: "under 300", "below ₹300", "within 300", "max 300", "300 se kam", "upto 700" (latest statement wins).
  const money = t.match(/\b(?:under|below|less than|within|max|maximum|upto|up to|not more than|budget(?: of| is)?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})\b(?!\s*(?:min|mins|minutes))/) ??
    t.match(/(?:rs\.?|₹)\s*(\d{2,5})\s*(?:se kam|or less|max)/) ?? t.match(/\b(\d{2,5})\s*(?:se kam|rupees? or less|or less)\b/);
  if (money) out.max_total = Number(money[1]);
  const eta = t.match(/\b(?:in|within|under|by)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/) ?? t.match(/\b(\d{1,3})\s*(?:min|mins|minutes)\s*(?:me|mein|or less|max)\b/);
  if (eta) out.max_eta_minutes = Number(eta[1]);
  return out;
}

// ---------- ask vs act ----------

/** Words that make a request actionable. Built from the catalogue plus intent words. */
const INTENT_WORDS = [
  // meals & attributes
  "breakfast", "lunch", "dinner", "snack", "snacks", "brunch", "meal", "dessert", "desserts", "sweet", "sweets", "spicy", "mild",
  "light", "healthy", "cheap", "veg", "vegetarian", "vegan", "jain", "nonveg", "chicken", "mutton", "fish", "egg", "eggs", "paneer",
  "seafood", "rice", "curry", "salad", "bowl", "roll", "biryani", "dosa", "idli", "thali", "noodles", "chinese", "south", "north",
  "indian", "street", "chaat", "fried", "tikka", "dal", "khichdi", "upma", "vada", "pav", "bhaji", "manchurian", "custard", "brownie",
  "jamun", "rasmalai", "chikki", "puri", "paratha", "bhature", "chole", "makhani", "chettinad", "kathi", "kung", "pao", "sprouts",
  "quinoa", "millet", "jeera", "lemon", "prawn", "prawns", "crab", "schezwan", "hakka", "dabeli", "bhel", "pani", "rogan", "josh",
  "butter", "masala", "kadai", "chilli", "hyderabadi", "mysore", "medu", "sambar", "fry", "grilled", "fruit",
  // actions with their own context
  "usual", "track", "status", "cancel", "cart", "menu", "order", "orders", "where", "repeat", "again", "reorder", "recommend",
  "khana", "khaana", "bhook", "biriyani",
];
const INTENT_SET = new Set(INTENT_WORDS);
const REFERENTIAL_RE = /^(make it|make that|change it|change that|same( again)?|another one|one more|add one more|double it|swap|replace|the (first|second|third|last) one|that one|this one|remove it|less spicy|more spicy|cheaper one)\b/;

export interface AskDecision { clarify: boolean; reason?: string }

/**
 * Ask one question when acting would mean guessing:
 *  1. An edit that refers to something that doesn't exist yet ("make it two" with an empty cart and no history).
 *  2. A first message with no actionable signal (no dish, cuisine, meal, diet, price, restaurant, or order action).
 * Anything else: act, and let the model fill sensible defaults.
 */
export function decideAskOrAct(text: string, ctx: { cartItemCount: number; hasHistory: boolean; restaurantNames: string[] }): AskDecision {
  const t = norm(text);
  if (REFERENTIAL_RE.test(t) && ctx.cartItemCount === 0 && !ctx.hasHistory)
    return { clarify: true, reason: "The message edits something ('it'/'that'), but the cart is empty and there is no earlier context." };
  if (ctx.hasHistory) return { clarify: false };

  const words = t.split(" ");
  const hasIntentWord = words.some((w) => INTENT_SET.has(w) || INTENT_SET.has(w.replace(/s$/, "")));
  const hasNumberOrMoney = /\b\d{2,5}\b|₹/.test(t);
  const mentionsRestaurant = ctx.restaurantNames.some((n) => t.includes(norm(n).replace(/\s\d+$/, "")));
  if (!hasIntentWord && !hasNumberOrMoney && !mentionsRestaurant)
    return { clarify: true, reason: "The request has no dish, cuisine, meal, diet, budget or restaurant to act on." };
  return { clarify: false };
}
