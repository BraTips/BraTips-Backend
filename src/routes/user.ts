import {Router} from 'express'; import {z} from 'zod'; import {requireAuth,requireRole,type AuthRequest} from '../middleware/auth'; import {Prediction} from '../models/Prediction'; import {Match} from '../models/Match'; import {TipsterProfile} from '../models/TipsterProfile'; import {UserPick} from '../models/UserPick'; import {Notification,audienceQuery} from '../models/Notification';
import {SportGame} from '../models/SportGame'; import {TipsterFollow} from '../models/TipsterFollow'; import { getTipsterWallet, requestWithdrawal } from '../services/rewardService';
import { Subscription } from '../models/Subscription';
import { Report } from '../models/Report';
import { User } from '../models/User';
import { notifyMany } from '../services/notificationService';
import { referralSummary } from '../services/referralService';
import { env } from '../config/env';
import { assertCanStake } from '../services/betsService';
export const userRouter=Router(); userRouter.use(requireAuth);
userRouter.get('/referral',async(req:AuthRequest,res,next)=>{try{res.json({data:await referralSummary(req.user!.id,env.WEB_URL)})}catch(e){next(e)}});
userRouter.get('/preferences',async(req:AuthRequest,res,next)=>{try{const u=await User.findById(req.user!.id).select('marketingOptIn premiumUntil').lean();res.json({data:{marketingOptIn:Boolean(u?.marketingOptIn),premiumUntil:u?.premiumUntil||null}})}catch(e){next(e)}});
userRouter.patch('/preferences',async(req:AuthRequest,res,next)=>{try{const b=z.object({marketingOptIn:z.boolean()}).parse(req.body);await User.updateOne({_id:req.user!.id},{$set:{marketingOptIn:b.marketingOptIn}});res.json({data:b})}catch(e){next(e)}});
userRouter.get('/picks',async(req:AuthRequest,res,next)=>{try{const data=await UserPick.find({userId:req.user!.id}).populate({path:'predictionId',populate:[{path:'tipsterId',select:'name'},{path:'matchId'}]}).sort({createdAt:-1}).limit(200);res.json({data})}catch(e){next(e)}});
userRouter.post('/picks',async(req:AuthRequest,res,next)=>{try{const b=z.object({predictionId:z.string().regex(/^[a-f\d]{24}$/i),stake:z.coerce.number().positive().max(100000)}).parse(req.body);await assertCanStake(req.user!.id,b.stake);const p=await Prediction.findOne({_id:b.predictionId,status:'published'});if(!p)return res.status(404).json({message:'Published prediction not found'});if(p.isPremium){const premium=await Subscription.exists({userId:req.user!.id,plan:'premium',status:{$in:['active','trialing']}});if(!premium)return res.status(403).json({message:'Premium subscription required for this prediction'});}const existing=await UserPick.findOne({userId:req.user!.id,predictionId:p._id,status:'open'});if(existing)return res.status(409).json({message:'This pick is already in your list'});const item=await UserPick.create({userId:req.user!.id,predictionId:p._id,stake:b.stake,potentialReturn:Math.round(b.stake*p.odds*100)/100});res.status(201).json({data:item})}catch(e){next(e)}});
userRouter.delete('/picks/:id',async(req:AuthRequest,res,next)=>{try{const item=await UserPick.findOneAndDelete({_id:req.params.id,userId:req.user!.id,status:'open'});if(!item)return res.status(404).json({message:'Pick not found'});res.json({ok:true})}catch(e){next(e)}});

