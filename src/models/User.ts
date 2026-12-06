import { Schema, model, type Document } from "mongoose";

export type UserRole = "user" | "admin" | "tipster";
export type UserStatus = "active" | "suspended";

export interface IUser extends Document {
  email: string; passwordHash: string; name: string;
  role: UserRole; status: UserStatus; seeded?: boolean;
  referralCode?: string; referredBy?: import('mongoose').Types.ObjectId; premiumUntil?: Date; marketingOptIn?: boolean; lastDigestAt?: Date; createdAt: Date; updatedAt: Date;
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
  lastDigestAt: Date
}, { timestamps: true });
export const User = model<IUser>("User", schema);