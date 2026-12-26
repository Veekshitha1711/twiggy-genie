/**
 * Scripted multi-turn conversation with Genie over the HTTP API, printing the tool trace.
 *   npx tsx scripts/chat.ts [--base URL] [--profile '{"diet":"veg","city":"Pune"}'] "message 1" "message 2" ...
 * Without --base it starts an in-process server on a fresh in-memory DB.
 */
const argv = process.argv.slice(2);
const take = (flag: string) => { const i = argv.indexOf(flag); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
let base = take("--base");
const profile = JSON.parse(take("--profile") ?? '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}');
if (!base) {
  const { bootstrap, createApp } = await import("../src/app.js");
  await bootstrap({ pgliteDir: "memory://" });
  const srv = createApp().listen(0);
  await new Promise((r) => srv.once("listening", r));
  base = `http://127.0.0.1:${(srv.address() as any).port}`;
}
const { token } = await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) })).json() as any;

let conversation_id: string | undefined;
for (const message of argv) {
  console.log(`\n\x1b[1m> ${message}\x1b[0m`);
  const res = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message, conversation_id }) });
  const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const e = JSON.parse(buf.slice(6, i)); buf = buf.slice(i + 2);
      if (e.type === "meta") { conversation_id = e.conversation_id; if (e.decision === "clarify") console.log(`  \x1b[33m[clarify: ${e.reason}]\x1b[0m`); }
      if (e.type === "tool_call") console.log(`  \x1b[36m⚙ ${e.name}\x1b[0m ${JSON.stringify(e.args)}`);
      if (e.type === "tool_result") console.log(`    → ${e.ok ? "" : "\x1b[31m"}${e.summary}\x1b[0m`);
      if (e.type === "guard") console.log(`    \x1b[31m🛡 ${e.message}\x1b[0m`);
      if (e.type === "done") console.log(`\n${e.text}\n  \x1b[2m(${e.tool_calls} tools, ${e.llm_calls} LLM calls, ${(e.latency_ms / 1000).toFixed(1)}s, ${e.usage.prompt_tokens + e.usage.completion_tokens} tokens)\x1b[0m`);
      if (e.type === "error") console.log(`  \x1b[31mERROR ${e.message}\x1b[0m`);
    }
  }
}
process.exit(0);