userRouter.get('/notifications',async(req:AuthRequest,res,next)=>{try{const limit=Math.min(Math.max(Number(req.query.limit)||30,1),100);const aud=audienceQuery(req.query.scope,req.user!.role);const data=await Notification.find({userId:req.user!.id,...aud}).sort({createdAt:-1}).limit(limit);const unread=await Notification.countDocuments({userId:req.user!.id,read:false,...aud});res.json({data,unread})}catch(e){next(e)}});
userRouter.patch('/notifications/:id/read',async(req:AuthRequest,res,next)=>{try{const item=await Notification.findOneAndUpdate({_id:req.params.id,userId:req.user!.id},{$set:{read:true}},{new:true});if(!item)return res.status(404).json({message:'Notification not found'});res.json({data:item})}catch(e){next(e)}});
userRouter.patch('/notifications/read-all',async(req:AuthRequest,res,next)=>{try{await Notification.updateMany({userId:req.user!.id,read:false,...audienceQuery(req.query.scope,req.user!.role)},{$set:{read:true}});res.json({ok:true})}catch(e){next(e)}});
userRouter.get('/follows',async(req:AuthRequest,res,next)=>{try{const follows=await TipsterFollow.find({userId:req.user!.id}).populate('tipsterId','name email');res.json({data:follows})}catch(e){next(e)}});
userRouter.post('/follows/:tipsterId',async(req:AuthRequest,res,next)=>{try{if(String(req.user!.id)===String(req.params.tipsterId))return res.status(400).json({message:'You cannot follow yourself.'});const profile=await TipsterProfile.findOne({userId:req.params.tipsterId,active:true});if(!profile)return res.status(404).json({message:'Tipster not found'});if(String(req.user!.id)===String(profile.userId))return res.status(400).json({message:'You cannot follow yourself.'});await TipsterFollow.create({userId:req.user!.id,tipsterId:profile.userId});res.status(201).json({ok:true})}catch(e:any){if(e?.code===11000)return res.status(409).json({message:'Already following this tipster'});next(e)}});
userRouter.delete('/follows/:tipsterId',async(req:AuthRequest,res,next)=>{try{await TipsterFollow.findOneAndDelete({userId:req.user!.id,tipsterId:req.params.tipsterId});res.json({ok:true})}catch(e){next(e)}});
userRouter.get('/tipster',async(req:AuthRequest,res,next)=>{try{if(req.user!.role!=='tipster')return res.status(403).json({message:'Tipster account required'});const profile=await TipsterProfile.findOne({userId:req.user!.id});const predictions=await Prediction.find({tipsterId:req.user!.id}).sort({createdAt:-1}).limit(100);res.json({data:{profile,predictions}})}catch(e){next(e)}});
userRouter.patch('/tipster/profile',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{const b=z.object({username:z.string().trim().min(2).max(60).regex(/^[A-Za-z0-9_ .-]+$/),bio:z.string().max(600).optional(),country:z.string().trim().max(80).optional(),expertise:z.array(z.string().trim().min(1).max(60)).max(12).optional(),profilePhoto:z.string().trim().max(500).optional(),socialLinks:z.array(z.string().trim().max(500)).max(10).optional()}).parse(req.body);const profile=await TipsterProfile.findOne({userId:req.user!.id,active:true});if(!profile)return res.status(404).json({message:'Active tipster profile not found'});Object.assign(profile,{username:b.username,bio:b.bio??'',country:b.country??'',expertise:b.expertise??[],profilePhoto:b.profilePhoto??'',socialLinks:b.socialLinks??[]});await profile.save();res.json({data:profile,message:'Profile updated successfully.'})}catch(e:any){if(e?.code===11000)return res.status(409).json({message:'That username is already in use.'});next(e)}});
/** Upcoming games in the other sports, with the betting lines and model context a tipster needs to analyse them. */
userRouter.get('/tipster/games',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{
  const sport=z.enum(['nba','nfl','mlb','nhl','tennis','mma']).parse(req.query.sport);
  const days=Math.min(Math.max(Number(req.query.days)||7,1),14);
  const games:any[]=await SportGame.find({sport,status:'scheduled',kickoff:{$gt:new Date(),$lt:new Date(Date.now()+days*86400000)}}).sort({kickoff:1}).limit(150).lean();
  res.json({data:games.map((g)=>{const o:any=g.odds||{},pr:any=g.projection||{};return {_id:g._id,sport:g.sport,league:g.league,kickoff:g.kickoff,venue:g.venue,home:g.home,away:g.away,
    lines:{homeMoneyline:o.homeMoneyline,awayMoneyline:o.awayMoneyline,spreadHome:o.spreadHome,spreadHomePrice:o.spreadHomePrice,spreadAwayPrice:o.spreadAwayPrice,total:o.total,overPrice:o.overPrice,underPrice:o.underPrice},
    context:{homeWinProb:pr.homeWinProb,projHome:pr.projHome,projAway:pr.projAway,projTotal:pr.projTotal,eloHome:pr.eloHome,eloAway:pr.eloAway,formHome:pr.formHome,formAway:pr.formAway,surface:pr.surface}}})});
}catch(e){next(e)}});
const sportUnit:Record<string,string>={nba:'Points',nfl:'Points',mlb:'Runs',nhl:'Goals',tennis:'Games',mma:'Rounds'};
/** A tipster pick on an NBA/NFL/MLB/NHL/tennis/UFC game. The selection is structured so it can be settled automatically. */
userRouter.post('/tipster/game-predictions',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{
  const b=z.object({gameId:z.string().regex(/^[a-f\d]{24}$/i),selection:z.object({type:z.enum(['ml','spread','total']),side:z.enum(['home','away','over','under']),line:z.coerce.number().min(-60).max(400).optional()}),
    odds:z.coerce.number().min(1.01).max(100),confidence:z.coerce.number().min(0).max(100).optional(),analysis:z.string().max(3000).optional()}).parse(req.body);
  const sel=b.selection;
  if(sel.type==='ml'&&!['home','away'].includes(sel.side))return res.status(400).json({message:'A moneyline pick needs a home or away side.'});
  if(sel.type==='spread'&&(!['home','away'].includes(sel.side)||sel.line==null))return res.status(400).json({message:'A spread pick needs a side and a line.'});
  if(sel.type==='total'&&(!['over','under'].includes(sel.side)||sel.line==null||sel.line<=0))return res.status(400).json({message:'A total pick needs over or under and a line.'});
  const game:any=await SportGame.findOne({_id:b.gameId,status:'scheduled',kickoff:{$gt:new Date()}});
  if(!game)return res.status(400).json({message:'You can only submit a pick for an upcoming game. This one has already started or finished.'});
  if((game.sport==='tennis'||game.sport==='mma')&&sel.type!=='ml')return res.status(400).json({message:'Tennis and UFC picks are match winner only.'});
  const team=(side:'home'|'away')=>game[side]?.name||(side==='home'?'Home':'Away');
  const unit=sportUnit[game.sport]||'Points';
  const text=sel.type==='ml'?(game.sport==='tennis'||game.sport==='mma'?`${team(sel.side as any)} to win`:`${team(sel.side as any)} Moneyline`):sel.type==='spread'?`${team(sel.side as any)} ${Number(sel.line)>0?'+':''}${sel.line}`:`${sel.side==='over'?'Over':'Under'} ${sel.line} ${unit}`;
  const autoPremium=Number(b.odds)>=2&&Number(b.confidence||0)>=60;
  const p=await Prediction.create({sport:game.sport,gameId:game._id,fixture:`${team('away')} @ ${team('home')}`,league:game.league,prediction:text,odds:b.odds,confidence:b.confidence,analysis:b.analysis,
    selectionMeta:{type:sel.type,side:sel.side,line:sel.line},tipsterId:req.user!.id,isPremium:autoPremium,status:'pending',source:'tipster'});
  res.status(201).json({data:p,message:autoPremium?'Prediction submitted as a Premium candidate for admin review.':'Prediction submitted for admin review.'});
}catch(e){next(e)}});
userRouter.post('/tipster/predictions',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{const b=z.object({matchId:z.string().regex(/^[a-f\d]{24}$/i),prediction:z.string().min(2).max(200),odds:z.coerce.number().min(1),confidence:z.coerce.number().min(0).max(100).optional(),analysis:z.string().max(3000).optional()}).parse(req.body);const match=await Match.findOne({_id:b.matchId,status:'scheduled',kickoff:{$gt:new Date()}}).populate('homeTeamId','name shortName').populate('awayTeamId','name shortName').populate('leagueId','name');if(!match)return res.status(400).json({message:'You can only submit a prediction for an upcoming scheduled match. This fixture has already started or finished.'});const fixture=`${(match.homeTeamId as any)?.name||'Home'} vs ${(match.awayTeamId as any)?.name||'Away'}`;const league=(match.leagueId as any)?.name;const autoPremium=Number(b.odds)>=2 && Number(b.confidence||0)>=60; const p=await Prediction.create({matchId:match._id,fixture,league,prediction:b.prediction,odds:b.odds,confidence:b.confidence,analysis:b.analysis,tipsterId:req.user!.id,isPremium:autoPremium,status:'pending',source:'tipster'});res.status(201).json({data:p,message:autoPremium?'Prediction submitted as a Premium candidate for admin review.':'Prediction submitted for admin review.'})}catch(e){next(e)}});


