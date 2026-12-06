import { Router } from 'express';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth';
import { z } from 'zod';
import { BillingSettings, getBillingSettings } from '../models/BillingSettings';
import { Subscription } from '../models/Subscription';
import { StripeEvent } from '../models/StripeEvent';
import { createCheckout, createPortal, handleStripeEvent, plans, verifyStripeSignature } from '../services/stripeService';
import { env } from '../config/env';
import { User } from '../models/User';
import { createPassCheckout, listPasses } from '../services/passService';
import { PassPurchase } from '../models/PassPurchase';
import { createPaystackCheckout, createPaystackManageLink, handlePaystackEvent, paystackEnabled, paystackPlanPrices, paystackPlans, verifyPaystackSignature, verifyPaystackTransaction } from '../services/paystackService';

export const billingRouter=Router();

billingRouter.get('/plans',async(_req,res,next)=>{try{
  const provider=paystackEnabled()?'paystack':'stripe';
  const currency=provider==='paystack'?env.PAYSTACK_CURRENCY.toUpperCase():env.STRIPE_CURRENCY.toUpperCase();
  const prices=provider==='paystack'?await paystackPlanPrices():{};
  res.json({provider,currency,data:plans.map(p=>{
    const ps=paystackPlans.find(x=>x.id===p.id);
    if(provider==='paystack') return {id:p.id,name:p.name,description:p.description,currency,monthlyConfigured:Boolean(ps?.monthly),yearlyConfigured:Boolean(ps?.yearly),monthlyPrice:ps?.monthly?prices[ps.monthly]:undefined,yearlyPrice:ps?.yearly?prices[ps.yearly]:undefined};
    return {id:p.id,name:p.name,description:p.description,monthlyConfigured:Boolean(p.monthlyPriceId),yearlyConfigured:Boolean(p.yearlyPriceId)};
  })});
}catch(e){next(e)}});

billingRouter.get('/me',requireAuth,async(req:AuthRequest,res,next)=>{try{const [subscription,user]=await Promise.all([Subscription.findOne({userId:req.user!.id}).sort({createdAt:-1}),User.findById(req.user!.id).select('premiumUntil').lean()]);const premiumUntil=user?.premiumUntil&&new Date(user.premiumUntil)>new Date()?user.premiumUntil:null;res.json({data:{subscription,premiumUntil,active:Boolean(subscription&&['active','trialing'].includes(subscription.status))||Boolean(premiumUntil)}})}catch(e){next(e)}});

billingRouter.post('/checkout',requireAuth,async(req:AuthRequest,res,next)=>{try{
  const plan=req.body?.plan==='lite'?'lite':'premium';const interval=req.body?.interval==='year'?'year':'month';
  if(paystackEnabled()){
    const callbackUrl=String(req.body?.successUrl||`${env.WEB_URL}/subscription?success=1`);
    const session=await createPaystackCheckout(req.user!.id,plan,interval,callbackUrl);
    return res.json({data:{...session,provider:'paystack'}});
  }
  const successUrl=String(req.body?.successUrl||`${env.WEB_URL}/subscription?success=1`);const cancelUrl=String(req.body?.cancelUrl||`${env.WEB_URL}/subscription?canceled=1`);
  const session=await createCheckout(req.user!.id,plan,interval,successUrl,cancelUrl);res.json({data:{url:session.url,id:session.id,provider:'stripe'}});
}catch(e){next(e)}});

billingRouter.post('/portal',requireAuth,async(req:AuthRequest,res,next)=>{try{
  const latest=await Subscription.findOne({userId:req.user!.id}).sort({createdAt:-1});
  if(latest?.provider==='paystack') return res.json({data:await createPaystackManageLink(req.user!.id)});
  const returnUrl=String(req.body?.returnUrl||`${env.WEB_URL}/subscription`);const session=await createPortal(req.user!.id,returnUrl);res.json({data:{url:session.url}});
}catch(e){next(e)}});

// Premium passes: one-off mobile money or card payments that add days of Premium.
billingRouter.get('/passes',async(_req,res,next)=>{try{res.json({data:await listPasses()});}catch(e){next(e)}});
billingRouter.post('/passes/checkout',requireAuth,async(req:AuthRequest,res,next)=>{try{
  const days=Number(req.body?.days); if(!Number.isInteger(days)||days<1||days>366) return res.status(400).json({message:'Choose a pass'});
  res.json({data:await createPassCheckout(req.user!.id,days,`${env.WEB_URL}/subscription?pass=1`)});
}catch(e){next(e)}});
billingRouter.get('/passes/mine',requireAuth,async(req:AuthRequest,res,next)=>{try{
  res.json({data:await PassPurchase.find({userId:req.user!.id}).sort({createdAt:-1}).limit(20).select('days amount currency channel premiumUntil createdAt').lean()});
}catch(e){next(e)}});

