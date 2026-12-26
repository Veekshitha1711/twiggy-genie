import { readFileSync, existsSync } from "node:fs";

/** Minimal .env loader so we don't need a dependency for it. Real env vars win. */
function loadDotEnv(path = ".env") {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, raw] = m;
    if (process.env[key] === undefined) process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  port: num(process.env.PORT, 3000),
  /** Postgres URL (Neon in prod). Empty → embedded PGlite (local dev / tests). */
  databaseUrl: process.env.DATABASE_URL ?? "",
  /** PGlite data dir; "memory://" for an ephemeral DB. */
  pgliteDir: process.env.PGLITE_DIR ?? "./.pglite",

  llm: {
    baseURL: process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1",
    apiKey: process.env.LLM_API_KEY ?? process.env.GROQ_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "openai/gpt-oss-120b",
    /** Tried in order when the primary model is out of quota (Groq free tier limits are per model). */
    fallbackModels: (process.env.LLM_FALLBACK_MODELS ?? "openai/gpt-oss-20b,qwen/qwen3.8-27b").split(",").map((s) => s.trim()).filter(Boolean),
    /** USD per 1M tokens, used by the eval cost report. Defaults: Groq gpt-oss-120b list price. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.15),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.6),
  },

  /** Business rules (enforced in code, not the prompt). */
  rules: {
    highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
    confirmationTtlSeconds: num(process.env.CONFIRMATION_TTL_SECONDS, 600),
    maxQuantityPerItem: 20,
    /** If true, also respect open_hours (IST) in addition to the is_open flag. */
    enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === "true",
  },

  simulator: {
    /** Seconds per lifecycle step are scaled by this factor (1 = realistic minutes→seconds mapping below). */
    tickMs: num(process.env.SIM_TICK_MS, 2000),
    /** Seconds from PLACED→ACCEPTED, ACCEPTED→PREPARING. PREPARING and delivery durations derive from prep/travel time. */
    acceptAfterS: num(process.env.SIM_ACCEPT_AFTER_S, 15),
    startPrepAfterS: num(process.env.SIM_START_PREP_AFTER_S, 15),
    /** One real "minute" of prep/travel lasts this many seconds in the simulation. */
    secondsPerMinute: num(process.env.SIM_SECONDS_PER_MINUTE, 4),
  },
};
