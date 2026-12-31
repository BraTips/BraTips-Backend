import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { BetOfDay } from '../models/BetOfDay';
import { DailyAccumulator } from '../models/DailyAccumulator';
import { UserPick } from '../models/UserPick';
import { TipsterFollow } from '../models/TipsterFollow';
import { notifyMany } from './notificationService';
import { settlePredictionRewards, refreshTipsterStats } from './rewardService';

export type Evaluation='won'|'lost'|'void'|null;

function score(match:any){ return {home:Number(match.homeScore||0),away:Number(match.awayScore||0)}; }
/** Landing exactly on a whole line (Over 3 with 3 goals) is a push: the stake is refunded. */
function settleLine(side:string,goals:number,line:number):Exclude<Evaluation,null>{
  if(goals===line) return 'void';
  return (side==='over')===(goals>line)?'won':'lost';
}

export function evaluateMarket(prediction:string, match:any):Evaluation{
  const text=prediction.trim().toLowerCase().replace(/[\u2013\u2014]/g,'-').replace(/\s+/g,' ');
  const {home,away}=score(match);
  const total=home+away;
  if(!['finished'].includes(String(match.status))) return null;
  // Only goals are stored, so stats markets cannot be checked. Refund them instead of comparing goals with a corners line.
  if(/\b(corners?|cards?|bookings?|shots?|offsides?|fouls?|throw[- ]?ins?)\b/.test(text)) return 'void';
  const correct=text.match(/correct score\s*(\d+)\s*[-:]\s*(\d+)/);
  if(correct) return home===Number(correct[1]) && away===Number(correct[2]) ? 'won' : 'lost';
  if(/draw no bet|dnb/.test(text)){
    if(home===away) return 'void';
    if(/home|\b1\b/.test(text)) return home>away?'won':'lost';
    if(/away|\b2\b/.test(text)) return away>home?'won':'lost';
    return null;
  }
  if(/double\s*chance/.test(text) || /\b(1x|x2|12)\b/.test(text)){
    const token=(text.match(/\b(1x|x2|12)\b/)||[])[1];
    if(!token) return 'void';
    if(token==='1x') return home>=away?'won':'lost';
    if(token==='x2') return away>=home?'won':'lost';
    return home!==away?'won':'lost';
  }
  if(/btts|both teams.*score|both to score/.test(text)){
    const btts=home>0&&away>0;
    if(/\+\s*home win|home win/.test(text)) return btts&&home>away?'won':'lost';
    if(/\+\s*away win|away win/.test(text)) return btts&&away>home?'won':'lost';
    if(/\+\s*draw|draw/.test(text)) return btts&&home===away?'won':'lost';
    const bttsOver=text.match(/over\s*(\d+(?:\.\d+)?)/); if(bttsOver) return btts&&total>Number(bttsOver[1])?'won':'lost';
    const bttsUnder=text.match(/under\s*(\d+(?:\.\d+)?)/); if(bttsUnder) return btts&&total<Number(bttsUnder[1])?'won':'lost';
    if(/\bno\b/.test(text)) return !btts?'won':'lost';
    return btts?'won':'lost';
  }
  if(/home clean sheet/.test(text)) return away===0?'won':'lost';
  if(/away clean sheet/.test(text)) return home===0?'won':'lost';
  if(/home team to score|home to score/.test(text)) return home>0?'won':'lost';
  if(/away team to score|away to score/.test(text)) return away>0?'won':'lost';
  const homeLine=text.match(/home\s+(over|under)\s*(\d+(?:\.\d+)?)/);
  if(homeLine) return settleLine(homeLine[1],home,Number(homeLine[2]));
  const awayLine=text.match(/away\s+(over|under)\s*(\d+(?:\.\d+)?)/);
  if(awayLine) return settleLine(awayLine[1],away,Number(awayLine[2]));
  const over=text.match(/over\s*(\d+(?:\.\d+)?)/); if(over) return settleLine('over',total,Number(over[1]));
  const under=text.match(/under\s*(\d+(?:\.\d+)?)/); if(under) return settleLine('under',total,Number(under[1]));
  if(/draw|tie/.test(text) && !/double/.test(text)) return home===away?'won':'lost';
  if(/away\s*(win|to win)|\b2\b/.test(text) && !/1x|x2|12/.test(text)) return away>home?'won':'lost';
  if(/home\s*(win|to win)|\b1\b/.test(text) && !/1x|x2|12/.test(text)) return home>away?'won':'lost';
  return null;
}

