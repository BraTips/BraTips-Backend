import { Schema, model, type Document, Types } from 'mongoose';

export interface IReferral extends Document {
  referrerId: Types.ObjectId; referredId: Types.ObjectId; code: string;
  status: 'pending' | 'rewarded' | 'capped'; rewardDays: number; rewardedAt?: Date; createdAt: Date; updatedAt: Date;
}
const schema = new Schema<IReferral>({
  referrerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  referredId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  code: { type: String, required: true },
  status: { type: String, enum: ['pending', 'rewarded', 'capped'], default: 'pending', index: true },
  rewardDays: { type: Number, default: 7 },
  rewardedAt: Date
}, { timestamps: true });
schema.index({ referrerId: 1, status: 1, rewardedAt: -1 });
export const Referral = model<IReferral>('Referral', schema);
