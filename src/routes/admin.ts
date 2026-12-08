import { Router } from "express";
import { z } from "zod";
import { User } from "../models/User";
import { League } from "../models/League";
import { Season } from "../models/Season";
import { Team } from "../models/Team";
import { Match } from "../models/Match";
import { TipsterApplication } from "../models/TipsterApplication";
import { TipsterProfile } from "../models/TipsterProfile";
import { Prediction } from "../models/Prediction";
import { requireAuth, requireRole, type AuthRequest } from "../middleware/auth"; import { notify, notifyMany } from '../services/notificationService'; import { TipsterFollow } from '../models/TipsterFollow'; import { UserPick } from '../models/UserPick';
import { Subscription } from '../models/Subscription';
import { OddsSnapshot } from '../models/OddsSnapshot';
import { getEmailSettings, saveEmailSettings, sendTestEmail, sendTipsterApplicationEmail, sendUserAccountStatusEmail, verifyEmailConfiguration } from '../services/emailService';
import { runWeeklySync, runSync, runCustomSync, startCustomSync, startPredictionGeneration, runHistoryBackfill } from '../services/scheduler';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole("admin"));
const id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid MongoDB id");
const leagueBody = z.object({ externalId:z.string().optional(), name:z.string().min(1).max(120), country:z.string().min(1).max(100), logo:z.string().url().optional().or(z.literal("")), active:z.boolean().optional() });
const seasonBody = z.object({ leagueId:id, externalId:z.string().optional(), name:z.string().min(1).max(100), startDate:z.coerce.date().optional(), endDate:z.coerce.date().optional(), active:z.boolean().optional() });
const teamBody = z.object({ externalId:z.string().optional(), name:z.string().min(1).max(120), shortName:z.string().max(50).optional(), country:z.string().max(100).optional(), logo:z.string().url().optional().or(z.literal("")), active:z.boolean().optional() });
const matchBody = z.object({ externalId:z.string().optional(), leagueId:id, seasonId:id.optional(), homeTeamId:id, awayTeamId:id, kickoff:z.coerce.date(), status:z.enum(["scheduled","live","finished","postponed","cancelled"]).optional(), homeScore:z.number().int().min(0).optional(), awayScore:z.number().int().min(0).optional(), venue:z.object({name:z.string().max(150).optional(),city:z.string().max(100).optional()}).optional() });
const predictionBody = z.object({ tipsterId:id, matchId:id.optional().or(z.literal("")), fixture:z.string().min(1).max(200), league:z.string().max(120).optional().or(z.literal("")), prediction:z.string().min(1).max(200), odds:z.coerce.number().min(1), isPremium:z.coerce.boolean().optional(), confidence:z.coerce.number().min(0).max(100).optional().or(z.literal("")), analysis:z.string().max(3000).optional().or(z.literal("")), status:z.enum(["pending","published","won","lost","void"]).optional(), profit:z.coerce.number().optional().or(z.literal("")), systemGenerated:z.coerce.boolean().optional(), source:z.string().optional(), horizon:z.enum(['daily','weekly']).optional() });

async function crud(model:any, body:any, req:any, res:any, next:any) { try { if(req.method==="GET"){const page=Math.max(Number(req.query.page)||1,1),limit=Math.min(Math.max(Number(req.query.limit)||25,1),100),search=typeof req.query.search==="string"?req.query.search.trim():"";const filter=search?{name:{$regex:search,$options:"i"}}:{};const [data,total]=await Promise.all([model.find(filter).sort({createdAt:-1}).skip((page-1)*limit).limit(limit),model.countDocuments(filter)]);return res.json({data,pagination:{page,limit,total,pages:Math.ceil(total/limit)}});} const parsed=body.parse(req.body); if(req.method==="POST") return res.status(201).json({data:await model.create(parsed)}); const found=await model.findById(req.params.id); if(!found)return res.status(404).json({message:"Record not found"}); if(req.method==="PATCH"){Object.assign(found,parsed);await found.save();return res.json({data:found});} if(req.method==="DELETE"){await model.findByIdAndDelete(req.params.id);return res.json({ok:true});} } catch(e){next(e);} }
for(const [path,model,body] of [["leagues",League,leagueBody],["seasons",Season,seasonBody],["teams",Team,teamBody],["matches",Match,matchBody]] as const){ adminRouter.get(`/${path}`, (req,res,next)=>crud(model,body,req,res,next)); adminRouter.post(`/${path}`, (req,res,next)=>crud(model,body,req,res,next)); adminRouter.patch(`/${path}/:id`, (req,res,next)=>crud(model,body,req,res,next)); adminRouter.delete(`/${path}/:id`, (req,res,next)=>crud(model,body,req,res,next)); }


