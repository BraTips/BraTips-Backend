import { fetchLiveFootball, fetchFixtures, fetchFixturesBetween, syncFixtures, syncLiveFixtures, syncUpcomingOdds } from './providerService';
import { runHighlightFinder, runSportHighlightFinder } from './highlightService';
import { registerLiveChannel } from './liveChannel';
import { sendWeeklyRecaps } from './recapService';
import { settleGame } from './gameService';
import { runLiveAlerts } from './liveAlerts';
import { backfillHistory } from './espnFootball';
import { Match } from '../models/Match';
import { SyncJob } from '../models/SyncJob';
import { generateBetOfDay, generateAllAccumulators } from './aiBetService';
import { generateDailyPredictions, generateWeeklyPredictions } from './predictionEngine';
import { settleFinishedResults } from './resultService';
import { runLineupChecks } from './aiPredictionService';
import { runAutoBet } from './autoBetService';
import { runLearningTick } from './learningService';
import { runAllSports, settleSport, enabledSports } from './multiSportService';
import { runAiTipsters, ensureAiTipsters } from './aiTipsterService';
import { runMarketingTick } from './marketingService';
import { runFavoriteAlerts } from './favoriteAlerts';
import { runAutoPause } from './aiPerformanceService';
import { expireLapsedPaystackSubscriptions, paystackEnabled } from './paystackService';
import { removeLapsedMembers } from './telegramPremium';
import { calculateRewardPeriod, currentMonthKey } from './rewardService';
import { RewardPeriod } from '../models/RewardPeriod';

/** Bet of the Day and accumulators need upcoming fixtures; when there are none yet, log one line instead of a stack trace. */
const quietGenTop=(label:string)=>(e:any)=>{const m=String(e?.message||e);if(/upcoming matches are required/.test(m))console.warn(`${label} skipped: not enough upcoming matches yet`);else console.error(`${label} failed`,e);};

export type SyncType = 'daily' | 'live';

async function runSync(type: SyncType, date?: string){
  const job=await SyncJob.create({type,status:'running',startedAt:new Date(),date});
  try{
    const p:any=type==='live'?await fetchLiveFootball():await fetchFixtures(date!);
    const fixtures=Array.isArray(p?.data)?p.data:[];
    const syncResult=type==='live'?await syncLiveFixtures(fixtures):{upserted:await syncFixtures(fixtures),refreshed:0};
    const upserted=syncResult.upserted+(syncResult.refreshed||0);
    job.status='success';job.fetched=fixtures.length;job.upserted=upserted;job.finishedAt=new Date();await job.save();
    return job;
  }catch(e:any){
    job.status='failed';job.error=e?.message||String(e);job.finishedAt=new Date();await job.save();throw e;
  }
}

function isoDate(d:Date){return d.toISOString().slice(0,10)}
function shiftDate(days:number, base=new Date()){const d=new Date(base);d.setUTCDate(d.getUTCDate()+days);return isoDate(d)}
function previousMonthKey(){const d=new Date();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()-1);return currentMonthKey(d)}
function msUntilNext(hour:number,minute:number){const now=new Date();const next=new Date(now);next.setHours(hour,minute,0,0);if(next<=now)next.setDate(next.getDate()+1);return next.getTime()-now.getTime();}

function mondayFor(date = new Date()): Date {
  const d = new Date(date);
  d.setUTCHours(0,0,0,0);
  const day = d.getUTCDay(); // Sunday=0, Monday=1
  const daysSinceMonday = day === 0 ? 6 : day - 1;
  d.setUTCDate(d.getUTCDate() - daysSinceMonday);
  return d;
}

function nextMondayMidnightDelay(){
  const now=new Date();
  const next=mondayFor(now);
  if(next<=now) next.setUTCDate(next.getUTCDate()+7);
  return Math.max(1000,next.getTime()-now.getTime());
}

async function syncDateSafe(date:string){try{await runSync('daily',date);}catch(e){console.error(`Fixture sync failed for ${date}`,e)}}
async function syncCoreDates(){
  await Promise.all([syncDateSafe(shiftDate(-1)),syncDateSafe(shiftDate(0)),syncDateSafe(shiftDate(1))]);
  try{await settleFinishedResults();}catch(e){console.error('Core settlement failed',e)}
}

