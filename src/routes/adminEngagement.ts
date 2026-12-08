import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth";
import { ChatMessage } from "../models/Chat";
import { BookingCode } from "../models/BookingCode";
import { validCode } from "../services/marketingService";
import { runHighlightFinder, runSportHighlightFinder, setManualHighlight } from "../services/highlightService";
import { sendWeeklyRecaps } from "../services/recapService";

/** Admin tools for the engagement features: moderation, manual highlight clips, and manual runs. */
export const adminEngagementRouter = Router();
adminEngagementRouter.use(requireAuth, requireRole("admin"));
const oid = (v: unknown) => /^[a-f\d]{24}$/i.test(String(v));

adminEngagementRouter.post("/chat/:id/hide", async (req, res, next) => { try { if (!oid(req.params.id)) return res.status(404).json({ message: "Not found" }); await ChatMessage.updateOne({ _id: req.params.id }, { $set: { hidden: true } }); res.json({ ok: true }); } catch (e) { next(e); } });
adminEngagementRouter.get("/chat/reported", async (_req, res, next) => { try { res.json({ data: await ChatMessage.find({ "reports.0": { $exists: true } }).sort({ createdAt: -1 }).limit(100).lean() }); } catch (e) { next(e); } });
adminEngagementRouter.put("/highlights/:matchId", async (req, res, next) => {
  try { if (!oid(req.params.matchId)) return res.status(404).json({ message: "Match not found" }); const url = z.object({ url: z.string().url().nullable() }).parse(req.body).url; res.json({ data: await setManualHighlight(String(req.params.matchId), url) }); } catch (e) { next(e); }
});
const codeBody = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), kind: z.enum(["bet-of-day", "accumulator", "other"]).default("bet-of-day"),
  label: z.string().trim().max(60).optional(), bookmaker: z.string().trim().min(2).max(30).default("SportyBet"),
  code: z.string().trim().refine(validCode, "A booking code is 4 to 14 letters and numbers."),
  url: z.string().trim().url().max(300).optional().or(z.literal("")), note: z.string().trim().max(160).optional()
});
adminEngagementRouter.get("/booking-codes", async (req, res, next) => { try { const date = typeof req.query.date === "string" ? req.query.date : new Date().toISOString().slice(0, 10); res.json({ data: await BookingCode.find({ date }).sort({ createdAt: 1 }).lean() }); } catch (e) { next(e); } });
adminEngagementRouter.post("/booking-codes", async (req, res, next) => {
  try {
    const b = codeBody.parse(req.body); const date = b.date || new Date().toISOString().slice(0, 10);
    const doc = await BookingCode.findOneAndUpdate({ date, bookmaker: b.bookmaker, code: b.code }, { $set: { kind: b.kind, label: b.label || "", url: b.url || undefined, note: b.note || undefined } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    res.status(201).json({ data: doc });
  } catch (e) { next(e); }
});
adminEngagementRouter.delete("/booking-codes/:id", async (req, res, next) => { try { if (!oid(req.params.id)) return res.status(404).json({ message: "Not found" }); await BookingCode.deleteOne({ _id: req.params.id }); res.json({ ok: true }); } catch (e) { next(e); } });
adminEngagementRouter.post("/highlights/run", async (_req, res, next) => { try { const f = await runHighlightFinder(5); const g = await runSportHighlightFinder(5); res.json({ data: { skipped: f.skipped && g.skipped, found: (f.found || 0) + (g.found || 0) } }); } catch (e) { next(e); } });
adminEngagementRouter.post("/recap/run", async (_req, res, next) => { try { res.json({ data: await sendWeeklyRecaps(50) }); } catch (e) { next(e); } });