adminRouter.get("/dashboard", async (_req,res,next)=>{ try { const [users,leagues,seasons,teams,matches,live,finished,tipsterPending,tipsters,predictions,approved,rejected,activeSubscriptions,pastDueSubscriptions,oddsSnapshots,subscriptionRevenue,openReports,urgentReports]=await Promise.all([User.countDocuments(),League.countDocuments(),Season.countDocuments(),Team.countDocuments(),Match.countDocuments(),Match.countDocuments({status:"live"}),Match.countDocuments({status:"finished"}),TipsterApplication.countDocuments({status:{ $in:["pending","under_review","more_info"]}}),TipsterProfile.countDocuments({active:true}),Prediction.countDocuments(),Prediction.countDocuments({status:"won"}),Prediction.countDocuments({status:"lost"}),Subscription.countDocuments({status:{ $in:["active","trialing"]}}),Subscription.countDocuments({status:"past_due"}),OddsSnapshot.countDocuments(),SubscriptionRevenue.aggregate([{$match:{status:'paid'}},{$group:{_id:'$currency',amount:{$sum:'$amount'}}}]),Report.countDocuments({status:{$in:["open","in_progress"]}}),Report.countDocuments({status:"open",priority:"high"})]); const totalSettled=approved+rejected; res.json({data:{users,leagues,seasons,teams,matches,live,finished,tipsterPending,tipsters,predictions,approvedPredictions:approved,lostPredictions:rejected,winRate:totalSettled?Math.round(approved/totalSettled*1000)/10:0,activeSubscriptions,pastDueSubscriptions,oddsSnapshots,subscriptionRevenue:subscriptionRevenue.reduce((sum:any,x:any)=>sum+Number(x.amount||0),0),subscriptionRevenueCurrency:subscriptionRevenue[0]?._id||'USD',openReports,urgentReports}}); } catch(e){next(e);} });

adminRouter.get("/users", async (req,res)=>{ const page=Math.max(Number(req.query.page)||1,1),limit=Math.min(Math.max(Number(req.query.limit)||25,1),100),search=typeof req.query.search==="string"?req.query.search.trim():"",role=typeof req.query.role==="string"?req.query.role:undefined; const filter:any=search?{$or:[{name:{$regex:search,$options:"i"}},{email:{$regex:search,$options:"i"}}]}:{}; if(role) filter.role=role; const [data,total]=await Promise.all([User.find(filter).select("-passwordHash").sort({createdAt:-1}).skip((page-1)*limit).limit(limit),User.countDocuments(filter)]); res.json({data,pagination:{page,limit,total,pages:Math.ceil(total/limit)}}); });
adminRouter.patch("/users/:id", async(req,res,next)=>{ try { const body=z.object({name:z.string().min(2).max(100).optional(),role:z.enum(["user","admin","tipster"]).optional(),status:z.enum(["active","suspended"]).optional()}).parse(req.body); const user=await User.findById(req.params.id).select("-passwordHash"); if(!user)return res.status(404).json({message:"User not found"}); const previous={role:user.role,status:user.status}; Object.assign(user,body); await user.save(); const shouldEmail=(body.role&&body.role!==previous.role)||(body.status&&body.status!==previous.status); const accountUpdateSent=shouldEmail?await sendUserAccountStatusEmail(user.email,user.name,user.role,user.status):undefined; res.json({data:user,email:shouldEmail?{accountUpdateSent}:undefined}); } catch(e){next(e);} });

