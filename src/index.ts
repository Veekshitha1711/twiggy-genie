import { config } from "./config.js";
import { bootstrap, createApp } from "./app.js";
import { startSimulator } from "./commerce/orders.js";

await bootstrap();
startSimulator();
createApp().listen(config.port, () => {
  console.log(`Twiggy listening on http://localhost:${config.port}  (MCP: /mcp, UI: /)`);
  console.log(`DB: ${config.databaseUrl ? "Postgres" : `PGlite at ${config.pgliteDir}`} · LLM: ${config.llm.model}${config.llm.apiKey ? "" : " (no LLM_API_KEY set: Genie chat disabled)"}`);
});
