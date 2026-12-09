import { Schema, model, type Document } from 'mongoose';

export interface IMarketingSettings extends Document {
  key: 'global';
  telegramEnabled: boolean;
  telegramChannel?: string;
  morningHourUtc: number;
  resultsHourUtc: number;
  morningPickCount: number;
  streakThreshold: number;
  digestEnabled: boolean;
  digestHourUtc: number;
  remindersEnabled: boolean;
  premiumChannelEnabled: boolean;
  premiumChatId?: string;
  premiumChannelName?: string;
  telegramLiveEnabled?: boolean; liveLeagues?: string; telegramPublicUrl?: string; whatsappChannelUrl?: string; weeklyRecapEnabled?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const settings = new Schema<IMarketingSettings>({
  key: { type: String, enum: ['global'], default: 'global', unique: true },
  telegramEnabled: { type: Boolean, default: false },
  // @channelusername or numeric chat id (-100...). The bot must be an admin of the channel.
  telegramChannel: { type: String, trim: true },
  morningHourUtc: { type: Number, default: 8, min: 0, max: 23 },
  resultsHourUtc: { type: Number, default: 23, min: 0, max: 23 },
  morningPickCount: { type: Number, default: 5, min: 1, max: 10 },
  streakThreshold: { type: Number, default: 5, min: 3, max: 20 },
  digestEnabled: { type: Boolean, default: false },
  digestHourUtc: { type: Number, default: 7, min: 0, max: 23 },
  remindersEnabled: { type: Boolean, default: true },
  // Private Premium group or channel (numeric id, -100...). The bot must be an admin that can invite and ban users.
  premiumChannelEnabled: { type: Boolean, default: false },
  premiumChatId: { type: String, trim: true },
  premiumChannelName: { type: String, trim: true, default: 'BraTipsters Premium' },
  // Live match-day posts (goals and full time) to the public channel: only for games we have a pick on, plus leagues listed here (comma separated names).
  telegramLiveEnabled: { type: Boolean, default: false }, liveLeagues: { type: String, trim: true },
  // Public join links shown on the website (t.me/... and the WhatsApp channel link).
  telegramPublicUrl: { type: String, trim: true }, whatsappChannelUrl: { type: String, trim: true },
  weeklyRecapEnabled: { type: Boolean, default: true }
}, { timestamps: true });
export const MarketingSettings = model<IMarketingSettings>('MarketingSettings', settings);
export async function getMarketingSettings() {
  return (await MarketingSettings.findOne({ key: 'global' })) || (await MarketingSettings.create({ key: 'global' }));
}

export type PostKind = 'morning' | 'results' | 'bet' | 'streak' | 'digest' | 'reminder' | 'test';
export interface IMarketingPost extends Document {
  key: string; kind: PostKind; channel: 'telegram' | 'email' | 'in-app';
  status: 'sent' | 'failed' | 'skipped'; text?: string; error?: string; recipients?: number; createdAt: Date;
}
const post = new Schema<IMarketingPost>({
  // Dedupe key, e.g. morning:2026-12-06 or streak:<userId>:10
  key: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['morning', 'results', 'streak', 'digest', 'reminder', 'test'], required: true, index: true },
  channel: { type: String, enum: ['telegram', 'email', 'in-app'], required: true },
  status: { type: String, enum: ['sent', 'failed', 'skipped'], required: true },
  text: String, error: String, recipients: Number
}, { timestamps: true });
post.index({ createdAt: -1 });
export const MarketingPost = model<IMarketingPost>('MarketingPost', post);
