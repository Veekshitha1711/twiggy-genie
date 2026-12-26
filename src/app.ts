import express from "express";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { initDb } from "./db/index.js";
import { seedIfEmpty } from "./db/seed.js";
import { loadCatalog } from "./commerce/catalog.js";
import { apiRouter, errorHandler } from "./api/routes.js";
import { mcpRouter } from "./mcp/http.js";
import { chatRouter } from "./agent/routes.js";

export async function bootstrap(opts: { url?: string; pgliteDir?: string } = {}) {
  const db = await initDb(opts);
  const { seeded } = await seedIfEmpty(db);
  if (seeded) console.log("Seeded restaurants and dishes from data/");
  await loadCatalog();
  return db;
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "200kb" }));

  // CORS: the API and MCP endpoint are bearer-token authenticated (no cookies), so any origin is fine.
  app.use((req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    });
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  });

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.use("/mcp", mcpRouter());
  // Same endpoint under a neutral path: some local security tools rewrite any HTTP path containing "mcp".
  app.use("/rpc", mcpRouter());
  app.use("/api/chat", chatRouter());
  app.use("/api", apiRouter());

  const webDist = join(dirname(fileURLToPath(import.meta.url)), "../web/dist");
  if (existsSync(webDist)) {
    app.use(express.static(webDist, { index: false, maxAge: "1h" }));
    app.get(/^(?!\/(api|mcp|rpc)\b).*/, (_req, res) => res.sendFile(join(webDist, "index.html")));
  }
  app.use(errorHandler);
  return app;
}
