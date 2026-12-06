import { Schema, model, type Document, Types } from 'mongoose';

export type SubscriptionStatus = 'incomplete'|'trialing'|'active'|'past_due'|'canceled'|'unpaid'|'paused'|'incomplete_expired';
export type SubscriptionPlan = 'lite'|'premium';

export interface ISubscription extends Document {
  userId: Types.ObjectId;
  plan: SubscriptionPlan;
  status: SubscriptionStatus;
  provider: 'stripe'|'paystack';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  stripePriceId?: string;
  paystackCustomerCode?: string;
  paystackSubscriptionCode?: string;
  paystackEmailToken?: string;
  paystackPlanCode?: string;
  interval?: 'month'|'year';
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  cancelAtPeriodEnd?: boolean;
  canceledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ISubscription>({
  userId:{type:Schema.Types.ObjectId,ref:'User',required:true,index:true},
  plan:{type:String,enum:['lite','premium'],required:true,index:true},
  status:{type:String,enum:['incomplete','trialing','active','past_due','canceled','unpaid','paused','incomplete_expired'],required:true,index:true},
  provider:{type:String,enum:['stripe','paystack'],default:'stripe',index:true},
  stripeCustomerId:{type:String,index:true},
  stripeSubscriptionId:{type:String,index:true,sparse:true},
  stripePriceId:String,
  paystackCustomerCode:{type:String,index:true,sparse:true},
  paystackSubscriptionCode:{type:String,index:true,sparse:true},
  paystackEmailToken:String,
  paystackPlanCode:String,
  interval:{type:String,enum:['month','year']},
  currentPeriodStart:Date,
  currentPeriodEnd:Date,
  cancelAtPeriodEnd:{type:Boolean,default:false},
  canceledAt:Date
},{timestamps:true});
schema.index({userId:1,status:1});
schema.index({stripeCustomerId:1,stripeSubscriptionId:1});
export const Subscription=model<ISubscription>('Subscription',schema);