async function calculatePreviousMonthRewards(){
  try{
    const key=previousMonthKey();
    const existing=await RewardPeriod.findOne({key});
    if(!existing || existing.status==='open') await calculateRewardPeriod(key);
  }catch(e){console.error('Monthly reward calculation failed',e)}
}

async function syncRecentHistory(){
  for(let i=2;i<=7;i++) await syncDateSafe(shiftDate(-i));
  try{await settleFinishedResults();}catch(e){console.error('History settlement failed',e)}
}

/**
 * Sync the complete Monday-Sunday football week and generate the weekly prediction set.
 * The week is anchored to UTC Monday midnight, which also matches Ghana time (UTC).
 */
export async function runWeeklySync(startDate?: string){
  const requested = startDate ? new Date(`${startDate}T00:00:00.000Z`) : new Date();
  if(Number.isNaN(requested.getTime())) throw new Error('Invalid weekly sync date');
  const monday = mondayFor(requested);
  const weekStart = isoDate(monday);
  const weekEndDate = new Date(monday); weekEndDate.setUTCDate(weekEndDate.getUTCDate()+6);
  const weekEnd = isoDate(weekEndDate);

  const existing = await SyncJob.findOne({type:'weekly',date:weekStart,status:'running'}).sort({startedAt:-1});
  if(existing) return existing;

  const job=await SyncJob.create({type:'weekly',status:'running',startedAt:new Date(),date:weekStart});
  let fetched=0, upserted=0;
  try{
    const p:any=await fetchFixturesBetween(weekStart,weekEnd);
    const fixtures=Array.isArray(p?.data)?p.data:[];
    fetched=fixtures.length;
    upserted=await syncFixtures(fixtures);
    if(fetched===0) throw new Error(`The football provider returned 0 fixtures for ${weekStart} to ${weekEnd}. Check FOOTBALL_LEAGUES and that ESPN is reachable.`);
    await syncUpcomingOdds();
    const weekly=await generateWeeklyPredictions(weekStart);
    const daily=await generateDailyPredictions(weekStart);
    await generateBetOfDay(weekStart).catch(quietGenTop('Weekly Bet of the Day'));
    await generateAllAccumulators(weekStart).catch(quietGenTop('Weekly accumulators'));
    job.status='success';job.fetched=fetched;job.upserted=upserted;job.finishedAt=new Date();await job.save();
    console.log(`Weekly sync complete for ${weekStart}: ${fetched} fixtures, ${upserted} saved, ${weekly.created ?? 0} weekly predictions, ${daily.created ?? 0} daily predictions.`);
    return job;
  }catch(e:any){
    job.status='failed';job.fetched=fetched;job.upserted=upserted;job.error=e?.message||String(e);job.finishedAt=new Date();await job.save();throw e;
  }
}

async function executeCustomSync(job:any,startDate:string,endDate:string){
  let fetched=0, upserted=0;
  try{
    const p:any=await fetchFixturesBetween(startDate,endDate);
    const fixtures=Array.isArray(p?.data)?p.data:[];
    fetched=fixtures.length;
    upserted=await syncFixtures(fixtures);
    if(fetched>0) await syncUpcomingOdds();
    const weekly=await generateWeeklyPredictions(startDate);
    const daily=await generateDailyPredictions(startDate);
    job.status='success';job.fetched=fetched;job.upserted=upserted;job.finishedAt=new Date();await job.save();
    console.log(`Custom sync complete for ${startDate} to ${endDate}: ${fetched} fixtures, ${upserted} saved.`);
    return {job,weekly,daily};
  }catch(e:any){
    job.status='failed';job.fetched=fetched;job.upserted=upserted;job.error=e?.message||String(e);job.finishedAt=new Date();await job.save();
    console.error(`Custom sync failed for ${startDate} to ${endDate}`,e);
    return {job,error:job.error};
  }
}

