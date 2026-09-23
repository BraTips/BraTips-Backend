import { Schema, model, Types } from 'mongoose';

export type DailyAccumulatorStatus = 'draft' | 'published' | 'won' | 'lost' | 'void';

export interface IDailyAccumulatorLeg {
  matchId: Types.ObjectId;
  prediction: string;
  odds?: number;
  confidence: number;
  risk: string;
  analysis: string;
  result?: 'won' | 'lost' | 'void';
}

export interface IDailyAccumulator {
  date: string;
  selectionCount: number;
  legs: IDailyAccumulatorLeg[];
  combinedOdds: number;
  averageConfidence: number;
  risk: string;
  model: string;
  status: DailyAccumulatorStatus;
  result?: 'won' | 'lost' | 'void';
  createdAt: Date;
  updatedAt: Date;
}

const legSchema = new Schema<IDailyAccumulatorLeg>({
  matchId: { type: Schema.Types.ObjectId, ref: 'Match', required: true },
  prediction: { type: String, required: true },
  odds: { type: Number, min: 1 },
  confidence: { type: Number, min: 0, max: 100, required: true },
  risk: { type: String, default: 'low' },
  analysis: { type: String, default: '' },
  result: { type: String, enum: ['won', 'lost', 'void'] }
}, { _id: false });

const schema = new Schema<IDailyAccumulator>({
  date: { type: String, required: true, index: true },
  selectionCount: { type: Number, required: true, min: 1, max: 10, index: true },
  legs: { type: [legSchema], required: true },
  combinedOdds: { type: Number, min: 1, required: true },
  averageConfidence: { type: Number, min: 0, max: 100, required: true },
  risk: { type: String, default: 'low' },
  model: { type: String, default: 'heuristic' },
  status: { type: String, enum: ['draft', 'published', 'won', 'lost', 'void'], default: 'published', index: true },
  result: { type: String, enum: ['won', 'lost', 'void'] }
}, { timestamps: true });

schema.index({ date: 1, selectionCount: 1 }, { unique: true });
schema.index({ status: 1, date: -1 });

export const DailyAccumulator = model<IDailyAccumulator>('DailyAccumulator', schema);
