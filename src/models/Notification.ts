import { Schema, model, type Document, Types } from 'mongoose';
export type NotificationType='prediction'|'result'|'tipster'|'system'|'sync'|'reward'|'follow';
export interface INotification extends Document { userId:Types.ObjectId; type:NotificationType; title:string; message:string; link?:string; audience?:'member'|'admin'; read:boolean; createdAt:Date; updatedAt:Date; }
const schema=new Schema<INotification>({userId:{type:Schema.Types.ObjectId,ref:'User',required:true,index:true},type:{type:String,enum:['prediction','result','tipster','system','sync','reward','follow'],required:true,index:true},title:{type:String,required:true,maxlength:160},message:{type:String,required:true,maxlength:1000},link:String,audience:{type:String,enum:['member','admin'],default:'member',index:true},read:{type:Boolean,default:false,index:true}},{timestamps:true});
schema.index({userId:1,createdAt:-1}); schema.index({userId:1,read:1});
/** Admin-only housekeeping. Rows made before the audience field existed are recognised by their link or title. */
const LEGACY_ADMIN_LINKS=['/ai-performance','/tipsters/applications','/reports'];
const LEGACY_ADMIN_TITLES=[/^New order placed/i,/^New tipster application/i,/^Markets paused automatically/i];
export const adminAudienceFilter=()=>({$or:[{audience:'admin'},{audience:{$exists:false},$or:[{link:{$in:LEGACY_ADMIN_LINKS}},...LEGACY_ADMIN_TITLES.map((t)=>({title:t}))]}]});
/** Which notifications a signed-in person sees: the public site shows member ones, the Admin app (scope=admin) shows admin ones. */
export const audienceQuery=(scope:unknown,role?:string)=>scope==='admin'&&role==='admin'?adminAudienceFilter():{$nor:[adminAudienceFilter()]};
export const Notification=model<INotification>('Notification',schema);
