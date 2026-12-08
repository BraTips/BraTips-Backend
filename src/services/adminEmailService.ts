import { User } from "../models/User";
import { AdminEmailLog } from "../models/AdminEmailLog";
import { emailShell, escapeHtml, sendEmail } from "./emailService";
import { unsubscribeUrl } from "./marketingService";

export type Audience = "selected" | "all" | "role";
export const MAX_BULK = 2000;
export const INLINE_LIMIT = 20;

/** Plain text written by an admin -> safe HTML. Blank line = new paragraph, newline = line break, https links are clickable. */
export function messageToHtml(message: string): string {
  return message.replace(/\r\n/g, "\n").trim().split(/\n{2,}/).map((para) => {
    const safe = escapeHtml(para).replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" style="color:#d91652">${u}</a>`);
    return `<p style="font-size:15px;line-height:25px;color:#475467;margin:0 0 16px">${safe}</p>`;
  }).join("");
}

const firstName = (name: string) => (name || "there").trim().split(/\s+/)[0] || "there";

export function personalize(message: string, name: string) {
  return message.replace(/\{name\}/gi, firstName(name));
}

export function buildEmail(subject: string, message: string, name: string, unsubscribe?: string) {
  const body = messageToHtml(personalize(message, name));
  const foot = unsubscribe ? `<p style="font-size:12px;color:#7f8ca3;margin:22px 0 0">You get this email because you opted in to BraTipsters updates. <a href="${escapeHtml(unsubscribe)}" style="color:#7f8ca3">Unsubscribe</a>.</p>` : "";
  return emailShell(escapeHtml(subject), body + foot);
}

type Recipient = { _id: any; name: string; email: string };

export async function resolveRecipients(input: { audience: Audience; userIds?: string[]; role?: string; onlyOptedIn: boolean }): Promise<Recipient[]> {
  const filter: any = { status: "active" };
  if (input.audience === "selected") filter._id = { $in: input.userIds || [] };
  else {
    if (input.audience === "role" && input.role) filter.role = input.role;
    if (input.onlyOptedIn) filter.marketingOptIn = true;
  }
  const rows = await User.find(filter).select("name email").limit(MAX_BULK + 1).lean();
  return rows.filter((u: any) => /^\S+@\S+\.\S+$/.test(u.email || "")) as unknown as Recipient[];
}

async function runPool<T>(items: T[], size: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const x = items[i++]; await fn(x); }
  }));
}

/** Sends to every recipient (5 at a time) and keeps the log row up to date. */
export async function deliver(logId: any, recipients: Recipient[], subject: string, message: string, withUnsubscribe: boolean) {
  let sent = 0, failed = 0; const failedEmails: string[] = [];
  await runPool(recipients, 5, async (u) => {
    const html = buildEmail(subject, message, u.name, withUnsubscribe ? unsubscribeUrl(String(u._id)) : undefined);
    const ok = await sendEmail(u.email, subject, html);
    if (ok) sent++; else { failed++; if (failedEmails.length < 50) failedEmails.push(u.email); }
    if ((sent + failed) % 10 === 0) await AdminEmailLog.updateOne({ _id: logId }, { $set: { sent, failed } }).catch(() => undefined);
  });
  await AdminEmailLog.updateOne({ _id: logId }, { $set: { sent, failed, failedEmails, status: "done", finishedAt: new Date() } });
  return { sent, failed };
}
