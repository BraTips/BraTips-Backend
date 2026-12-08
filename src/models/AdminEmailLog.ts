import { Schema, model, type Document, type Types } from "mongoose";

export interface IAdminEmailLog extends Document {
  subject: string; audience: "selected" | "all" | "role" | "test"; role?: string; onlyOptedIn: boolean;
  total: number; sent: number; failed: number; status: "sending" | "done";
  sentBy?: Types.ObjectId; failedEmails: string[]; createdAt: Date; finishedAt?: Date;
}
const schema = new Schema<IAdminEmailLog>({
  subject: { type: String, required: true, maxlength: 200 },
  audience: { type: String, enum: ["selected", "all", "role", "test"], required: true },
  role: String, onlyOptedIn: { type: Boolean, default: true },
  total: { type: Number, default: 0 }, sent: { type: Number, default: 0 }, failed: { type: Number, default: 0 },
  status: { type: String, enum: ["sending", "done"], default: "sending" },
  sentBy: { type: Schema.Types.ObjectId, ref: "User" },
  failedEmails: { type: [String], default: [] }, finishedAt: Date
}, { timestamps: true });
export const AdminEmailLog = model<IAdminEmailLog>("AdminEmailLog", schema);
