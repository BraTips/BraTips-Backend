import { Schema, model, type Document, Types } from 'mongoose';
export interface IPushSubscription extends Document { userId: Types.ObjectId; endpoint: string; p256dh: string; auth: string; userAgent?: string; failures: number; lastSuccessAt?: Date; createdAt: Date }
const schema = new Schema<IPushSubscription>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  endpoint: { type: String, required: true, unique: true },
  p256dh: { type: String, required: true }, auth: { type: String, required: true },
  userAgent: { type: String, maxlength: 300 }, failures: { type: Number, default: 0 }, lastSuccessAt: Date
}, { timestamps: true });
export const PushSubscription = model<IPushSubscription>('PushSubscription', schema);
