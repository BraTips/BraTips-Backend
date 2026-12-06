import { Schema, model, type Document, Types } from "mongoose";
export type PredictionStatus = "pending" | "published" | "won" | "lost" | "void";
export interface IPrediction extends Document {
  tipsterId?: Types.ObjectId; matchId?: Types.ObjectId; fixture: string; league?: string; prediction: string;
  odds: number; isPremium?: boolean; confidence?: number; analysis?: string; status: PredictionStatus; profit?: number;
  publishedAt?: Date; resultAt?: Date; currentStreak?: number; seeded?: boolean; systemGenerated?: boolean; source?: string; modelVersion?: string; modelScore?: number; expectedValue?: number; modelAgreement?: number; horizon?: 'daily'|'weekly'; oddsSource?: 'bookmaker'|'model-fair'; sport?: 'football'|'nba'|'nfl'|'mlb'; gameId?: Types.ObjectId; selectionMeta?: { type: 'ml'|'spread'|'total'; side: 'home'|'away'|'over'|'under'; line?: number }; aiControlled?: boolean; aiModel?: string; aiProbability?: number; keyFactors?: string[]; aiReview?: { verdict: 'confirmed'|'caution'; note?: string; checkedAt: Date; previousConfidence?: number }; createdAt: Date; updatedAt: Date;
}
const schema = new Schema<IPrediction>({
  tipsterId: { type: Schema.Types.ObjectId, ref: "User", index: true }, matchId: { type: Schema.Types.ObjectId, ref: "Match" },
  fixture: { type: String, required: true, trim: true }, league: String, prediction: { type: String, required: true }, odds: { type: Number, required: true, min: 1 }, isPremium: { type: Boolean, default: false, index: true },
  confidence: { type: Number, min: 0, max: 100 }, analysis: String,
  status: { type: String, enum: ["pending", "published", "won", "lost", "void"], default: "pending", index: true }, profit: Number, publishedAt: Date, resultAt: Date, currentStreak: { type: Number, default: 0, min: 0 }, seeded: { type: Boolean, default: false, index: true }, systemGenerated: { type: Boolean, default: false, index: true }, source: { type: String, default: "tipster" }, modelVersion: String, modelScore: Number, expectedValue: Number, modelAgreement: Number, horizon: { type: String, enum: ["daily","weekly"] }, oddsSource: { type: String, enum: ["bookmaker","model-fair"], default: 'bookmaker' },
  sport: { type: String, enum: ['football','nba','nfl','mlb'], default: 'football', index: true }, gameId: { type: Schema.Types.ObjectId, ref: 'SportGame', index: true },
  selectionMeta: { type: { type: String, enum: ['ml','spread','total'] }, side: { type: String, enum: ['home','away','over','under'] }, line: Number },
  aiControlled: { type: Boolean, default: false, index: true }, aiModel: String, aiProbability: Number, keyFactors: { type: [String], default: undefined },
  aiReview: { verdict: { type: String, enum: ['confirmed','caution'] }, note: String, checkedAt: Date, previousConfidence: Number }
}, { timestamps: true });
schema.index({status:1,publishedAt:-1,createdAt:-1});
schema.index({matchId:1,status:1});
schema.index({tipsterId:1,status:1,publishedAt:-1});
schema.index({systemGenerated:1,horizon:1,publishedAt:-1});
schema.index({matchId:1,systemGenerated:1,horizon:1,prediction:1});
export const Prediction = model<IPrediction>("Prediction", schema);
