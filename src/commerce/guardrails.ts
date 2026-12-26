/**
 * Hard guardrails. These run in the commerce layer, so every caller (REST, MCP, Genie)
 * goes through them. Nothing here depends on the LLM behaving.
 */

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface DishFacts {
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
}

/** Free-text → canonical allergen(s). "nuts" maps to both nut kinds (fail safe). */
const ALLERGEN_SYNONYMS: Record<string, Allergen[]> = {
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], paneer: ["dairy"], cheese: ["dairy"], ghee: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"],
  peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"], moongphali: ["peanut"],
  tree_nut: ["tree_nut"], "tree nut": ["tree_nut"], "tree nuts": ["tree_nut"], treenut: ["tree_nut"],
  cashew: ["tree_nut"], cashews: ["tree_nut"], almond: ["tree_nut"], almonds: ["tree_nut"], kaju: ["tree_nut"],
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  egg: ["egg"], eggs: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"],
  crab: ["shellfish"], lobster: ["shellfish"], seafood: ["shellfish"],
};

export function normalizeAllergens(input: readonly string[] | undefined): Allergen[] {
  const out = new Set<Allergen>();
  for (const raw of input ?? []) {
    const key = raw.toLowerCase().trim().replace(/[-\s]+/g, " ");
    const hit = ALLERGEN_SYNONYMS[key] ?? ALLERGEN_SYNONYMS[key.replace(/ /g, "_")];
    if (hit) hit.forEach((a) => out.add(a));
  }
  return [...out];
}

/**
 * Defence in depth: infer allergens / meat from the dish name in case a row is mis-tagged.
 * Only adds restrictions, never removes them.
 */
const NAME_ALLERGEN_HINTS: [RegExp, Allergen][] = [
  [/\b(prawns?|shrimps?|crabs?|lobsters?|jhinga)\b/i, "shellfish"],
  [/\b(egg|eggs|omelette|anda)\b/i, "egg"],
  [/\b(paneer|cheese|butter|ghee|malai|lassi|kheer|rasmalai|custard|makhani)\b/i, "dairy"],
  [/\b(peanuts?|groundnuts?|chikki)\b/i, "peanut"],
  [/\b(cashew|kaju|almond|badam|pista)\b/i, "tree_nut"],
];
const MEAT_HINT = /\b(chicken|mutton|lamb|fish|prawns?|crabs?|beef|pork|keema|rogan josh|seafood)\b/i;
const EGG_HINT = /\b(egg|eggs|omelette|anda)\b/i;

export function effectiveAllergens(d: DishFacts): Allergen[] {
  const s = new Set<Allergen>(normalizeAllergens(d.allergens));
  for (const [re, a] of NAME_ALLERGEN_HINTS) if (re.test(d.name)) s.add(a);
  if (d.veg_type === "egg") s.add("egg");
  return [...s];
}

export function effectiveVegType(d: DishFacts): "veg" | "egg" | "nonveg" {
  if (d.veg_type === "nonveg" || MEAT_HINT.test(d.name)) return "nonveg";
  if (d.veg_type === "egg" || EGG_HINT.test(d.name)) return "egg";
  return "veg";
}

export function dietAllows(diet: Diet, d: DishFacts): boolean {
  const vt = effectiveVegType(d);
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return vt !== "nonveg";
    case "veg": return vt === "veg";
    case "jain": return vt === "veg" && d.jain_friendly === true;
  }
}

export interface SafetyContext {
  diet: Diet;
  allergens: readonly string[];
}

export interface SafetyVerdict {
  safe: boolean;
  reasons: string[];
}

export function checkDish(ctx: SafetyContext, d: DishFacts): SafetyVerdict {
  const reasons: string[] = [];
  if (!dietAllows(ctx.diet, d)) {
    reasons.push(`not ${ctx.diet === "jain" ? "Jain-friendly" : ctx.diet === "eggetarian" ? "eggetarian" : "vegetarian"} (dish is ${effectiveVegType(d)}${ctx.diet === "jain" && !d.jain_friendly ? ", not Jain-friendly" : ""})`);
  }
  const avoid = new Set(normalizeAllergens(ctx.allergens));
  const hits = effectiveAllergens(d).filter((a) => avoid.has(a));
  if (hits.length) reasons.push(`contains ${hits.join(", ")}`);
  return { safe: reasons.length === 0, reasons };
}

/** Diet strictness order, used when a request tightens the profile diet ("I'm vegetarian today"). */
const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export function stricterDiet(a: Diet, b: Diet | undefined): Diet {
  if (!b) return a;
  return STRICTNESS[b] > STRICTNESS[a] ? b : a;
}
