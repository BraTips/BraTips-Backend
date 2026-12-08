import { Schema, model, type Document, Types } from "mongoose";
/** One footsim run stored next to the Poisson probabilities so the simulator can be scored on real results later. */
export interface ISimShadow extends Document {
  matchId: Types.ObjectId; mode: "shadow" | "blend"; weight: number; sims: number; engine: string; createdAt: Date;
  sim: { home: number; draw: number; away: number; over25: number; btts: number; xgHome: number; xgAway: number; goalsHome: number; goalsAway: number };
  poisson: { home: number; draw: number; away: number; over25: number; btts: number; lh: number; la: number };
}
const outcome = { home: Number, draw: Number, away: Number, over25: Number, btts: Number };
const schema = new Schema<ISimShadow>({
  matchId: { type: Schema.Types.ObjectId, ref: "Match", required: true, unique: true, index: true },
  mode: { type: String, enum: ["shadow", "blend"], required: true }, weight: { type: Number, default: 0 }, sims: Number, engine: String,
  sim: { ...outcome, xgHome: Number, xgAway: Number, goalsHome: Number, goalsAway: Number },
  poisson: { ...outcome, lh: Number, la: Number }
}, { timestamps: { createdAt: true, updatedAt: false } });
export const SimShadow = model<ISimShadow>("SimShadow", schema);