adminRouter.get("/tipster-applications", async (req,res,next)=>{ try { const status=typeof req.query.status==="string"?req.query.status:undefined; const search=typeof req.query.search==="string"?req.query.search.trim():""; const filter:any={}; if(status) filter.status=status; if(search) filter.$or=[{username:{$regex:search,$options:"i"}},{bio:{$regex:search,$options:"i"}}]; const data=await TipsterApplication.find(filter).populate("userId","name email").populate("reviewedBy","name email").sort({createdAt:-1}).limit(200); res.json({data}); } catch(e){next(e);} });

adminRouter.get("/tipster-applications/:id", async(req,res)=>{ const item=await TipsterApplication.findById(req.params.id).populate("userId","name email"); if(!item)return res.status(404).json({message:"Application not found"}); res.json({data:item}); });

const reviewSchema=z.object({ action:z.enum(["under_review","approve","reject","more_info","suspend"]), adminNotes:z.string().max(3000).optional() });
adminRouter.patch("/tipster-applications/:id/review", async(req,res)=>{ const {action,adminNotes}=reviewSchema.parse(req.body); const application=await TipsterApplication.findById(req.params.id); if(!application)return res.status(404).json({message:"Application not found"}); const auth=req as AuthRequest; const now=new Date(); const map:any={under_review:"under_review",reject:"rejected",more_info:"more_info",suspend:"suspended",approve:"approved"}; application.status=map[action]; application.adminNotes=adminNotes; application.reviewedBy=auth.user!.id as any; application.reviewedAt=now; await application.save();
  if(action==="approve"){ const user=await User.findByIdAndUpdate(application.userId,{role:"tipster",status:"active"},{new:true}); if(!user)return res.status(404).json({message:"Applicant user not found"}); await TipsterProfile.findOneAndUpdate({userId:user._id},{userId:user._id,applicationId:application._id,username:application.username,bio:application.bio,country:application.country,expertise:application.expertise,profilePhoto:application.profilePhoto,socialLinks:application.socialLinks,active:true},{upsert:true,new:true,setDefaultsOnInsert:true}); }
  if(action==="suspend"){ await User.findByIdAndUpdate(application.userId,{status:"suspended"}); await TipsterProfile.findOneAndUpdate({userId:application.userId},{active:false}); }
  const applicant=await User.findById(application.userId).select('email name'); const reviewEmailSent=applicant?await sendTipsterApplicationEmail(applicant.email,applicant.name,application.status,adminNotes):false; res.json({data:application,email:{tipsterApplicationReviewSent:reviewEmailSent}}); });

