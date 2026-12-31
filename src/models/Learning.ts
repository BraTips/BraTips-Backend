import { Schema, model, type Document, Types } from 'mongoose';

/** One weekly learned correction for one sport. Old versions are kept so every trial row can be traced. */
export interface ILearnedModel extends Document {
  sport: string; version: string; weights: number[]; trainedOn: number; trainedAt: Date;
  backtest?: { picks: number; current: number; learned: number };
}
const learned = new Schema<ILearnedModel>({
  sport: { type: String, required: true, index: true }, version: { type: String, required: true, unique: true }, weights: { type: [Number], required: true },
  trainedOn: { type: Number, required: true }, trainedAt: { type: Date, required: true }, backtest: { picks: Number, current: Number, learned: Number }
});
learned.index({ sport: 1, trainedAt: -1 });
export const LearnedModel = model<ILearnedModel>('LearnedModel', learned);

/** Hidden trial: what the learned version would have said, saved before kickoff. Never changes or shows on a published pick. */
export interface ILearningTrial extends Document {
  predictionId: Types.ObjectId; eventId: string; sport: string; version: string; kickoff: Date; current: number; learned: number; market?: number;
}
const trial = new Schema<ILearningTrial>({
  predictionId: { type: Schema.Types.ObjectId, ref: 'Prediction', required: true, unique: true }, eventId: { type: String, required: true }, sport: { type: String, required: true, index: true },
  version: { type: String, required: true }, kickoff: { type: Date, required: true }, current: { type: Number, required: true }, learned: { type: Number, required: true }, market: Number
}, { timestamps: { createdAt: true, updatedAt: false } });
export const LearningTrial = model<ILearningTrial>('LearningTrial', trial);
