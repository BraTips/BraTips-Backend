import { Schema, model } from 'mongoose';

/** A bookmaker "booking code" (for example a SportyBet share code) that an admin built from our picks and pasted in. */
export interface IBookingCode {
  date: string; kind: 'bet-of-day' | 'accumulator' | 'other'; label: string; bookmaker: string; code: string; url?: string; note?: string; createdAt: Date;
}
const schema = new Schema<IBookingCode>({
  date: { type: String, required: true, index: true },
  kind: { type: String, enum: ['bet-of-day', 'accumulator', 'other'], default: 'bet-of-day' },
  label: { type: String, trim: true, maxlength: 60, default: '' },
  bookmaker: { type: String, trim: true, maxlength: 30, default: 'SportyBet' },
  code: { type: String, required: true, trim: true },
  url: { type: String, trim: true, maxlength: 300 },
  note: { type: String, trim: true, maxlength: 160 }
}, { timestamps: true });
schema.index({ date: 1, bookmaker: 1, code: 1 }, { unique: true });
export const BookingCode = model<IBookingCode>('BookingCode', schema);
