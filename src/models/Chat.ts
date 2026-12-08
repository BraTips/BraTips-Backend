import { Schema, model, type Document, Types } from 'mongoose';
export interface IChatMessage extends Document { matchId: Types.ObjectId; userId: Types.ObjectId; name: string; text: string; likes: Types.ObjectId[]; reports: Types.ObjectId[]; hidden: boolean; createdAt: Date }
const msg = new Schema<IChatMessage>({
  matchId: { type: Schema.Types.ObjectId, ref: 'Match', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, maxlength: 40 }, text: { type: String, required: true, maxlength: 300 },
  likes: [{ type: Schema.Types.ObjectId, ref: 'User' }], reports: [{ type: Schema.Types.ObjectId, ref: 'User' }], hidden: { type: Boolean, default: false }
}, { timestamps: { createdAt: true, updatedAt: false } });
msg.index({ matchId: 1, createdAt: -1 });
export const ChatMessage = model<IChatMessage>('ChatMessage', msg);

export interface IMatchReaction extends Document { matchId: Types.ObjectId; emoji: string; count: number }
const rx = new Schema<IMatchReaction>({ matchId: { type: Schema.Types.ObjectId, ref: 'Match', required: true }, emoji: { type: String, required: true }, count: { type: Number, default: 0 } });
rx.index({ matchId: 1, emoji: 1 }, { unique: true });
export const MatchReaction = model<IMatchReaction>('MatchReaction', rx);
