import webpush from 'web-push';
import { env } from '../config/env';
import { PushSubscription } from '../models/PushSubscription';
import { User } from '../models/User';

/**
 * Web push to members' browsers and installed web apps. Needs VAPID keys in the environment; without them every
 * function here is a quiet no-op, so the rest of the site never depends on push being configured.
 */
export type PushPref = 'goals' | 'results' | 'picks' | 'tipsters' | 'system';
export interface PushPayload { title: string; body: string; url?: string; tag?: string }
type Sub = { endpoint: string; keys: { p256dh: string; auth: string } };
export type Sender = (sub: Sub, body: string) => Promise<unknown>;

export const pushEnabled = () => Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
/** web-push insists on a mailto: or https: URL. A bare value like "bratipster" or an email gets repaired instead of crashing. */
export function vapidSubject(raw?: string) {
  const v = String(raw || '').trim();
  if (/^(mailto:|https?:\/\/)/i.test(v)) return v;
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return `mailto:${v}`;
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(v)) return `https://${v}`;
  return 'mailto:support@bratipsters.com';
}
let configured = false;
function configure() {
  if (!pushEnabled()) return false;
  if (!configured) { webpush.setVapidDetails(vapidSubject(env.VAPID_SUBJECT), env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!); configured = true; }
  return true;
}
let sender: Sender = (sub, body) => webpush.sendNotification(sub as any, body, { TTL: 3600, urgency: 'high' });
/** Test hook: replaces the network sender. */
export function setSender(s: Sender) { sender = s; }

export function validSubscription(b: any): b is Sub {
  return Boolean(b && typeof b.endpoint === 'string' && /^https:\/\//.test(b.endpoint) && b.endpoint.length < 1000
    && typeof b.keys?.p256dh === 'string' && typeof b.keys?.auth === 'string' && b.keys.p256dh.length < 200 && b.keys.auth.length < 100);
}

export async function saveSubscription(userId: string, sub: Sub, userAgent?: string) {
  // One browser = one endpoint. If someone else signs in on the same browser, the endpoint moves to them.
  await PushSubscription.findOneAndUpdate({ endpoint: sub.endpoint }, { $set: { userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: userAgent?.slice(0, 300), failures: 0 } }, { upsert: true, new: true });
}
export async function removeSubscription(userId: string, endpoint: string) { await PushSubscription.deleteOne({ userId, endpoint }); }

/** Members who want this category (missing preference = on) and are active. */
export async function eligibleUserIds(ids: any[], pref: PushPref) {
  if (!ids.length) return [];
  // Admins read their housekeeping alerts (new tipster applications, reports) inside the Admin app, never as browser pushes on the public site.
  const q: any = { _id: { $in: ids }, status: 'active', role: { $ne: 'admin' } };
  if (pref !== 'system') q[`alertPrefs.${pref}`] = { $ne: false };
  return (await User.find(q).select('_id').lean()).map((u) => u._id);
}

export async function sendPush(userIds: any[], payload: PushPayload, pref: PushPref = 'system') {
  if (!configure() || !userIds.length) return { sent: 0, removed: 0 };
  const allowed = await eligibleUserIds(userIds, pref);
  if (!allowed.length) return { sent: 0, removed: 0 };
  const subs = await PushSubscription.find({ userId: { $in: allowed } }).lean();
  const body = JSON.stringify({ title: payload.title.slice(0, 80), body: payload.body.slice(0, 180), url: payload.url || '/', tag: payload.tag });
  let sent = 0, removed = 0;
  for (let i = 0; i < subs.length; i += 25) {
    await Promise.all(subs.slice(i, i + 25).map(async (s) => {
      try {
        await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body);
        sent++; await PushSubscription.updateOne({ _id: s._id }, { $set: { failures: 0, lastSuccessAt: new Date() } });
      } catch (e: any) {
        const code = Number(e?.statusCode);
        if (code === 404 || code === 410) { removed++; await PushSubscription.deleteOne({ _id: s._id }); }
        else if ((s.failures || 0) + 1 >= 5) { removed++; await PushSubscription.deleteOne({ _id: s._id }); }
        else await PushSubscription.updateOne({ _id: s._id }, { $inc: { failures: 1 } });
      }
    }));
  }
  return { sent, removed };
}