adminRouter.get("/tipsters", async(_req,res)=>{ const data=await TipsterProfile.find().populate("userId","name email status").sort({createdAt:-1}); res.json({data}); });
adminRouter.get("/predictions", async(req,res)=>{ const status=typeof req.query.status==="string"?req.query.status:undefined; const filter=status?{status}:{}; const data=await Prediction.find(filter).populate("tipsterId","name email").populate("matchId").sort({createdAt:-1}).limit(200); res.json({data}); });
function cleanPrediction(parsed:any){ const out:any={...parsed}; if(out.matchId==="") delete out.matchId; if(out.league==="") delete out.league; if(out.confidence==="") delete out.confidence; if(out.analysis==="") delete out.analysis; if(out.profit==="") delete out.profit; return out; }
adminRouter.post("/predictions", async(req,res,next)=>{ try { const parsed=cleanPrediction(predictionBody.parse(req.body)); const created=await Prediction.create(parsed); res.status(201).json({data:created}); } catch(e){next(e);} });
adminRouter.patch("/predictions/:id", async(req,res,next)=>{ try { const parsed=cleanPrediction(predictionBody.partial().parse(req.body)); const found=await Prediction.findById(req.params.id); if(!found) return res.status(404).json({message:"Prediction not found"}); Object.assign(found,parsed); if(parsed.status==="won"||parsed.status==="lost") found.resultAt=new Date(); if(parsed.status==="published"&&!found.publishedAt) { found.publishedAt=new Date(); const followers=await TipsterFollow.find({tipsterId:found.tipsterId}).select('userId'); await notifyMany(followers.map(x=>x.userId),{type:'follow',title:'New pick from a tipster you follow',message:`A new prediction is available: ${found.fixture}.`,link:`/predictions/${found._id}`}); if(found.tipsterId) await notify(found.tipsterId,{type:'prediction',title:'Your prediction was published',message:`Your prediction for ${found.fixture} is now live.`,link:'/dashboard'}); } await found.save(); if(['won','lost','void'].includes(found.status)) { await settlePredictionRewards(String(found._id)); const pickStatus:any={won:'won',lost:'lost',void:'void'}; const picks=await UserPick.find({predictionId:found._id,status:'open'}); await UserPick.updateMany({predictionId:found._id,status:'open'},{$set:{status:pickStatus[found.status]}}); await notifyMany(picks.map(x=>x.userId),{type:'result',title:`Your pick is ${found.status}`,message:`${found.fixture}: ${found.prediction} was marked ${found.status}.`,link:'/dashboard'}); const followers=await TipsterFollow.find({tipsterId:found.tipsterId}).select('userId'); await notifyMany(followers.map(x=>x.userId),{type:'result',title:`Prediction ${found.status}`,message:`${found.fixture}: ${found.prediction} was marked ${found.status}.`,link:'/history'}); } res.json({data:found}); } catch(e){next(e);} });
adminRouter.delete("/predictions/:id", async(req,res)=>{ await Prediction.findByIdAndDelete(req.params.id); res.json({ok:true}); });
// --- Admin automation, rewards, AI picks and historical performance ---
import { SyncJob } from '../models/SyncJob';
import { RewardPeriod } from '../models/RewardPeriod';
import { TipsterReward } from '../models/TipsterReward';
import { TipsterWallet } from '../models/TipsterWallet';
import { WalletTransaction } from '../models/WalletTransaction';
import { WithdrawalRequest } from '../models/WithdrawalRequest';
import { Report } from '../models/Report';
import { SubscriptionRevenue } from '../models/SubscriptionRevenue';
import { RewardSettings } from '../models/RewardSettings';
import { BetOfDay } from '../models/BetOfDay';
import { calculateRewardPeriod, approveReward, makeRewardAvailable, settleWithdrawal, settlePredictionRewards, getRewardSettings, getTipsterWalletIntegrity } from '../services/rewardService';
import { generateBetOfDay, generateAccumulator, generateAllAccumulators } from '../services/aiBetService';
import { DailyAccumulator } from '../models/DailyAccumulator';
import { generateDailyPredictions, generateWeeklyPredictions } from '../services/predictionEngine';

const rewardAllocationBody=z.object({poolPercent:z.coerce.number().min(0).max(100),platformPercent:z.coerce.number().min(0).max(100)}).refine(x=>x.platformPercent+x.poolPercent===100,{message:'Shares must total 100%'});

adminRouter.get('/rewards/strategy',async(_req,res,next)=>{try{res.json({data:await getRewardSettings()});}catch(e){next(e)}});
const rewardSettingsBody=z.object({platformSharePercent:z.coerce.number().min(0).max(100),tipsterPoolPercent:z.coerce.number().min(0).max(100),minSettledPredictions:z.coerce.number().int().min(1),minMonthlySettledPredictions:z.coerce.number().int().min(1),minWithdrawal:z.coerce.number().positive(),currency:z.string().min(3).max(10)}).refine(x=>x.platformSharePercent+x.tipsterPoolPercent===100,{message:'Shares must total 100%'});
adminRouter.patch('/rewards/strategy',async(req,res,next)=>{try{const b=rewardSettingsBody.parse(req.body);const item=await RewardSettings.findOneAndUpdate({singletonKey:'default'},{$set:b,$setOnInsert:{singletonKey:'default'}},{upsert:true,new:true,setDefaultsOnInsert:true});res.json({data:item});}catch(e){next(e)}});