// Paystack redirects back with ?reference=...; the page calls this to activate access immediately.
billingRouter.get('/paystack/verify',requireAuth,async(req:AuthRequest,res,next)=>{try{
  const reference=String(req.query.reference||'').trim(); if(!/^[A-Za-z0-9_\-.=]{6,100}$/.test(reference)) return res.status(400).json({message:'Invalid payment reference'});
  res.json({data:await verifyPaystackTransaction(reference,req.user!.id)});
}catch(e){next(e)}});

billingRouter.get('/webhook-health',requireAuth,async(_req,res,next)=>{try{
  const [lastProcessed,lastReceived,pending]=await Promise.all([
    StripeEvent.findOne({processedAt:{$exists:true}}).sort({processedAt:-1}).select('eventId type processedAt receivedAt'),
    StripeEvent.findOne().sort({receivedAt:-1}).select('eventId type processedAt receivedAt processingAt'),
    StripeEvent.countDocuments({processedAt:{$exists:false},processingAt:{$exists:true}})
  ]);
  res.json({data:{configured:Boolean(env.STRIPE_SECRET_KEY&&env.STRIPE_WEBHOOK_SECRET),endpoint:'/api/v1/billing/webhook',lastProcessed,lastReceived,pendingProcessingEvents:pending}});
}catch(e){next(e)}});

export async function stripeWebhook(req:any,res:any){
  try{
    const signature=String(req.headers['stripe-signature']||'');
    const event=verifyStripeSignature(req.body as Buffer,signature);
    const result=await handleStripeEvent(event);
    if(result.busy) return res.status(409).json({received:false,retry:true,message:'Webhook event is currently being processed.'});
    return res.status(200).json({received:true,...result});
  }catch(e:any){
    const message=e?.message||'Webhook error';
    const signatureError=/signature|raw request body|webhook secret|expired/i.test(message);
    return res.status(signatureError?400:500).json({message});
  }
}

export async function paystackWebhook(req:any,res:any){
  try{
    const event=verifyPaystackSignature(req.body as Buffer,String(req.headers['x-paystack-signature']||''));
    const result=await handlePaystackEvent(event,req.body as Buffer);
    if(result.busy) return res.status(409).json({received:false,retry:true});
    return res.status(200).json({received:true,...result});
  }catch(e:any){
    const message=e?.message||'Webhook error';
    return res.status(/signature|raw request body|secret/i.test(message)?400:500).json({message});
  }
}

/** Admin: Premium pass prices and recent pass sales. */
export const billingAdminRouter=Router();
billingAdminRouter.use(requireAuth,requireRole('admin'));
billingAdminRouter.get('/passes',async(_req,res,next)=>{try{
  const [settings,recent,totals]=await Promise.all([getBillingSettings(),PassPurchase.find().sort({createdAt:-1}).limit(25).populate('userId','name email').lean(),
    PassPurchase.aggregate([{$match:{createdAt:{$gte:new Date(Date.now()-30*86400000)}}},{$group:{_id:'$days',count:{$sum:1},amount:{$sum:'$amount'}}}])]);
  res.json({data:{settings,recent,last30Days:totals,currency:env.PAYSTACK_CURRENCY.toUpperCase(),paystackConfigured:Boolean(env.PAYSTACK_SECRET_KEY)}});
}catch(e){next(e)}});
billingAdminRouter.put('/passes',async(req,res,next)=>{try{
  const b=z.object({passesEnabled:z.boolean(),passes:z.array(z.object({days:z.coerce.number().int().min(1).max(366),price:z.coerce.number().min(1).max(100000),label:z.string().trim().min(1).max(40),enabled:z.boolean()})).max(6)}).parse(req.body);
  if(new Set(b.passes.map(p=>p.days)).size!==b.passes.length) return res.status(400).json({message:'Each pass needs a different number of days.'});
  await getBillingSettings();
  res.json({data:await BillingSettings.findOneAndUpdate({key:'default'},{$set:b},{new:true})});
}catch(e){next(e)}});
