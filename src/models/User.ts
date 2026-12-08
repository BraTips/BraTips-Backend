import { Schema, model, type Document } from "mongoose";

export type UserRole = "user" | "admin" | "tipster";
export type UserStatus = "active" | "suspended";

export interface IUser extends Document {
  alertPrefs?: { goals?: boolean; results?: boolean; picks?: boolean; tipsters?: boolean };
  streak?: { count: number; best: number; lastDay?: string; lastRewardAt?: Date; rewards: number };
  lastHomeSeenAt?: Date; weeklyRecapAt?: Date;
  email: string; passwordHash: string; name: string;
  role: UserRole; status: UserStatus; seeded?: boolean;
  referralCode?: string; referredBy?: import('mongoose').Types.ObjectId; premiumUntil?: Date; marketingOptIn?: boolean; lastDigestAt?: Date; telegramUserId?: string; telegramUsername?: string; telegramJoinedAt?: Date; favoriteTeams?: import('mongoose').Types.ObjectId[]; favoriteLeagues?: import('mongoose').Types.ObjectId[]; monthlyStakeLimit?: number; pendingStakeLimit?: number; pendingLimitAt?: Date; breakUntil?: Date; createdAt: Date; updatedAt: Date;
}
const schema = new Schema<IUser>({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  passwordHash: { type: String, required: true, select: false },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  role: { type: String, enum: ["user", "admin", "tipster"], default: "user", index: true },
  status: { type: String, enum: ["active", "suspended"], default: "active", index: true },
  seeded: { type: Boolean, default: false, index: true },
  referralCode: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
  referredBy: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  // Premium access granted outside a paid subscription (referral rewards).
  premiumUntil: { type: Date, index: true },
  // Opt-in only: morning digest emails.
  marketingOptIn: { type: Boolean, default: false, index: true },
  lastDigestAt: Date,
  // Premium Telegram channel membership, set when the bot approves the user's join request.
  telegramUserId: { type: String, index: true, sparse: true },
  telegramUsername: String,
  telegramJoinedAt: Date,
  // Alerts when a pick is published for these teams or competitions.
  favoriteTeams: [{ type: Schema.Types.ObjectId, ref: 'Team' }],
  favoriteLeagues: [{ type: Schema.Types.ObjectId, ref: 'League' }],
  // Safer betting: a monthly cap on stakes logged in My bets, and a self-set break.
  monthlyStakeLimit: { type: Number, min: 0 },
  pendingStakeLimit: { type: Number, min: 0 },
  pendingLimitAt: Date,
  breakUntil: Date,
  // Alert categories. Missing = on, so existing members get alerts until they switch a category off.
  alertPrefs: { goals: { type: Boolean }, results: { type: Boolean }, picks: { type: Boolean }, tipsters: { type: Boolean } },
  // Daily Bet of the Day check-in streak (days are UTC dates, YYYY-MM-DD).
  streak: { count: { type: Number, default: 0 }, best: { type: Number, default: 0 }, lastDay: String, lastRewardAt: Date, rewards: { type: Number, default: 0 } },
  lastHomeSeenAt: Date,
  weeklyRecapAt: Date
}, { timestamps: true });
schema.index({ favoriteTeams: 1 });
schema.index({ favoriteLeagues: 1 });
export const User = model<IUser>("User", schema);