import type { Request, Response, Router } from "express";
import express from "express";
import { Readable } from "node:stream";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { userFromToken } from "../auth/users.js";
import { bearer } from "../auth/middleware.js";
import { createTwiggyMcpServer } from "./server.js";

/** Express request → Fetch API Request (body already parsed by express.json and passed separately). */
function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  return new globalThis.Request(`http://${req.headers.host ?? "localhost"}${req.originalUrl}`, { method: req.method, headers });
}

/** Fetch API Response → Express. Streams SSE bodies; framing headers are left to Node. */
async function sendWebResponse(web: globalThis.Response, res: Response) {
  res.status(web.status);
  web.headers.forEach((value, key) => {
    if (!["transfer-encoding", "content-length", "connection"].includes(key.toLowerCase())) res.setHeader(key, value);
  });
  if (!web.body) return void res.end();
  if ((web.headers.get("content-type") ?? "").includes("text/event-stream")) {
    res.flushHeaders();
    Readable.fromWeb(web.body as any).pipe(res);
    return;
  }
  const buf = Buffer.from(await web.arrayBuffer());
  res.writeHead(web.status, { "Content-Length": String(buf.length) });
  res.end(buf);
}

/**
 * Remote MCP endpoint (Streamable HTTP, stateless, JSON responses). Each POST is authenticated with
 * the user's bearer token and handled by a fresh server instance bound to that user.
 *
 * Uses the SDK's web-standard transport (Fetch Request/Response) and writes the response to
 * Express ourselves, with an explicit Content-Length for JSON bodies.
 */
export function mcpRouter(): Router {
  const router = express.Router();

  router.post("/", async (req: Request, res: Response) => {
    const user = await userFromToken(bearer(req));
    if (!user) {
      res.status(401)
        .set("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token", error_description="Get a token via POST /api/eval/token or log in"')
        .json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or invalid bearer token" }, id: null });
      return;
    }
    const server = createTwiggyMcpServer(user);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const web = await transport.handleRequest(toWebRequest(req), {
        parsedBody: req.body,
        authInfo: { token: bearer(req)!, clientId: user.id, scopes: ["orders"], extra: { userId: user.id } },
      });
      await sendWebResponse(web, res);
    } catch (e) {
      console.error("MCP request failed", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    } finally {
      res.on("finish", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    }
  });

  // Stateless server: no standalone server→client stream and no sessions to delete.
  const notAllowed = (_req: Request, res: Response) =>
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: use POST)" }, id: null });
  router.get("/", notAllowed);
  router.delete("/", notAllowed);
  return router;
}