userRouter.get('/tipster/wallet',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{res.json({data:await getTipsterWallet(req.user!.id)});}catch(e){next(e)}});
userRouter.post('/tipster/wallet/withdraw',requireRole('tipster'),async(req:AuthRequest,res,next)=>{try{const b=z.object({amount:z.coerce.number().positive(),method:z.enum(['mobile_money','bank_transfer']),accountName:z.string().min(2).max(120),accountNumber:z.string().min(5).max(40),institution:z.string().min(2).max(120),note:z.string().max(500).optional()}).parse(req.body);res.status(201).json({data:await requestWithdrawal(req.user!.id,b.amount,b.method,{accountName:b.accountName,accountNumber:b.accountNumber,institution:b.institution},b.note),message:'Withdrawal request submitted for admin processing.'});}catch(e){next(e)}});

// Reporting / support tickets — available to members and tipsters alike. Covers content
// moderation reports (a bad/abusive tip), support tickets (a bug or technical issue) and
// financial/dispute reports (payouts, subscriptions, withdrawals).
const reportBody=z.object({
  category:z.enum(['content','support','financial']),
  subject:z.string().trim().min(3).max(150),
  description:z.string().trim().min(10).max(3000),
  targetType:z.enum(['prediction','tipster','user','transaction','withdrawal','other']).optional(),
  targetId:z.string().trim().max(60).optional()
});
userRouter.get('/reports',async(req:AuthRequest,res,next)=>{try{const data=await Report.find({reporterId:req.user!.id}).sort({createdAt:-1}).limit(200);res.json({data})}catch(e){next(e)}});
userRouter.post('/reports',async(req:AuthRequest,res,next)=>{try{
  const b=reportBody.parse(req.body);
  const priority=b.category==='financial'?'high':'medium';
  const item=await Report.create({reporterId:req.user!.id,reporterRole:req.user!.role,category:b.category,subject:b.subject,description:b.description,targetType:b.targetType,targetId:b.targetId,priority});
  const admins=await User.find({role:'admin',status:'active'}).select('_id');
  const categoryLabel=b.category==='content'?'Content report':b.category==='financial'?'Financial dispute':'Support ticket';
  await notifyMany(admins.map(a=>a._id),{type:'system',audience:'admin',title:`${categoryLabel}: ${b.subject}`,message:`Submitted by a ${req.user!.role}. Open the Reports queue to review.`,link:'/reports'});
  res.status(201).json({data:item,message:'Report submitted. Our team will review it shortly.'});
}catch(e){next(e)}});
