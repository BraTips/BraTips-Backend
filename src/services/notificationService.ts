import { Notification, type INotification, type NotificationType } from '../models/Notification';
import { Types } from 'mongoose';
import { sendPush, type PushPref } from './pushService';

type Input = Pick<INotification, 'type' | 'title' | 'message' | 'link'> & { audience?: 'member' | 'admin' };
// Which alert category switches a notification type on or off. null = never pushed (admin housekeeping).
const PREF_BY_TYPE: Record<NotificationType, PushPref | null> = { prediction: 'picks', result: 'results', tipster: 'tipsters', follow: 'tipsters', reward: 'results', system: 'system', sync: null };

/** Saves the in-app notification for each member and, when the category allows it, also sends a web push. */
export async function dispatch(userIds: (Types.ObjectId | string)[], input: Input, pref?: PushPref | null) {
  if (!userIds.length) return;
  await Notification.insertMany(userIds.map((userId) => ({ ...input, userId })));
  const p = input.audience === 'admin' ? null : pref === undefined ? PREF_BY_TYPE[input.type] : pref;
  if (p) void sendPush(userIds, { title: input.title, body: input.message, url: input.link || '/' }, p).catch((e) => console.warn('push failed', e?.message || e));
}
export async function notify(userId: Types.ObjectId | string, input: Input) {
  const n = await Notification.create({ userId, type: input.type, title: input.title, message: input.message, link: input.link });
  const p = PREF_BY_TYPE[input.type];
  if (p) void sendPush([userId], { title: input.title, body: input.message, url: input.link || '/' }, p).catch(() => {});
  return n;
}
export async function notifyMany(userIds: (Types.ObjectId | string)[], input: Input) { return dispatch(userIds, input); }