adminRouter.get('/rewards/periods',async(_req,res,next)=>{try{const data=await RewardPeriod.find().sort({startDate:-1}).limit(24);res.json({data});}catch(e){next(e)}});
adminRouter.post('/rewards/periods/calculate',async(req,res,next)=>{try{const key=typeof req.body?.month==='string'?req.body.month:'';const settings=await getRewardSettings();const allocation=rewardAllocationBody.parse({poolPercent:req.body?.tipsterPoolPercent??settings.tipsterPoolPercent,platformPercent:req.body?.platformSharePercent??settings.platformSharePercent});res.json({data:await calculateRewardPeriod(key,allocation)});}catch(e){next(e)}});
adminRouter.get('/rewards',async(req,res,next)=>{try{const periodId=typeof req.query.periodId==='string'?req.query.periodId:undefined;const status=typeof req.query.status==='string'?req.query.status:undefined;const filter:any={};if(periodId)filter.periodId=periodId;if(status)filter.status=status;const data=await TipsterReward.find(filter).populate({path:'tipsterId',populate:{path:'userId',select:'name email'}}).populate('periodId').sort({amount:-1,createdAt:-1}).limit(500);res.json({data});}catch(e){next(e)}});
adminRouter.get('/rewards/revenue',async(req,res,next)=>{try{
  const days=Math.min(Math.max(Number(req.query.days)||90,7),730); const since=new Date(Date.now()-days*86400000);
  const [total,byCurrency,byMonth]=await Promise.all([
    SubscriptionRevenue.aggregate([{$match:{status:'paid',paidAt:{$gte:since}}},{$group:{_id:null,amount:{$sum:'$amount'},count:{$sum:1}}}]),
    SubscriptionRevenue.aggregate([{$match:{status:'paid',paidAt:{$gte:since}}},{$group:{_id:'$currency',amount:{$sum:'$amount'},count:{$sum:1}}}]),
    SubscriptionRevenue.aggregate([{$match:{status:'paid',paidAt:{$gte:since}}},{$group:{_id:{$dateToString:{format:'%Y-%m',date:'$paidAt'}},amount:{$sum:'$amount'},count:{$sum:1}}},{$sort:{_id:-1}}]).allowDiskUse(true)
  ]);
  res.json({data:{total:total[0]||{amount:0,count:0},byCurrency,byMonth}});
}catch(e){next(e)}});
adminRouter.get('/rewards/summary',async(_req,res,next)=>{try{
  const [periods,rewards,pendingWithdrawals,paidWithdrawals]=await Promise.all([
    RewardPeriod.find().sort({startDate:-1}).limit(12),
    TipsterReward.aggregate([{$group:{_id:'$status',amount:{$sum:'$amount'},count:{$sum:1}}}]),
    WithdrawalRequest.aggregate([{$match:{status:{$in:['pending','approved']}}},{$group:{_id:null,amount:{$sum:'$amount'},count:{$sum:1}}}]),
    WithdrawalRequest.aggregate([{$match:{status:'paid'}},{$group:{_id:null,amount:{$sum:'$amount'},count:{$sum:1}}}])
  ]);
  res.json({data:{periods,rewards,pendingWithdrawals:pendingWithdrawals[0]||{amount:0,count:0},paidWithdrawals:paidWithdrawals[0]||{amount:0,count:0}}});
}catch(e){next(e)}});

