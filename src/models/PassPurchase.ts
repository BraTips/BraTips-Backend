import { Schema, model } from 'mongoose';

/** One row per paid pass. The unique reference makes the webhook and the callback grant days only once. */
const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reference: { type: String, required: true, unique: true },
  days: { type: Number, required: true },
  amount: { type: Number, required: true },
  currency: { type: String, required: true },
  channel: String,
  premiumUntil: Date
}, { timestamps: true });

export const PassPurchase = model('PassPurchase', schema);
