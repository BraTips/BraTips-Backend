import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, type AuthRequest } from "../middleware/auth";
import { AdminEmailLog } from "../models/AdminEmailLog";
import { buildEmail, deliver, INLINE_LIMIT, MAX_BULK, resolveRecipients } from "../services/adminEmailService";
import { sendEmail, verifyEmailConfiguration } from "../services/emailService";

export const adminEmailRouter = Router();
adminEmailRouter.use(requireAuth, requireRole("admin"));

const sendBody = z.object({
  audience: z.enum(["selected", "all", "role"]),
  userIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i)).max(500).optional(),
  role: z.enum(["user", "tipster", "admin"]).optional(),
  onlyOptedIn: z.boolean().default(true),
  subject: z.string().trim().min(3).max(150),
  message: z.string().trim().min(1).max(10000),
  testTo: z.string().trim().email().optional()
});

/** How many people a bulk audience would reach, before sending. */
adminEmailRouter.get("/audience", async (req, res, next) => {
  try {
    const audience = z.enum(["all", "role"]).parse(req.query.audience || "all");
    const role = z.enum(["user", "tipster", "admin"]).optional().parse(req.query.role || undefined);
    const onlyOptedIn = req.query.onlyOptedIn !== "false";
    const list = await resolveRecipients({ audience, role, onlyOptedIn });
    res.json({ data: { count: Math.min(list.length, MAX_BULK), capped: list.length > MAX_BULK } });
  } catch (e) { next(e); }
});

adminEmailRouter.get("/history", async (_req, res, next) => {
  try { res.json({ data: await AdminEmailLog.find().sort({ createdAt: -1 }).limit(30).select("-failedEmails").lean() }); } catch (e) { next(e); }
});

adminEmailRouter.get("/history/:id", async (req, res, next) => {
  try { const row = await AdminEmailLog.findById(req.params.id).lean(); if (!row) return res.status(404).json({ message: "Not found" }); res.json({ data: row }); } catch (e) { next(e); }
});

adminEmailRouter.post("/send", async (req: AuthRequest, res, next) => {
  try {
    const body = sendBody.parse(req.body);
    const check = await verifyEmailConfiguration();
    if (!check.ok) return res.status(400).json({ message: check.reason });

    // Test mode: one message to the address given, nothing is logged against users.
    if (body.testTo) {
      const ok = await sendEmail(body.testTo, `[Test] ${body.subject}`, buildEmail(body.subject, body.message, "Alex"));
      if (!ok) return res.status(502).json({ message: "The test email could not be sent. Check Settings → Email." });
      return res.json({ data: { test: true, sent: 1 } });
    }

    if (body.audience === "selected" && !body.userIds?.length) return res.status(400).json({ message: "Choose at least one user." });
    if (body.audience === "role" && !body.role) return res.status(400).json({ message: "Choose a role." });

    const recipients = await resolveRecipients({ audience: body.audience, userIds: body.userIds, role: body.role, onlyOptedIn: body.onlyOptedIn });
    if (!recipients.length) return res.status(400).json({ message: "No eligible recipients (only active users with a valid email are included)." });
    if (recipients.length > MAX_BULK) return res.status(400).json({ message: `Too many recipients (limit ${MAX_BULK} per send). Narrow the audience by role.` });

    const log = await AdminEmailLog.create({
      subject: body.subject, audience: body.audience, role: body.role, onlyOptedIn: body.audience === "selected" ? false : body.onlyOptedIn,
      total: recipients.length, sentBy: req.user?.id
    });
    // Bulk sends carry an unsubscribe link; a direct message to hand-picked users does not.
    const withUnsub = body.audience !== "selected";

    if (recipients.length <= INLINE_LIMIT) {
      const result = await deliver(log._id, recipients, body.subject, body.message, withUnsub);
      return res.json({ data: { logId: log._id, total: recipients.length, ...result, queued: false } });
    }
    // Large sends continue in the background so the admin page does not time out.
    deliver(log._id, recipients, body.subject, body.message, withUnsub).catch((e) => {
      console.error("[admin-email] background send failed:", e);
      AdminEmailLog.updateOne({ _id: log._id }, { $set: { status: "done", finishedAt: new Date() } }).catch(() => undefined);
    });
    return res.status(202).json({ data: { logId: log._id, total: recipients.length, queued: true } });
  } catch (e) { next(e); }
});