adminRouter.patch('/rewards/:id/approve',async(req,res,next)=>{try{res.json({data:await approveReward(req.params.id)});}catch(e){next(e)}});
adminRouter.patch('/rewards/:id/available',async(req,res,next)=>{try{res.json({data:await makeRewardAvailable(req.params.id)});}catch(e){next(e)}});
adminRouter.get('/wallets',async(_req,res,next)=>{try{const data=await TipsterWallet.find().populate({path:'tipsterId',populate:{path:'userId',select:'name email'}}).sort({availableBalance:-1});res.json({data});}catch(e){next(e)}});
adminRouter.get('/wallets/:tipsterId/integrity',async(req,res,next)=>{try{const wallet=await TipsterWallet.findById(req.params.tipsterId);if(!wallet)return res.status(404).json({message:'Tipster wallet not found'});const profile=await TipsterProfile.findById(wallet.tipsterId).select('userId');if(!profile)return res.status(404).json({message:'Tipster profile not found'});res.json({data:await getTipsterWalletIntegrity(String(profile.userId))});}catch(e){next(e)}});
adminRouter.get('/withdrawals',async(req,res,next)=>{try{const status=typeof req.query.status==='string'?req.query.status:undefined;const filter:any=status?{status}:{};const data=await WithdrawalRequest.find(filter).populate({path:'tipsterId',populate:{path:'userId',select:'name email username'}}).sort({createdAt:-1}).limit(500);res.json({data});}catch(e){next(e)}});
const withdrawalAdminBody=z.object({status:z.enum(['approved','paid','rejected']),adminNote:z.string().max(500).optional()});
adminRouter.patch('/withdrawals/:id',async(req,res,next)=>{try{const b=withdrawalAdminBody.parse(req.body);res.json({data:await settleWithdrawal(req.params.id,b.status,b.adminNote)});}catch(e){next(e)}});

adminRouter.get('/reports',async(req,res,next)=>{try{
  const status=typeof req.query.status==='string'?req.query.status:undefined;
  const category=typeof req.query.category==='string'?req.query.category:undefined;
  const priority=typeof req.query.priority==='string'?req.query.priority:undefined;
  const search=typeof req.query.search==='string'?req.query.search.trim():'';
  const filter:any={};
  if(status) filter.status=status;
  if(category) filter.category=category;
  if(priority) filter.priority=priority;
  if(search) filter.$or=[{subject:{$regex:search,$options:'i'}},{description:{$regex:search,$options:'i'}}];
  const [data,openCount,inProgressCount]=await Promise.all([
    Report.find(filter).populate('reporterId','name email role').sort({createdAt:-1}).limit(500),
    Report.countDocuments({status:'open'}),
    Report.countDocuments({status:'in_progress'})
  ]);
  res.json({data,summary:{open:openCount,inProgress:inProgressCount}});
}catch(e){next(e)}});
adminRouter.get('/reports/:id',async(req,res,next)=>{try{const item=await Report.findById(req.params.id).populate('reporterId','name email role').populate('resolvedBy','name email');if(!item)return res.status(404).json({message:'Report not found'});res.json({data:item});}catch(e){next(e)}});
const reportAdminBody=z.object({status:z.enum(['open','in_progress','resolved','rejected','closed']).optional(),priority:z.enum(['low','medium','high']).optional(),adminNote:z.string().max(2000).optional()});
adminRouter.patch('/reports/:id',async(req,res,next)=>{try{
  const b=reportAdminBody.parse(req.body);
  const item=await Report.findById(req.params.id);
  if(!item)return res.status(404).json({message:'Report not found'});
  const auth=req as AuthRequest;
  if(b.status){item.status=b.status; if(['resolved','rejected','closed'].includes(b.status)){item.resolvedBy=auth.user!.id as any;item.resolvedAt=new Date();}}
  if(b.priority) item.priority=b.priority;
  if(b.adminNote!==undefined) item.adminNote=b.adminNote;
  await item.save();
  await notify(item.reporterId,{type:'system',title:'Update on your report',message:`"${item.subject}" is now ${item.status.replace('_',' ')}.`});
  res.json({data:item});
}catch(e){next(e)}});

