import { Schema, model, type Document, Types } from 'mongoose';

export type AiDecisionStatus = 'decided' | 'skipped' | 'failed' | 'fallback';

export interface IAiDecision extends Document {
  matchId?: Types.ObjectId;
  gameId?: Types.ObjectId;
  sport?: string;
  fixture: string;
  horizon?: 'daily' | 'weekly';
  kind: 'selection' | 'lineup-check' | 'tipster';
  status: AiDecisionStatus;
  aiModel?: string;
  summary?: string;
  picks: Array<{ candidateId: string; market: string; tier: 'free' | 'premium'; confidence: number; probability: number; analysis: string; keyFactors: string[] }>;
  rejected?: Array<{ candidateId: string; reason: string }>;
  candidateCount: number;
  error?: string;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  createdAt: Date;
  updatedAt: Date;
}

const pick = new Schema({
  candidateId: String, market: String, tier: { type: String, enum: ['free', 'premium'] }, confidence: Number, probability: Number, analysis: String, keyFactors: [String]
}, { _id: false });

const schema = new Schema<IAiDecision>({
  matchId: { type: Schema.Types.ObjectId, ref: 'Match', index: true },
  gameId: { type: Schema.Types.ObjectId, ref: 'SportGame', index: true },
  sport: { type: String, default: 'football', index: true },
  fixture: String,
  horizon: { type: String, enum: ['daily', 'weekly'] },
  kind: { type: String, enum: ['selection', 'lineup-check', 'tipster'], default: 'selection', index: true },
  status: { type: String, enum: ['decided', 'skipped', 'failed', 'fallback'], required: true, index: true },
  aiModel: String,
  summary: String,
  picks: { type: [pick], default: [] },
  rejected: { type: [{ candidateId: String, reason: String }], default: [] },
  candidateCount: { type: Number, default: 0 },
  error: String,
  usage: { input_tokens: Number, output_tokens: Number, total_tokens: Number }
}, { timestamps: true });

schema.index({ matchId: 1, kind: 1, createdAt: -1 });
schema.index({ createdAt: -1 });
export const AiDecision = model<IAiDecision>('AiDecision', schema);
