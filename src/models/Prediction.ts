import { Schema, model, type Document, Types } from "mongoose";
export type PredictionStatus = "pending" | "published" | "won" | "lost" | "void";
export interface IPrediction extends Document {
  tipsterId?: Types.ObjectId; matchId?: Types.ObjectId; fixture: string; league?: string; prediction: string;
  odds: number; isPremium?: boolean; confidence?: number; analysis?: string; status: PredictionStatus; profit?: number;
  publishedAt?: Date; resultAt?: Date; currentStreak?: number; seeded?: boolean; systemGenerated?: boolean; source?: string; modelVersion?: string; modelScore?: number; expectedValue?: number; modelAgreement?: number; horizon?: 'daily'|'weekly'; oddsSource?: 'bookmaker'|'model-fair'; unpriced?: boolean; sport?: 'football'|'nba'|'nfl'|'mlb'; gameId?: Types.ObjectId; selectionMeta?: { type: 'ml'|'spread'|'total'; side: 'home'|'away'|'over'|'under'; line?: number }; aiControlled?: boolean; aiModel?: string; aiProbability?: number; keyFactors?: string[]; aiReview?: { verdict: 'confirmed'|'caution'; note?: string; checkedAt: Date; previousConfidence?: number }; favNotifiedAt?: Date; createdAt: Date; updatedAt: Date;
}
const schema = new Schema<IPrediction>({
  tipsterId: { type: Schema.Types.ObjectId, ref: "User", index: true }, matchId: { type: Schema.Types.ObjectId, ref: "Match" },
  fixture: { type: String, required: true, trim: true }, league: String, prediction: { type: String, required: true }, odds: { type: Number, required: true, min: 1 }, isPremium: { type: Boolean, default: false, index: true },
  confidence: { type: Number, min: 0, max: 100 }, analysis: String,
  status: { type: String, enum: ["pending", "published", "won", "lost", "void"], default: "pending", index: true }, profit: Number, publishedAt: Date, favNotifiedAt: Date, resultAt: Date, currentStreak: { type: Number, default: 0, min: 0 }, seeded: { type: Boolean, default: false, index: true }, systemGenerated: { type: Boolean, default: false, index: true }, source: { type: String, default: "tipster" }, modelVersion: String, modelScore: Number, expectedValue: Number, modelAgreement: Number, horizon: { type: String, enum: ["daily","weekly"] }, oddsSource: { type: String, enum: ["bookmaker","model-fair"], default: 'bookmaker' },
  // Set at settlement when the odds were our own estimate: counts for win rate, never for profit, return or average odds.
  unpriced: Boolean,
  sport: { type: String, enum: ['football','nba','nfl','mlb','nhl','tennis','mma'], default: 'football', index: true }, gameId: { type: Schema.Types.ObjectId, ref: 'SportGame', index: true },
  selectionMeta: { type: { type: String, enum: ['ml','spread','total'] }, side: { type: String, enum: ['home','away','over','under'] }, line: Number },
  aiControlled: { type: Boolean, default: false, index: true }, aiModel: String, aiProbability: Number, keyFactors: { type: [String], default: undefined },
  aiReview: { verdict: { type: String, enum: ['confirmed','caution'] }, note: String, checkedAt: Date, previousConfidence: Number }
}, { timestamps: true });
schema.index({status:1,publishedAt:-1,createdAt:-1});
schema.index({matchId:1,status:1});
schema.index({tipsterId:1,status:1,publishedAt:-1});
schema.index({systemGenerated:1,horizon:1,publishedAt:-1});
schema.index({matchId:1,systemGenerated:1,horizon:1,prediction:1});
/** Fields that decide what a pick is. Once the match kicks off they can no longer change. */
export const LOCKED_FIELDS = ['prediction', 'odds', 'matchId', 'isPremium', 'gameId', 'selectionMeta'] as const;
export class PickLockedError extends Error { statusCode = 409; constructor() { super('This pick is locked: the match has kicked off, so the selection and odds can no longer change.'); } }

schema.pre('save', async function () {
  if (this.isNew || !LOCKED_FIELDS.some((f) => this.isModified(f))) return;
  if (!['published', 'won', 'lost', 'void'].includes(String(this.get('status')))) return;
  const kickoff = await pickKickoff(this);
  if (kickoff && kickoff.getTime() <= Date.now()) throw new PickLockedError();
});

async function pickKickoff(doc: any): Promise<Date | null> {
  if (doc.gameId) { const g: any = await model('SportGame').findById(doc.gameId).select('kickoff').lean(); if (g?.kickoff) return new Date(g.kickoff); }
  const id = doc.matchId;
  if (!id) return null;
  const m: any = await model('Match').findById(id).select('kickoff').lean();
  return m?.kickoff ? new Date(m.kickoff) : null;
}

export const Prediction = model<IPrediction>("Prediction", schema);