/** Units won or lost. Voids return the stake. A price our own model made up was never on offer, so it earns nothing. */
export function settledUnits(p:{odds?:number;oddsSource?:string}, status:Exclude<Evaluation,null>){
  const unpriced=p.oddsSource==='model-fair';
  if(status==='void') return {profit:0,unpriced};
  return {profit:unpriced?0:status==='won'?Number(Math.max(0,Number(p.odds||1)-1).toFixed(2)):-1,unpriced};
}

export async function settlePrediction(p:any, status:Exclude<Evaluation,null>){
  if(p.status!== 'published') return;
  p.status=status; p.resultAt=new Date();
  const units=settledUnits(p,status); p.profit=units.profit; if(units.unpriced) p.unpriced=true;
  await p.save();
  await settlePredictionRewards(String(p._id));
  if(p.tipsterId) await refreshTipsterStats(String(p.tipsterId)).catch(()=>{});
  const picks=await UserPick.find({predictionId:p._id,status:'open'});
  await UserPick.updateMany({predictionId:p._id,status:'open'},{$set:{status}});
  await notifyMany(picks.map(x=>x.userId),{type:'result',title:`Your pick is ${status.toUpperCase()}`,message:`${p.fixture}: ${p.prediction} was settled as ${status}.`,link:'/dashboard'});
  const followers=p.tipsterId ? await TipsterFollow.find({tipsterId:p.tipsterId}).select('userId') : [];
  await notifyMany(followers.map(x=>x.userId),{type:'result',title:`Prediction ${status.toUpperCase()}`,message:`${p.fixture}: ${p.prediction} was settled as ${status}.`,link:'/history'});
}

async function settleBetOfDay(item:any, status:Exclude<Evaluation,null>){ item.status=status; item.result=status; await item.save(); }

async function settleAccumulatorForMatch(match:any){
  const accumulators=await DailyAccumulator.find({'legs.matchId':match._id,status:'published'});
  let settled=0;
  for(const acc of accumulators){
    let changed=false;
    for(const leg of acc.legs){
      if(String(leg.matchId)!==String(match._id) || leg.result) continue;
      const result=evaluateMarket(leg.prediction,match);
      if(result){ leg.result=result; changed=true; }
    }
    if(!changed) continue;
    const results=acc.legs.map((leg:any)=>leg.result);
    if(results.includes('lost')) { acc.status='lost'; acc.result='lost'; }
    else if(results.every((r:any)=>r==='won' || r==='void')) {
      const hasWon=results.some((r:any)=>r==='won');
      acc.status=hasWon?'won':'void'; acc.result=acc.status;
    }
    await acc.save();
    settled++;
  }
  return settled;
}

export async function settleFinishedResults(){
  const matches=await Match.find({status:'finished'}).sort({updatedAt:-1}).limit(500);
  let predictions=0,bets=0,accumulators=0;
  for(const match of matches){
    const ps=await Prediction.find({matchId:match._id,status:'published'});
    for(const p of ps){ const result=evaluateMarket(p.prediction,match); if(result) { await settlePrediction(p,result); predictions++; } }
    const bod=await BetOfDay.find({matchId:match._id,status:'published'});
    for(const b of bod){ const result=evaluateMarket(b.prediction,match); if(result){await settleBetOfDay(b,result);bets++;} }
    accumulators += await settleAccumulatorForMatch(match);
  }
  return {predictions,bets,accumulators};
}
