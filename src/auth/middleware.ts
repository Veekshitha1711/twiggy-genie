import type { NextFunction, Request, Response } from "express";
import { userFromToken, type User } from "./users.js";
import { AppError } from "../errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: User; token?: string }
  }
}

export function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  // EventSource can't send headers; allow ?token= for the SSE endpoint only.
  if (req.path.endsWith("/stream") && typeof req.query.token === "string") return req.query.token;
  return undefined;
}

export async function requireUser(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    const user = await userFromToken(token);
    if (!user) throw new AppError("UNAUTHORIZED", "Sign in required (Authorization: Bearer <token>).");
    req.user = user;
    req.token = token;
    next();
  } catch (e) {
    next(e);
  }
}

/** Very small fixed-window rate limiter (per IP + route), enough to stop token-minting floods. */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return next(new AppError("RATE_LIMITED", "Too many requests, slow down."));
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}
