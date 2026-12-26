import express, { type Request, type Response } from "express";
import { z } from "zod";
import { requireUser } from "../auth/middleware.js";
import { AppError } from "../errors.js";
import { conversationTranscript, runGenieTurn, type GenieEvent } from "./genie.js";

const ChatInput = z.object({ conversation_id: z.string().max(64).optional(), message: z.string().min(1).max(2000) });

/** Per-user lock: one Genie turn at a time per user keeps cart/guard state consistent. */
const busy = new Set<string>();

export function chatRouter() {
  const r = express.Router();

  /** POST /api/chat → text/event-stream of GenieEvent JSON objects. */
  r.post("/", requireUser, async (req: Request, res: Response, next) => {
    const parsed = ChatInput.safeParse(req.body);
    if (!parsed.success) return next(new AppError("VALIDATION", "Body must be {message, conversation_id?}"));
    const user = req.user!;
    if (busy.has(user.id)) return next(new AppError("CONFLICT", "Genie is still answering your previous message."));
    busy.add(user.id);

    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const emit = (e: GenieEvent) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`); };
    try {
      await runGenieTurn(user, parsed.data, emit);
    } catch (e: any) {
      console.error("genie turn failed", e);
      emit({ type: "error", message: e?.status === 429 ? "The AI provider is rate-limiting us; please retry in a few seconds." : e?.message ?? "Genie failed" });
    } finally {
      busy.delete(user.id);
      res.end();
    }
  });

  r.get("/:id", requireUser, async (req, res, next) => {
    try {
      const t = await conversationTranscript(req.user!, String(req.params.id));
      if (!t) throw new AppError("NOT_FOUND", "Conversation not found");
      res.json({ conversation_id: req.params.id, messages: t });
    } catch (e) { next(e); }
  });
  return r;
}