adminRouter.get('/sync/status',async(_req,res,next)=>{try{const [latest,history]=await Promise.all([SyncJob.findOne().sort({startedAt:-1}),SyncJob.find().sort({startedAt:-1}).limit(30)]);res.json({data:{latest,history}});}catch(e){next(e)}});
adminRouter.post('/sync/run',async(req,res,next)=>{try{const type=req.body?.type==='live'?'live':'daily';const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);const job=await runSync(type,date);res.json({data:job});}catch(e){next(e)}});
adminRouter.post('/sync/run-daily',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);const job=await runSync('daily',date);const picks=await generateBetOfDay(date).catch(()=>[]);res.json({data:{job,picks}});}catch(e){next(e)}});
adminRouter.post('/sync/backfill-history',async(req,res,next)=>{try{const days=Math.min(Math.max(Number(req.body?.days)||365,7),1095);res.json({data:{job:await runHistoryBackfill(days)}});}catch(e){next(e)}});
adminRouter.post('/sync/run-weekly',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:undefined;const job=await runWeeklySync(date);res.json({data:{job}});}catch(e){next(e)}});
adminRouter.post('/sync/run-range',async(req,res,next)=>{try{const startDate=typeof req.body?.startDate==='string'?req.body.startDate:'';const endDate=typeof req.body?.endDate==='string'?req.body.endDate:'';if(!startDate||!endDate)return res.status(400).json({message:'startDate and endDate are required'});const job=await startCustomSync(startDate,endDate);res.status(202).json({data:{job,accepted:true,message:'Custom sync started. Poll the sync status for completion.'}});}catch(e){next(e)}});
adminRouter.get('/sync/status/:id',async(req,res,next)=>{try{const job=await SyncJob.findById(req.params.id);if(!job)return res.status(404).json({message:'Sync job not found'});res.json({data:job});}catch(e){next(e)}});


adminRouter.get('/billing/overview',async(req,res,next)=>{try{const days=Math.min(Math.max(Number(req.query.days)||30,7),365);const since=new Date(Date.now()-days*86400000);const [total,active,trialing,pastDue,canceled,recent,byPlan]=await Promise.all([Subscription.countDocuments(),Subscription.countDocuments({status:'active'}),Subscription.countDocuments({status:'trialing'}),Subscription.countDocuments({status:'past_due'}),Subscription.countDocuments({status:'canceled'}),Subscription.find({createdAt:{$gte:since}}).sort({createdAt:-1}).limit(100).populate('userId','name email'),Subscription.aggregate([{$match:{status:{$in:['active','trialing']}}},{$group:{_id:'$plan',count:{$sum:1}}}])]);res.json({data:{totals:{total,active,trialing,pastDue,canceled},byPlan,recent}})}catch(e){next(e)}});
adminRouter.get('/prediction-history',async(req,res,next)=>{try{const page=Math.max(Number(req.query.page)||1,1),limit=Math.min(Math.max(Number(req.query.limit)||50,1),200);const status=typeof req.query.status==='string'?req.query.status:undefined;const tipsterId=typeof req.query.tipsterId==='string'?req.query.tipsterId:undefined;const filter:any={status:{$in:['won','lost','void']}};if(status)filter.status=status;if(tipsterId)filter.tipsterId=tipsterId;const [data,total,stats]=await Promise.all([Prediction.find(filter).populate('tipsterId','name email').populate('matchId').sort({resultAt:-1,createdAt:-1}).skip((page-1)*limit).limit(limit),Prediction.countDocuments(filter),Prediction.aggregate([{$match:filter},{$group:{_id:null,total:{$sum:1},wins:{$sum:{$cond:[{$eq:['$status','won']},1,0]}},profit:{$sum:{$ifNull:['$profit',0]}}}},{$project:{_id:0,total:1,wins:1,losses:{$subtract:['$total','$wins']},profit:1,winRate:{$cond:[{$gt:['$total',0]},{$multiply:[{$divide:['$wins','$total']},100]},0]}}}])]);res.json({data,pagination:{page,limit,total,pages:Math.ceil(total/limit)},stats:stats[0]||{total:0,wins:0,losses:0,profit:0,winRate:0}});}catch(e){next(e)}});