export async function runCustomSync(startDate:string,endDate:string){
  const start=new Date(`${startDate}T00:00:00.000Z`);
  const end=new Date(`${endDate}T00:00:00.000Z`);
  if(Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Invalid custom sync date range');
  if(end<start) throw new Error('End date must be on or after start date');
  const days=Math.floor((end.getTime()-start.getTime())/86400000)+1;
  if(days>31) throw new Error('Custom sync range cannot exceed 31 days');
  const job=await SyncJob.create({type:'manual',status:'running',startedAt:new Date(),date:startDate});
  return executeCustomSync(job,startDate,endDate);
}

/** Start a potentially long custom sync without holding the HTTP request open. */
export async function startCustomSync(startDate:string,endDate:string){
  const start=new Date(`${startDate}T00:00:00.000Z`);
  const end=new Date(`${endDate}T00:00:00.000Z`);
  if(Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Invalid custom sync date range');
  if(end<start) throw new Error('End date must be on or after start date');
  const days=Math.floor((end.getTime()-start.getTime())/86400000)+1;
  if(days>31) throw new Error('Custom sync range cannot exceed 31 days');
  const job=await SyncJob.create({type:'manual',status:'running',startedAt:new Date(),date:startDate});
  void executeCustomSync(job,startDate,endDate);
  return job;
}


/** Manually generate prediction records without waiting for kickoff or a scheduler run.
 * The selected range is processed immediately in the background; fixtures must already
 * exist in Match (use a sync first if needed). Daily predictions are generated for every
 * selected date and weekly predictions are generated for each Monday touched by the range.
 */
async function executePredictionGeneration(job:any,startDate:string,endDate:string){
  let daily:any[]=[]; let weekly:any[]=[];
  try{
    const start=new Date(`${startDate}T00:00:00.000Z`);
    const end=new Date(`${endDate}T00:00:00.000Z`);
    for(let d=new Date(start); d<=end; d.setUTCDate(d.getUTCDate()+1)){
      const date=isoDate(d);
      daily.push(await generateDailyPredictions(date));
      if(d.getUTCDay()===1) weekly.push(await generateWeeklyPredictions(date));
    }
    if(!weekly.length) weekly.push(await generateWeeklyPredictions(startDate));
    const created=daily.reduce((n,x)=>n+Number(x?.created||0),0)+weekly.reduce((n,x)=>n+Number(x?.created||0),0);
    job.status='success'; job.fetched=created; job.upserted=created; job.finishedAt=new Date(); await job.save();
    return {job,daily,weekly,created};
  }catch(e:any){
    job.status='failed'; job.error=e?.message||String(e); job.finishedAt=new Date(); await job.save();
    throw e;
  }
}

export async function startPredictionGeneration(startDate:string,endDate:string){
  const start=new Date(`${startDate}T00:00:00.000Z`);
  const end=new Date(`${endDate}T00:00:00.000Z`);
  if(Number.isNaN(start.getTime())||Number.isNaN(end.getTime())) throw new Error('Invalid prediction generation date range');
  if(end<start) throw new Error('End date must be on or after start date');
  const days=Math.floor((end.getTime()-start.getTime())/86400000)+1;
  if(days>31) throw new Error('Prediction generation range cannot exceed 31 days');
  const job=await SyncJob.create({type:'manual',status:'running',startedAt:new Date(),date:startDate});
  void executePredictionGeneration(job,startDate,endDate).catch(e=>console.error('Manual prediction generation failed',e));
  return job;
}

async function catchUpCurrentWeek(){
  try{
    const monday=isoDate(mondayFor(new Date()));
    const completed=await SyncJob.exists({type:'weekly',date:monday,status:'success'});
    if(!completed){
      console.log(`No completed weekly sync found for ${monday}; running current-week catch-up.`);
      await runWeeklySync(monday);
    }
  }catch(e){console.error('Weekly sync catch-up failed',e)}
}

/** Fills the database with past results from the free provider so the models have history. */
export async function runHistoryBackfill(days=365){
  const running=await SyncJob.findOne({type:'manual',date:'history-backfill',status:'running',startedAt:{$gt:new Date(Date.now()-6*3600000)}});
  if(running) return running;
  const job=await SyncJob.create({type:'manual',status:'running',startedAt:new Date(),date:'history-backfill'});
  void (async()=>{
    try{ const saved=await backfillHistory(days,(fixtures)=>syncFixtures(fixtures)); job.status='success'; job.upserted=saved; job.fetched=saved; }
    catch(e:any){ job.status='failed'; job.error=e?.message||String(e); }
    job.finishedAt=new Date(); await job.save(); await settleFinishedResults().catch(()=>{});
  })();
  return job;
}

/** Future fixtures stored by the old paid data provider never update again and would duplicate the ESPN
 * fixtures, so cancel them and void their unsettled picks (runs on start-up; a no-op once cleaned). */
async function retireLegacyFixtures(){
  try{
    const { Prediction } = await import('../models/Prediction');
    const stale=await Match.find({status:{$in:['scheduled','live']},kickoff:{$gte:new Date(Date.now()-24*3600000)},externalId:{$exists:true,$not:/^espn:/}}).select('_id').lean();
    if(!stale.length) return;
    const ids=stale.map((m:any)=>m._id);
    await Match.updateMany({_id:{$in:ids}},{$set:{status:'cancelled'}});
    const voided=await Prediction.updateMany({matchId:{$in:ids},status:'published'},{$set:{status:'void',resultAt:new Date(),profit:0}});
    console.log(`Retired ${ids.length} legacy fixtures from the old data provider; voided ${voided.modifiedCount} open picks.`);
  }catch(e){console.error('Legacy fixture retirement failed',e)}
}

async function backfillIfEmpty(){
  try{
    const finished=await Match.countDocuments({status:'finished',externalId:/^espn:/});
    if(finished<1500) { console.log(`Only ${finished} ESPN results stored; backfilling 365 days of history.`); await runHistoryBackfill(365); }
  }catch(e){console.error('History backfill check failed',e)}
}

export function startScheduler(){
  void retireLegacyFixtures().then(()=>backfillIfEmpty());
  // Prime the database immediately instead of waiting for the scheduled jobs.
  void catchUpCurrentWeek();
  void syncCoreDates();
  void (async()=>{try{
    const today=isoDate(new Date());
    await Promise.all([syncDateSafe(shiftDate(2)),syncDateSafe(shiftDate(3)),syncDateSafe(shiftDate(4)),syncDateSafe(shiftDate(5)),syncDateSafe(shiftDate(6)),syncDateSafe(shiftDate(7))]);
    await syncUpcomingOdds();
    await generateDailyPredictions(today);
    await generateWeeklyPredictions(today);
    await generateBetOfDay(today).catch(quietGenTop('Startup Bet of the Day'));
    await generateAllAccumulators(today).catch(quietGenTop('Startup accumulators'));
  }catch(e){console.error('Prediction engine warmup failed',e)}})();
  void syncRecentHistory();

  // Every Monday at 00:00 UTC (00:00 Ghana time), populate the new Monday-Sunday week.
  const scheduleWeekly=()=>{
    setTimeout(async()=>{
      try{await runWeeklySync();}
      catch(e){console.error('Weekly scheduler failed',e);}
      finally{scheduleWeekly();}
    },nextMondayMidnightDelay());
  };
  scheduleWeekly();

  const scheduleDaily=()=>{setTimeout(async()=>{const date=isoDate(new Date());try{await runSync('daily',date);await syncDateSafe(shiftDate(2));await syncDateSafe(shiftDate(3));await syncDateSafe(shiftDate(4));await syncDateSafe(shiftDate(5));await syncDateSafe(shiftDate(6));await syncDateSafe(shiftDate(7));await syncUpcomingOdds();await generateDailyPredictions(date);await generateWeeklyPredictions(date);await generateBetOfDay(date);await generateAllAccumulators(date);if(new Date().getUTCDate()===1) await calculatePreviousMonthRewards();}catch(e){console.error('Daily scheduler failed',e);}finally{scheduleDaily();}},msUntilNext(2,0));};
  scheduleDaily();

  const fixtureRefresh=async()=>{try{await syncCoreDates();}catch(e){console.error('Core fixture refresh failed',e)}finally{setTimeout(fixtureRefresh,10*60*1000);}};
  setTimeout(fixtureRefresh,60*1000);

  const historyRefresh=async()=>{try{await syncRecentHistory();}catch(e){console.error('History fixture refresh failed',e)}finally{setTimeout(historyRefresh,30*60*1000);}};
  setTimeout(historyRefresh,5*60*1000);

  // The free ESPN feed is polled gently: odds every 10 minutes, live scores every minute.
  const odds=async()=>{try{await syncUpcomingOdds(40);}catch(e){console.error('Odds sync failed',e);}finally{setTimeout(odds,10*60*1000);}}; setTimeout(odds,20*1000);
  const live=async()=>{try{await runSync('live');await settleFinishedResults();}catch(e){console.error('Live sync failed',e);}try{await runLiveAlerts();}catch(e){console.error('Live alerts failed',e);}try{await settleGame();}catch(e){console.error('Game settlement failed',e);}finally{setTimeout(live,60*1000);}}; setTimeout(live,10*1000);
  const lapsed=async()=>{try{if(paystackEnabled()) await expireLapsedPaystackSubscriptions();}catch(e){console.error('Paystack expiry sweep failed',e);}
    try{await removeLapsedMembers();}catch(e){console.error('Telegram Premium sweep failed',e);}
    // Once a day (first hourly run after 03:00 UTC): pause markets that keep losing.
    try{if(new Date().getUTCHours()===3) await runAutoPause();}catch(e){console.error('Auto-pause failed',e);}finally{setTimeout(lapsed,60*60*1000);}}; setTimeout(lapsed,2*60*1000);
  // NBA / NFL / MLB / NHL: refresh slates and AI picks every 3 hours, settle results every 20 minutes.
  const sports=async()=>{try{await runAllSports();}catch(e){console.error('Multi-sport generation failed',e);}finally{setTimeout(sports,3*60*60*1000);}}; setTimeout(sports,90*1000);
  const sportsSettle=async()=>{try{for(const s of enabledSports()) await settleSport(s).catch(e=>console.error(`${s} settlement failed`,e?.message||e));}finally{setTimeout(sportsSettle,20*60*1000);}}; setTimeout(sportsSettle,4*60*1000);
  // AI tipsters post once a day (the loop retries every 2 hours and skips personas that already posted).
  void ensureAiTipsters().catch(e=>console.error('AI tipster setup failed',e));
  const aiTipsters=async()=>{try{await runAiTipsters();}catch(e){console.error('AI tipsters failed',e);}finally{setTimeout(aiTipsters,2*60*60*1000);}}; setTimeout(aiTipsters,8*60*1000);
  // Live match posts to the public Telegram channel, and highlight clips for finished games (a few per run).
  registerLiveChannel();
  const highlights=async()=>{try{await runHighlightFinder(3);await runSportHighlightFinder(2);}catch(e){console.error('Highlight finder failed',e);}finally{setTimeout(highlights,15*60*1000);}}; setTimeout(highlights,7*60*1000);
  // Marketing: Telegram posts, streaks, digest emails and expiry reminders (each job checks if it's due).
  const marketing=async()=>{try{await runMarketingTick();}catch(e){console.error('Marketing tick failed',e);}
    try{await runFavoriteAlerts();}catch(e){console.error('Favourite alerts failed',e);}try{await sendWeeklyRecaps();}catch(e){console.error('Weekly recap failed',e);}finally{setTimeout(marketing,10*60*1000);}}; setTimeout(marketing,6*60*1000);
  // AI pre-kickoff review once lineups are confirmed (every 10 minutes).
  const lineupChecks=async()=>{try{await runLineupChecks();}catch(e){console.error('AI lineup check failed',e);}finally{setTimeout(lineupChecks,10*60*1000);}}; setTimeout(lineupChecks,3*60*1000);
  // Practice betting on published football picks (Admin -> auto-bet; off by default, never places real bets).
  const autoBet=async()=>{try{await runAutoBet();}catch(e){console.error('Practice betting failed',e);}finally{setTimeout(autoBet,5*60*1000);}}; setTimeout(autoBet,5*60*1000);
  // Hidden learning trial: retrains weekly, saves its own probability before kickoff, and never changes a published pick.
  const learning=async()=>{try{await runLearningTick();}catch(e){console.error('Learning trial failed',e);}finally{setTimeout(learning,15*60*1000);}}; setTimeout(learning,10*60*1000);
  const results=async()=>{try{await settleFinishedResults();}catch(e){console.error('Result settlement failed',e);}finally{setTimeout(results,60*1000);}}; setTimeout(results,45*1000);
}
export { runSync };
