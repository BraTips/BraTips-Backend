import { Schema, model, type Document } from 'mongoose';

export type SportKey = 'nba' | 'nfl' | 'mlb' | 'nhl' | 'tennis' | 'mma';
type Side = { externalId?: string; name: string; abbr?: string; logo?: string };

/** NBA / NFL / MLB / NHL game, fed by the Python sports engine (ESPN schedule + model data). */
export interface ISportGame extends Document {
  sport: SportKey; externalId: string; league: string; kickoff: Date;
  status: 'scheduled' | 'live' | 'finished' | 'postponed' | 'cancelled';
  home: Side; away: Side; homeScore?: number; awayScore?: number; venue?: string;
  odds?: Record<string, unknown>; projection?: Record<string, unknown>;
  highlight?: { url: string; embedUrl: string; title?: string; source: string; channel?: string; manual?: boolean; fetchedAt?: Date };
  highlightTries?: number; highlightTriedAt?: Date;
  createdAt: Date; updatedAt: Date;
}

const side = new Schema({ externalId: String, name: String, abbr: String, logo: String }, { _id: false });
const schema = new Schema<ISportGame>({
  sport: { type: String, enum: ['nba', 'nfl', 'mlb', 'nhl', 'tennis', 'mma'], required: true, index: true },
  externalId: { type: String, required: true, unique: true },
  league: String,
  kickoff: { type: Date, required: true, index: true },
  status: { type: String, enum: ['scheduled', 'live', 'finished', 'postponed', 'cancelled'], default: 'scheduled', index: true },
  home: side, away: side, homeScore: Number, awayScore: Number, venue: String,
  odds: Schema.Types.Mixed, projection: Schema.Types.Mixed,
  highlight: { url: String, embedUrl: String, title: String, source: String, channel: String, manual: Boolean, fetchedAt: Date },
  highlightTries: { type: Number, default: 0 }, highlightTriedAt: Date
}, { timestamps: true });
schema.index({ sport: 1, kickoff: 1, status: 1 });
export const SportGame = model<ISportGame>('SportGame', schema);