adminRouter.get('/bet-of-day',async(req,res,next)=>{try{const date=typeof req.query.date==='string'?req.query.date:new Date().toISOString().slice(0,10);const data=await BetOfDay.find({date}).populate({path:'matchId',populate:[{path:'homeTeamId',select:'name shortName logo'},{path:'awayTeamId',select:'name shortName logo'},{path:'leagueId',select:'name logo'}]}).sort({createdAt:1});res.json({data});}catch(e){next(e)}});
adminRouter.post('/bet-of-day/generate',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);res.json({data:await generateBetOfDay(date)});}catch(e){next(e)}});
adminRouter.post('/prediction-engine/generate',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);const daily=await generateDailyPredictions(date);const weekly=await generateWeeklyPredictions(date);res.json({data:{daily,weekly}});}catch(e){next(e)}});
adminRouter.post('/prediction-engine/generate-range',async(req,res,next)=>{try{const startDate=typeof req.body?.startDate==='string'?req.body.startDate:'';const endDate=typeof req.body?.endDate==='string'?req.body.endDate:startDate;if(!startDate)return res.status(400).json({message:'startDate is required'});const job=await startPredictionGeneration(startDate,endDate);res.status(202).json({data:{job,accepted:true,message:'Prediction generation started. No kickoff wait is required.'}});}catch(e){next(e)}});
const betStatus=z.object({status:z.enum(['draft','approved','published','won','lost','void']),prediction:z.string().min(1).optional(),confidence:z.coerce.number().min(0).max(100).optional(),risk:z.string().max(50).optional(),analysis:z.string().max(3000).optional()});
adminRouter.patch('/bet-of-day/:id',async(req,res,next)=>{try{const item=await BetOfDay.findByIdAndUpdate(req.params.id,betStatus.parse(req.body),{new:true});if(!item)return res.status(404).json({message:'Bet of the Day not found'});res.json({data:item});}catch(e){next(e)}});
adminRouter.get('/accumulators',async(req,res,next)=>{try{const date=typeof req.query.date==='string'?req.query.date:new Date().toISOString().slice(0,10);const selectionCount=Number(req.query.selectionCount)||undefined;const filter:any={date,status:{$in:['draft','published','won','lost','void']}};if(selectionCount)filter.selectionCount=Math.min(Math.max(Math.floor(selectionCount),1),10);const data=await DailyAccumulator.find(filter).populate({path:'legs.matchId',populate:[{path:'homeTeamId',select:'name shortName logo'},{path:'awayTeamId',select:'name shortName logo'},{path:'leagueId',select:'name logo'}]}).sort({selectionCount:1});res.json({data});}catch(e){next(e)}});
adminRouter.post('/accumulators/generate',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);const selectionCount=Math.min(Math.max(Math.floor(Number(req.body?.selectionCount)||5),1),10);res.json({data:await generateAccumulator(date,selectionCount)});}catch(e){next(e)}});
adminRouter.post('/accumulators/generate-all',async(req,res,next)=>{try{const date=typeof req.body?.date==='string'?req.body.date:new Date().toISOString().slice(0,10);res.json({data:await generateAllAccumulators(date)});}catch(e){next(e)}});


adminRouter.get('/email-settings',async(_req,res,next)=>{try{res.json({data:await getEmailSettings()});}catch(e){next(e)}});
const emailSettingsBody=z.object({enabled:z.boolean(),host:z.string().max(200),port:z.coerce.number().int().min(1).max(65535),secure:z.boolean(),username:z.string().max(200),password:z.string().max(500).optional(),fromEmail:z.string().email(),fromName:z.string().min(2).max(120)});
adminRouter.patch('/email-settings',async(req,res,next)=>{try{const b=emailSettingsBody.parse(req.body);await saveEmailSettings(b);res.json({data:await getEmailSettings(),message:'Email settings saved'});}catch(e){next(e)}});
adminRouter.post('/email-settings/test',async(req,res,next)=>{try{const to=z.object({to:z.string().email()}).parse(req.body).to;const check=await verifyEmailConfiguration();if(!check.ok)return res.status(400).json({message:check.reason});await sendTestEmail(to);res.json({message:'Test email sent'});}catch(e){const message=e instanceof Error?e.message:String(e);return res.status(502).json({message:`Cloudflare Email API rejected the email: ${message}`});}});
