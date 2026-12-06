import { Schema, model } from 'mongoose';

/** One document. Premium passes are one-off payments (mobile money or card) that add days of Premium. */
export interface IPass { days: number; price: number; label: string; enabled: boolean }
const passSchema = new Schema<IPass>({ days: { type: Number, required: true, min: 1, max: 366 }, price: { type: Number, required: true, min: 1 }, label: { type: String, required: true, trim: true, maxlength: 40 }, enabled: { type: Boolean, default: true } }, { _id: false });

const schema = new Schema({
  key: { type: String, default: 'default', unique: true },
  passesEnabled: { type: Boolean, default: true },
  passes: { type: [passSchema], default: () => [
    { days: 1, price: 10, label: 'Day pass', enabled: true },
    { days: 7, price: 35, label: 'Week pass', enabled: true },
    { days: 30, price: 99, label: '30-day pass', enabled: true }
  ] }
}, { timestamps: true });

export const BillingSettings = model('BillingSettings', schema);
export async function getBillingSettings() {
  return (await BillingSettings.findOne({ key: 'default' })) || BillingSettings.create({ key: 'default' });
}
