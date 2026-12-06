import { Schema, model } from 'mongoose';

/** A bet the member says they placed: one pick (single) or several (accumulator). Settled from the picks' results. */
const leg = new Schema({
  predictionId: { type: Schema.Types.ObjectId, ref: 'Prediction', required: true },
  odds: { type: Number, required: true, min: 1 },
  prediction: String,
  fixture: String
}, { _id: false });

const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  legs: { type: [leg], validate: [(v: unknown[]) => v.length >= 1 && v.length <= 20, 'A slip has 1 to 20 picks'] },
  stake: { type: Number, required: true, min: 0.01, max: 100000 },
  combinedOdds: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ['open', 'won', 'lost', 'void'], default: 'open', index: true },
  returned: { type: Number, default: 0 },
  settledAt: Date
}, { timestamps: true });
schema.index({ userId: 1, createdAt: -1 });

export const UserSlip = model('UserSlip', schema);
