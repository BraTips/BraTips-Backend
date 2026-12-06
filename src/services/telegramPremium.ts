import crypto from 'node:crypto';
import { env } from '../config/env';
import { User } from '../models/User';
import { getMarketingSettings } from '../models/Marketing';
import { hasPremium } from './entitlementService';

/**
 * Private Premium Telegram channel.
 *
 * 1. A Premium member asks for an invite: the bot creates a one-hour "join request" link named after them.
 * 2. Telegram sends the join request to our webhook; the bot approves it only if they still have Premium.
 * 3. An hourly sweep removes members whose Premium has ended (ban then unban, so they can rejoin later).
 */

async function tg(method: string, body: Record<string, unknown>) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set.');
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
  });
  const d: any = await r.json().catch(() => ({}));
  if (!d?.ok) throw new Error(`Telegram ${method} failed: ${d?.description || r.status}`);
  return d.result;
}

/** Secret Telegram echoes in X-Telegram-Bot-Api-Secret-Token, derived from the bot token so no extra env var is needed. */
export function webhookSecret(token = env.TELEGRAM_BOT_TOKEN) {
  return token ? crypto.createHash('sha256').update(`bratips-webhook:${token}`).digest('hex').slice(0, 48) : '';
}

export const inviteName = (userId: string) => `u:${userId}`;
export const userIdFromInvite = (name?: string) => (name && /^u:[a-f\d]{24}$/i.test(name) ? name.slice(2) : null);

export async function premiumChannelStatus() {
  const s = await getMarketingSettings();
  return { enabled: Boolean(s.premiumChannelEnabled && s.premiumChatId && env.TELEGRAM_BOT_TOKEN), name: s.premiumChannelName || 'BraTipsters Premium' };
}

export async function createPremiumInvite(userId: string) {
  const s = await getMarketingSettings();
  if (!s.premiumChannelEnabled || !s.premiumChatId || !env.TELEGRAM_BOT_TOKEN) throw Object.assign(new Error('The Premium Telegram channel is not open yet.'), { statusCode: 400 });
  if (!(await hasPremium(userId))) throw Object.assign(new Error('The Telegram channel is for Premium members.'), { statusCode: 403 });
  const link = await tg('createChatInviteLink', { chat_id: s.premiumChatId, name: inviteName(userId), creates_join_request: true, expire_date: Math.floor(Date.now() / 1000) + 3600 });
  return { url: link.invite_link as string, expiresInMinutes: 60 };
}

/** Handles one Telegram update. Only join requests to the Premium chat matter here. */
export async function handleTelegramUpdate(update: any) {
  const req = update?.chat_join_request;
  if (!req) return { ignored: true };
  const s = await getMarketingSettings();
  const target = String(s.premiumChatId || '').replace(/^@/, '');
  if (!target || (String(req.chat?.id) !== target && req.chat?.username !== target)) return { ignored: true };
  const userId = userIdFromInvite(req.invite_link?.name);
  const tgUser = String(req.from?.id || '');
  if (userId && (await hasPremium(userId))) {
    await tg('approveChatJoinRequest', { chat_id: req.chat.id, user_id: req.from.id });
    // One Telegram account per BraTipsters account: clear it from anyone else first.
    await User.updateMany({ telegramUserId: tgUser, _id: { $ne: userId } }, { $unset: { telegramUserId: 1, telegramJoinedAt: 1, telegramUsername: 1 } });
    await User.updateOne({ _id: userId }, { $set: { telegramUserId: tgUser, telegramUsername: req.from?.username, telegramJoinedAt: new Date() } });
    return { approved: true };
  }
  await tg('declineChatJoinRequest', { chat_id: req.chat.id, user_id: req.from.id });
  return { approved: false };
}

/** Removes members whose Premium has ended. Banning then unbanning removes them but lets them rejoin after paying again. */
export async function removeLapsedMembers() {
  const s = await getMarketingSettings();
  if (!s.premiumChatId || !env.TELEGRAM_BOT_TOKEN) return { removed: 0 };
  const members = await User.find({ telegramUserId: { $exists: true, $ne: null } }).select('_id telegramUserId').lean();
  let removed = 0;
  for (const m of members) {
    if (await hasPremium(String(m._id))) continue;
    try {
      await tg('banChatMember', { chat_id: s.premiumChatId, user_id: Number(m.telegramUserId) });
      await tg('unbanChatMember', { chat_id: s.premiumChatId, user_id: Number(m.telegramUserId), only_if_banned: true });
      removed++;
    } catch (e) { console.error('Could not remove Telegram member', m._id, (e as Error).message); }
    await User.updateOne({ _id: m._id }, { $unset: { telegramUserId: 1, telegramJoinedAt: 1, telegramUsername: 1 } });
  }
  return { removed };
}

/** Points the bot's webhook at this backend. Run from the admin panel once the bot token is set. */
export async function connectWebhook(baseUrl: string) {
  const url = `${baseUrl.replace(/\/$/, '')}/api/v1/telegram/webhook`;
  await tg('setWebhook', { url, secret_token: webhookSecret(), allowed_updates: ['chat_join_request'], drop_pending_updates: true });
  return { url };
}

export async function webhookInfo() { return tg('getWebhookInfo', {}); }
