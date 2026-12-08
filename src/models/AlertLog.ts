import { Schema, model, type Document } from 'mongoose';
/** Dedupe keys for alerts already sent (e.g. goal:<matchId>:2-1). Rows expire after two weeks. */
export interface IAlertLog extends Document { key: string; createdAt: Date }
const schema = new Schema<IAlertLog>({ key: { type: String, required: true, unique: true }, createdAt: { type: Date, default: Date.now, expires: 14 * 86400 } });
export const AlertLog = model<IAlertLog>('AlertLog', schema);
/** True the first time a key is claimed, false if it was already used. */
export async function claimAlert(key: string): Promise<boolean> {
  try { await AlertLog.create({ key }); return true; } catch (e: any) { if (e?.code === 11000) return false; throw e; }
}
