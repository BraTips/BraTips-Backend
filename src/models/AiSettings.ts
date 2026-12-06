import { Schema, model, type Document } from 'mongoose';

export interface IAiSettings extends Document {
  key: 'global';
  enabled: boolean;
  aiModel?: string;
  concurrency: number;
  maxMatchesPerRun: number;
  respectSkips: boolean;
  maxPicksPerMatch: number;
  maxProbabilityShift: number;
  cacheHours: number;
  lineupCheckEnabled: boolean;
  updatedBy?: string;
  updatedAt: Date;
  createdAt: Date;
}

const schema = new Schema<IAiSettings>({
  key: { type: String, enum: ['global'], default: 'global', unique: true },
  // When false, predictions fall back to the pure statistical ensemble.
  enabled: { type: Boolean, default: true },
  // Overrides OPENAI_MODEL when set.
  aiModel: { type: String, trim: true },
  concurrency: { type: Number, default: 4, min: 1, max: 16 },
  maxMatchesPerRun: { type: Number, default: 200, min: 1, max: 2000 },
  // When the AI says "skip" for a match, publish nothing for it.
  respectSkips: { type: Boolean, default: true },
  maxPicksPerMatch: { type: Number, default: 3, min: 1, max: 3 },
  // How far (0-1) the AI may move a selection's probability away from the ensemble.
  maxProbabilityShift: { type: Number, default: 0.12, min: 0, max: 0.3 },
  // Re-use an AI decision for the same match for this many hours (daily + weekly share one call).
  cacheHours: { type: Number, default: 6, min: 0, max: 72 },
  lineupCheckEnabled: { type: Boolean, default: true },
  updatedBy: String
}, { timestamps: true });

export const AiSettings = model<IAiSettings>('AiSettings', schema);

export async function getAiSettings() {
  return (await AiSettings.findOne({ key: 'global' })) || (await AiSettings.create({ key: 'global' }));
}
