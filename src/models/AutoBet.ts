import { Schema, model, type Document, Types } from 'mongoose';

/**
 * off: nothing runs. practice: bets are recorded with a virtual balance only.
 * alert: same as practice, plus a private Telegram message so the owner can place the bet by hand.
 * live: REAL MONEY on Pinnacle. Only POST /admin/auto-bet/live can set it, after checking the account and limits.
 */
export type AutoBetMode = 'off' | 'practice' | 'alert' | 'live';

export interface IAutoBetSettings {
  key: 'global'; mode: AutoBetMode; currency: string; startBankroll: number;
  stakePct: number; maxStake: number; maxRiskPct: number; maxBetsPerDay: number;
  minEdge: number; maxEdge: number; minOdds: number; maxOdds: number; maxOddsDropPct: number;
  liveMaxStake?: number; liveMaxDailyRisk?: number; liveCurrency?: string; stoppedReason?: string; stoppedAt?: Date;
  alertChatId?: string; lastRun?: { at: Date; placed: number; skipped: Record<string, number> };
}

const settings = new Schema<IAutoBetSettings>({
  key: { type: String, enum: ['global'], default: 'global', unique: true },
  mode: { type: String, enum: ['off', 'practice', 'alert', 'live'], default: 'off' },
  currency: { type: String, default: 'GHS' },
  startBankroll: { type: Number, default: 1000, min: 1 },
  stakePct: { type: Number, default: 1, min: 0.1, max: 5 },      // % of the current balance per bet
  maxStake: { type: Number, default: 50, min: 0.01 },            // hard cap in currency
  maxRiskPct: { type: Number, default: 5, min: 0.1, max: 25 },   // today's losses + every open stake, as % of balance
  maxBetsPerDay: { type: Number, default: 10, min: 1, max: 100 },
  minEdge: { type: Number, default: 0.03, min: 0, max: 1 },
  maxEdge: { type: Number, default: 0.2, min: 0, max: 5 },       // above this the model or price is probably wrong
  minOdds: { type: Number, default: 1.4, min: 1.01 },
  maxOdds: { type: Number, default: 4, min: 1.01 },
  maxOddsDropPct: { type: Number, default: 3, min: 0, max: 50 }, // vs the odds the pick was published at
  // Live limits are in the Pinnacle account's currency and have no defaults: the owner must choose them.
  liveMaxStake: { type: Number, min: 0.01 }, liveMaxDailyRisk: { type: Number, min: 0.01 }, liveCurrency: String,
  stoppedReason: String, stoppedAt: Date,
  alertChatId: String,
  lastRun: { at: Date, placed: Number, skipped: Schema.Types.Mixed }
}, { timestamps: true });
export const AutoBetSettings = model<IAutoBetSettings>('AutoBetSettings', settings);

export async function getAutoBetSettings() {
  return AutoBetSettings.findOneAndUpdate({ key: 'global' }, { $setOnInsert: { key: 'global' } }, { upsert: true, new: true, setDefaultsOnInsert: true });
}

/** placing: a real bet was sent but not confirmed yet. rejected: Pinnacle did not accept it, no money used. */
export type AutoBetStatus = 'placing' | 'rejected' | 'open' | 'won' | 'lost' | 'void';
export interface IAutoBet extends Document {
  matchId: Types.ObjectId; predictionId: Types.ObjectId; fixture: string; league?: string; kickoff: Date;
  prediction: string; selection: string; pickOdds: number; odds: number; bookmaker?: string; closingOdds?: number;
  probability: number; edge: number; stake: number; currency: string; status: AutoBetStatus; profit: number;
  real: boolean; uniqueRequestId?: string; eventId?: number; betId?: number; errorCode?: string;
  alertedAt?: Date; alertError?: string; settledAt?: Date; createdAt: Date; updatedAt: Date;
}
const bet = new Schema<IAutoBet>({
  // Unique: daily and weekly picks (or two server instances) can never bet the same match twice.
  matchId: { type: Schema.Types.ObjectId, ref: 'Match', required: true, unique: true },
  predictionId: { type: Schema.Types.ObjectId, ref: 'Prediction', required: true },
  fixture: { type: String, required: true }, league: String, kickoff: { type: Date, required: true, index: true },
  prediction: { type: String, required: true }, selection: { type: String, required: true },
  pickOdds: { type: Number, required: true }, odds: { type: Number, required: true }, bookmaker: String, closingOdds: Number,
  probability: { type: Number, required: true }, edge: { type: Number, required: true },
  stake: { type: Number, required: true, min: 0.01 }, currency: String,
  status: { type: String, enum: ['placing', 'rejected', 'open', 'won', 'lost', 'void'], default: 'open', index: true },
  real: { type: Boolean, default: false, index: true }, uniqueRequestId: String, eventId: Number, betId: Number, errorCode: String,
  profit: { type: Number, default: 0 }, alertedAt: Date, alertError: String, settledAt: Date
}, { timestamps: true });
export const AutoBet = model<IAutoBet>('AutoBet', bet);
