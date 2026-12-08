import { Schema, model, type Document, Types } from 'mongoose';
export type GameOutcome = 'exact' | 'diff' | 'result' | 'miss';
export interface IGamePrediction extends Document { userId: Types.ObjectId; matchId: Types.ObjectId; home: number; away: number; points?: number; outcome?: GameOutcome; scoredAt?: Date; createdAt: Date }
const schema = new Schema<IGamePrediction>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  matchId: { type: Schema.Types.ObjectId, ref: 'Match', required: true, index: true },
  home: { type: Number, required: true, min: 0, max: 20 }, away: { type: Number, required: true, min: 0, max: 20 },
  points: Number, outcome: { type: String, enum: ['exact', 'diff', 'result', 'miss'] }, scoredAt: { type: Date, index: true }
}, { timestamps: true });
schema.index({ userId: 1, matchId: 1 }, { unique: true });
schema.index({ userId: 1, scoredAt: -1 });
export const GamePrediction = model<IGamePrediction>('GamePrediction', schema);
