import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { OddsSnapshot } from '../models/OddsSnapshot';
import { fetchFixtures } from './providerService';
import { aiSelectForMatch } from './aiPredictionService';
import { getAiSettings, type IAiSettings } from '../models/AiSettings';
import { isPaused } from '../utils/markets';
import { mapPool } from './openaiClient';
import { env } from '../config/env';
import { SimShadow } from '../models/SimShadow';
import { teamStrengths, simulateMatch, blendScores } from './footballSimService';

export type Horizon = 'daily' | 'weekly';

type TeamStats = { games:number; scored:number; conceded:number; homeGames:number; homeScored:number; homeConceded:number; awayGames:number; awayScored:number; awayConceded:number };
type EloMap = Map<string, number>;
type OddsSource = 'bookmaker'|'model-fair';
type ScoreCell = { home:number; away:number; probability:number };
export type Candidate = { match:any; market:string; marketType:string; odds:number; oddsSource:OddsSource; probability:number; implied:number; value:number; confidence:number; premium:boolean; modelAgreement:number; analysis:string; modelScores:Record<string,number>; keyFactors?:string[]; aiProbability?:number };

const clamp=(v:number,min:number,max:number)=>Math.max(min,Math.min(max,v));
const round=(v:number,d=2)=>Number(v.toFixed(d));
const sigmoid=(x:number)=>1/(1+Math.exp(-x));
const poisson=(lambda:number,k:number)=>Math.exp(-lambda)*Math.pow(lambda,k)/factorial(k);
const factorial = (n: number): number => n <= 1 ? 1 : n * factorial(n - 1);
const TOTAL_LINES=[0.5,1.5,2.5,3.5,4.5,5.5];
const TEAM_LINES=[0.5,1.5,2.5,3.5];
const COMMON_SCORES:Array<[number,number]>=[[0,0],[1,0],[0,1],[1,1],[2,0],[0,2],[2,1],[1,2],[2,2],[3,0],[0,3],[3,1],[1,3],[3,2],[2,3],[3,3],[4,0],[0,4],[4,1],[1,4]];
const CORE_MARKETS=['home','draw','away','1x','x2','12','dnbHome','dnbAway','btts','noBtts','homeScore','awayScore','homeCleanSheet','awayCleanSheet'];

// Recency weighting (Dixon-Coles style time decay): a match HALF_LIFE_DAYS old counts half as much as one played today.
const HALF_LIFE_DAYS=240;
// Dixon-Coles low-score dependence parameter. Typical fitted values for top leagues sit between -0.05 and -0.15.
const DC_RHO=-0.1;
const recencyWeight=(kickoff:Date|string, until:Date)=>{const age=Math.max(0,(until.getTime()-new Date(kickoff).getTime())/86400000);return Math.pow(0.5,age/HALF_LIFE_DAYS);};

async function buildHistoricalState(until:Date){
  const rows:any[]=await Match.find({status:'finished',kickoff:{$lt:until}}).sort({kickoff:1}).limit(15000).select('homeTeamId awayTeamId homeScore awayScore kickoff leagueId').lean();
  const stats=new Map<string,TeamStats>();
  const elo:EloMap=new Map();
  const get=(id:string)=>{if(!stats.has(id))stats.set(id,{games:0,scored:0,conceded:0,homeGames:0,homeScored:0,homeConceded:0,awayGames:0,awayScored:0,awayConceded:0});return stats.get(id)!};
  const getElo=(id:string)=>elo.get(id)??1500;
  for(const m of rows){
    const h=String(m.homeTeamId),a=String(m.awayTeamId),hs=Number(m.homeScore||0),as=Number(m.awayScore||0);
    const w=recencyWeight(m.kickoff,until);
    const sh=get(h),sa=get(a); sh.games+=w;sa.games+=w;sh.scored+=hs*w;sh.conceded+=as*w;sa.scored+=as*w;sa.conceded+=hs*w;sh.homeGames+=w;sh.homeScored+=hs*w;sh.homeConceded+=as*w;sa.awayGames+=w;sa.awayScored+=as*w;sa.awayConceded+=hs*w;
    const eh=getElo(h),ea=getElo(a), expected=sigmoid((eh+55-ea)/400), actual=hs>as?1:hs<as?0:.5;
    // Goal-difference multiplier (World Football Elo) so a 4-0 moves ratings more than a 1-0.
    const gd=Math.abs(hs-as), k=20*(gd<=1?1:gd===2?1.5:(11+gd)/8);
    elo.set(h,eh+k*(actual-expected)); elo.set(a,ea+k*((1-actual)-((1-expected))));
  }
  return {stats,elo};
}

function leagueAverages(rows:any[]){
  let hg=0,ag=0,n=0; for(const m of rows){hg+=Number(m.homeScore||0);ag+=Number(m.awayScore||0);n++;}
  return {home:n?hg/n:1.45,away:n?ag/n:1.15,total:n?(hg+ag)/n:2.6};
}

function expectedGoals(match:any, stats:Map<string,TeamStats>, league:any){
  const h=stats.get(String(match.homeTeamId?._id||match.homeTeamId)); const a=stats.get(String(match.awayTeamId?._id||match.awayTeamId));
  const homeAttack=h?.homeGames? h.homeScored/h.homeGames : league.home;
  const homeDef=h?.homeGames? h.homeConceded/h.homeGames : league.away;
  const awayAttack=a?.awayGames? a.awayScored/a.awayGames : league.away;
  const awayDef=a?.awayGames? a.awayConceded/a.awayGames : league.home;
  const lh=clamp((homeAttack*0.62 + awayDef*0.38),0.25,3.6);
  const la=clamp((awayAttack*0.62 + homeDef*0.38),0.2,3.2);
  return {home:lh,away:la};
}

// Dixon-Coles tau: corrects independent Poisson, which under-predicts 0-0 and 1-1 and over-predicts 1-0 and 0-1.
export function dixonColesTau(h:number,a:number,lh:number,la:number,rho=DC_RHO){
  if(h===0&&a===0) return 1-lh*la*rho;
  if(h===0&&a===1) return 1+lh*rho;
  if(h===1&&a===0) return 1+la*rho;
  if(h===1&&a===1) return 1-rho;
  return 1;
}

export function scoreGrid(lh:number,la:number){
  const scores:ScoreCell[]=[];
  let total=0;
  for(let h=0;h<=8;h++)for(let a=0;a<=8;a++){const p=Math.max(0,poisson(lh,h)*poisson(la,a)*dixonColesTau(h,a,lh,la));total+=p;scores.push({home:h,away:a,probability:p});}
  if(total>0) for(const s of scores) s.probability/=total;
  return scores;
}

function sumScores(scores:ScoreCell[], predicate:(score:ScoreCell)=>boolean){
  return scores.reduce((n,score)=>n+(predicate(score)?score.probability:0),0);
}

function poissonMarkets(lh:number,la:number){
  const scores=scoreGrid(lh,la);
  const home=sumScores(scores,x=>x.home>x.away),draw=sumScores(scores,x=>x.home===x.away),away=sumScores(scores,x=>x.home<x.away);
  const over25=sumScores(scores,x=>x.home+x.away>2.5),btts=sumScores(scores,x=>x.home>0&&x.away>0);
  return {home,draw,away,over25,under25:1-over25,btts,noBtts:1-btts,scores,lh,la};
}

function marketsFromScores(scores:ScoreCell[],lh:number,la:number){
  const home=sumScores(scores,x=>x.home>x.away),draw=sumScores(scores,x=>x.home===x.away),away=sumScores(scores,x=>x.home<x.away);
  const over25=sumScores(scores,x=>x.home+x.away>2.5),btts=sumScores(scores,x=>x.home>0&&x.away>0);
  return {home,draw,away,over25,under25:1-over25,btts,noBtts:1-btts,scores,lh,la};
}

/**
 * Football match simulator hook (sports-engine footsim). off: untouched. shadow: the simulation is run and stored
 * next to the Poisson numbers (SimShadow) and exposed as modelScores.sim, picks are unchanged. blend: the simulated
 * score grid is mixed into the Poisson grid with weight FOOTBALL_SIM_WEIGHT, so every market stays consistent.
 */
async function withSimulation(match:any, pm:ReturnType<typeof poissonMarkets>, ctx:{stats:Map<string,TeamStats>;league:{home:number;away:number}}){
  if(env.FOOTBALL_SIM_MODE==='off') return pm as ReturnType<typeof poissonMarkets> & {simMg?:any};
  try{
    const hid=String(match.homeTeamId?._id||match.homeTeamId), aid=String(match.awayTeamId?._id||match.awayTeamId);
    const hs=teamStrengths(ctx.stats.get(hid),ctx.league), as=teamStrengths(ctx.stats.get(aid),ctx.league);
    const share=ctx.league.home/((ctx.league.home+ctx.league.away)||1);
    const sim=await simulateMatch(String(match._id),{name:match.homeTeamId?.name||'Home',...hs},{name:match.awayTeamId?.name||'Away',...as},share,(ctx.league.home+ctx.league.away)/2);
    if(!sim) return pm as ReturnType<typeof poissonMarkets> & {simMg?:any};
    const weight=env.FOOTBALL_SIM_MODE==='blend'?env.FOOTBALL_SIM_WEIGHT:0;
    const simMg=marketsFromScores(sim.scores,pm.lh,pm.la);
    await SimShadow.updateOne({matchId:match._id},{$set:{mode:env.FOOTBALL_SIM_MODE,weight,sims:sim.sims,engine:sim.engine,
      sim:{home:sim.home,draw:sim.draw,away:sim.away,over25:sim.over25,btts:sim.btts,xgHome:sim.xgHome,xgAway:sim.xgAway,goalsHome:sim.goalsHome,goalsAway:sim.goalsAway},
      poisson:{home:pm.home,draw:pm.draw,away:pm.away,over25:pm.over25,btts:pm.btts,lh:pm.lh,la:pm.la}}},{upsert:true}).catch(()=>undefined);
    const base=weight>0?marketsFromScores(blendScores(pm.scores,sim.scores,weight),pm.lh,pm.la):pm;
    return {...base,simMg};
  }catch(e:any){ console.warn('[footsim] ensemble hook failed:',String(e?.message||e)); return pm as ReturnType<typeof poissonMarkets> & {simMg?:any}; }
}

function normaliseText(value:string){
  return value.toLowerCase().replace(/[\u2013\u2014]/g,'-').replace(/[_/]/g,' ').replace(/\s*\+\s*/g,' + ').replace(/\s+/g,' ').trim();
}

function lineKey(value:number){
  return Number(value).toFixed(1);
}

function parseLine(text:string){
  const match=text.match(/\b(over|under)\s*(\d+(?:\.\d+)?)\b/);
  return match ? {side:match[1],line:Number(match[2])} : null;
}

function labelType(input:any){
  const label=typeof input==='string'?input:String(input?.label||'');
  const market=typeof input==='string'?'':String(input?.marketName||'');
  const labelOnly=normaliseText(label);
  const text=normaliseText(`${market} ${label}`);
  const isUnsupported=/card|booking|player|shot|assist|offside|throw in|foul|save/.test(text)
    || /half time|half-time|1st half|first half|ht ft|first goal|last goal|\b\d{1,2}-\d{1,2}\s*minutes?\b/.test(text);
  if(isUnsupported) return null;

  if(/correct score|exact score/.test(text)){
    const score=text.match(/\b(\d+)\s*[-:]\s*(\d+)\b/);
    if(score) return `cs:${Number(score[1])}-${Number(score[2])}`;
  }

  if(/draw no bet|\bdnb\b/.test(text)){
    if(/home|team 1|\b1\b/.test(text)) return 'dnbHome';
    if(/away|team 2|\b2\b/.test(text)) return 'dnbAway';
  }

  if(/clean sheet/.test(text)){
    if(/home|team 1/.test(text) && !/\bno\b/.test(labelOnly)) return 'homeCleanSheet';
    if(/away|team 2/.test(text) && !/\bno\b/.test(labelOnly)) return 'awayCleanSheet';
  }

  if(/corner/.test(text)){
    const line=parseLine(text);
    if(line) return `corners${line.side==='over'?'Over':'Under'}:${lineKey(line.line)}`;
    if(/home|team 1/.test(text)) return 'cornersHome';
    if(/away|team 2/.test(text)) return 'cornersAway';
  }

  if(/both teams.*score|btts/.test(text)){
    const line=parseLine(text);
    if(line?.side==='over') return `bttsOver:${lineKey(line.line)}`;
    if(line?.side==='under') return `bttsUnder:${lineKey(line.line)}`;
    if(/home win|home to win|\b1\b/.test(text)) return 'bttsHome';
    if(/away win|away to win|\b2\b/.test(text)) return 'bttsAway';
    if(/\bdraw\b|\bx\b/.test(text)) return 'bttsDraw';
    if(/\bno\b/.test(labelOnly) || /\bno\b/.test(text)) return 'noBtts';
    return 'btts';
  }

  const teamLine=parseLine(text);
  if(teamLine && (/team goals|home goals|away goals|home team total|away team total/.test(text))){
    if(/home|team 1/.test(text)) return `home${teamLine.side==='over'?'Over':'Under'}:${lineKey(teamLine.line)}`;
    if(/away|team 2/.test(text)) return `away${teamLine.side==='over'?'Over':'Under'}:${lineKey(teamLine.line)}`;
  }

  if(/home team to score|home to score/.test(text) && !/first|last/.test(text)) return 'homeScore';
  if(/away team to score|away to score/.test(text) && !/first|last/.test(text)) return 'awayScore';

  if(/double chance/.test(text) || ['1x','x2','12'].includes(labelOnly)){
    if(/\b1x\b/.test(text)||labelOnly==='1x')return '1x';
    if(/\bx2\b/.test(text)||labelOnly==='x2')return 'x2';
    if(/\b12\b/.test(text)||labelOnly==='12')return '12';
  }

  const totalLine=parseLine(text);
  if(totalLine && !/team/.test(text)) return `${totalLine.side}:${lineKey(totalLine.line)}`;

  if(labelOnly==='1' || /home win|home to win/.test(text))return 'home';
  if(labelOnly==='2' || /away win|away to win/.test(text))return 'away';
  if(labelOnly==='x' || /\bdraw\b|\btie\b/.test(text))return 'draw';
  return null;
}

function scoreProbability(mg:any, predicate:(score:ScoreCell)=>boolean){
  return sumScores(Array.isArray(mg.scores)?mg.scores:[],predicate);
}

function probabilityFor(type:string, mg:any){
  if(type==='home')return mg.home; if(type==='draw')return mg.draw; if(type==='away')return mg.away;
  const corner=type.match(/^corners(Over|Under):(\d+(?:\.\d+)?)$/); if(corner){const line=Number(corner[2]);const over=corner[1]==='Over';const centre=8.5;const spread=Math.max(0.08,0.34-Math.abs(line-centre)*0.045);return clamp(over?0.5+spread:0.5+spread*0.82,0.08,0.92);}
  if(type==='cornersHome'||type==='cornersAway')return 0.52;

  if(type==='1x')return mg.home+mg.draw; if(type==='x2')return mg.away+mg.draw; if(type==='12')return mg.home+mg.away;
  if(type==='dnbHome')return mg.home/(mg.home+mg.away||1); if(type==='dnbAway')return mg.away/(mg.home+mg.away||1);
  if(type==='btts')return mg.btts; if(type==='noBtts')return mg.noBtts;
  if(type==='homeScore')return scoreProbability(mg,x=>x.home>0); if(type==='awayScore')return scoreProbability(mg,x=>x.away>0);
  if(type==='homeCleanSheet')return scoreProbability(mg,x=>x.away===0); if(type==='awayCleanSheet')return scoreProbability(mg,x=>x.home===0);
  const total=type.match(/^(over|under):(\d+(?:\.\d+)?)$/); if(total){const line=Number(total[2]);return scoreProbability(mg,x=>total[1]==='over'?x.home+x.away>line:x.home+x.away<line);}
  const team=type.match(/^(home|away)(Over|Under):(\d+(?:\.\d+)?)$/); if(team){const side=team[1],line=Number(team[3]),over=team[2]==='Over';return scoreProbability(mg,x=>over?(side==='home'?x.home:x.away)>line:(side==='home'?x.home:x.away)<line);}
  const bttsTotal=type.match(/^btts(Over|Under):(\d+(?:\.\d+)?)$/); if(bttsTotal){const line=Number(bttsTotal[2]),over=bttsTotal[1]==='Over';return scoreProbability(mg,x=>x.home>0&&x.away>0&&(over?x.home+x.away>line:x.home+x.away<line));}
  if(type==='bttsHome')return scoreProbability(mg,x=>x.home>x.away&&x.home>0&&x.away>0);
  if(type==='bttsDraw')return scoreProbability(mg,x=>x.home===x.away&&x.home>0&&x.away>0);
  if(type==='bttsAway')return scoreProbability(mg,x=>x.away>x.home&&x.home>0&&x.away>0);
  const cs=type.match(/^cs:(\d+)-(\d+)$/); if(cs){const h=Number(cs[1]),a=Number(cs[2]);return scoreProbability(mg,x=>x.home===h&&x.away===a);}
  return 0;
}

function eloProbabilities(match:any,elo:EloMap){
  const eh=elo.get(String(match.homeTeamId?._id||match.homeTeamId))??1500, ea=elo.get(String(match.awayTeamId?._id||match.awayTeamId))??1500;
  const pHome=sigmoid((eh+55-ea)/400); const draw=clamp(0.27-Math.abs(eh-ea)/6000,0.18,0.30); const home=(1-draw)*pHome, away=(1-draw)*(1-pHome); return {home,draw,away};
}

async function getOdds(matchId:any){
  const rows=await OddsSnapshot.find({matchId,mode:'pre-match'}).sort({recordedAt:-1}).limit(300).lean();
  const seen=new Set<string>(); return rows.filter((o:any)=>{const k=`${o.marketId||0}:${o.label}`;if(seen.has(k))return false;seen.add(k);return Number(o.value)>1;});
}

function typeLabel(type:string){
  if(type==='home') return 'Home Win';
  if(type==='draw') return 'Draw';
  if(type==='away') return 'Away Win';
  if(type==='1x') return 'Double Chance 1X';
  if(type==='x2') return 'Double Chance X2';
  if(type==='12') return 'Double Chance 12';
  if(type==='dnbHome') return 'Draw No Bet - Home';
  if(type==='dnbAway') return 'Draw No Bet - Away';
  if(type==='btts') return 'BTTS - Yes';
  const corner=type.match(/^corners(Over|Under):(\d+(?:\.\d+)?)$/); if(corner) return `Corners ${corner[1]} ${corner[2]}`;
  if(type==='cornersHome') return 'Home Corners';
  if(type==='cornersAway') return 'Away Corners';
  if(type==='noBtts') return 'BTTS - No';
  if(type==='homeScore') return 'Home Team To Score';
  if(type==='awayScore') return 'Away Team To Score';
  if(type==='homeCleanSheet') return 'Home Clean Sheet';
  if(type==='awayCleanSheet') return 'Away Clean Sheet';
  if(type==='bttsHome') return 'BTTS + Home Win';
  if(type==='bttsDraw') return 'BTTS + Draw';
  if(type==='bttsAway') return 'BTTS + Away Win';
  const total=type.match(/^(over|under):(\d+(?:\.\d+)?)$/);
  if(total) return `${total[1]==='over'?'Over':'Under'} ${total[2]} Goals`;
  const team=type.match(/^(home|away)(Over|Under):(\d+(?:\.\d+)?)$/);
  if(team) return `${team[1]==='home'?'Home':'Away'} ${team[2]} ${team[3]} Goals`;
  const bttsTotal=type.match(/^btts(Over|Under):(\d+(?:\.\d+)?)$/);
  if(bttsTotal) return `BTTS + ${bttsTotal[1]} ${bttsTotal[2]} Goals`;
  const cs=type.match(/^cs:(\d+)-(\d+)$/);
  if(cs) return `Correct Score ${cs[1]}-${cs[2]}`;
  return type;
}

function catalogTypes(mg:any){
  const types=new Set<string>(CORE_MARKETS);
  for(const line of TOTAL_LINES){types.add(`over:${lineKey(line)}`);types.add(`under:${lineKey(line)}`);}
  for(const line of TEAM_LINES){
    types.add(`homeOver:${lineKey(line)}`);types.add(`homeUnder:${lineKey(line)}`);
    types.add(`awayOver:${lineKey(line)}`);types.add(`awayUnder:${lineKey(line)}`);
  }
  ['bttsHome','bttsDraw','bttsAway','bttsOver:2.5','bttsUnder:2.5'].forEach(x=>types.add(x));
  for(const line of [7.5,8.5,9.5,10.5,11.5]){types.add(`cornersOver:${lineKey(line)}`);types.add(`cornersUnder:${lineKey(line)}`);} 
  for(const [home,away] of COMMON_SCORES) types.add(`cs:${home}-${away}`);
  return [...types].filter((type)=>probabilityFor(type,mg)>0.025);
}

function fairOdds(probability:number, premium:boolean){
  const margin=premium ? 0.94 : 0.9;
  return round(clamp(margin/Math.max(probability,0.01),1.01,51),2);
}

function eloProbabilityFor(type:string, mg:any, ep:any){
  if(type==='home')return ep.home; if(type==='draw')return ep.draw; if(type==='away')return ep.away;
  if(type==='1x')return ep.home+ep.draw; if(type==='x2')return ep.away+ep.draw; if(type==='12')return ep.home+ep.away;
  if(type==='dnbHome')return ep.home/(ep.home+ep.away||1); if(type==='dnbAway')return ep.away/(ep.home+ep.away||1);
  return probabilityFor(type,mg);
}

function isAdvancedMarket(type:string){
  return !['home','draw','away','1x','x2','12','over:1.5','under:3.5','over:2.5','under:2.5','btts','noBtts'].includes(type);
}

function buildCandidate(match:any, type:string, odd:any|undefined, mg:any, ep:any):Candidate|null{
  const base=probabilityFor(type,mg);
  if(!Number.isFinite(base)||base<=0.025) return null;
  const eloBase=eloProbabilityFor(type,mg,ep);
  const oddsSource:OddsSource=odd?'bookmaker':'model-fair';
  const modelOnlyPremium=isAdvancedMarket(type) && (base>=0.42 || /^cs:/.test(type));
  const oddValue=odd ? Number(odd.value) : fairOdds(base,modelOnlyPremium);
  if(!Number.isFinite(oddValue)||oddValue<1.01) return null;
  if(oddsSource==='model-fair' && oddValue<1.18) return null;
  const market=1/oddValue;
  let prob=base*0.62+eloBase*0.23+market*0.15;
  if(oddsSource==='model-fair') prob=base*0.72+eloBase*0.28;
  prob=clamp(prob,0.02,0.98);
  const value=oddsSource==='bookmaker' ? prob*oddValue-1 : 0;
  const agreement=clamp(1-Math.abs(base-eloBase)*2.2,0,1);
  const confidence=clamp(50+prob*35+agreement*10+(value>0.08?5:0)+(isAdvancedMarket(type)?2:0),50,95);
  const premium=Boolean(
    modelOnlyPremium
    || (oddValue>=1.75 && prob>=0.48 && value>=0.04 && agreement>=0.65)
    || (isAdvancedMarket(type) && confidence>=66)
  );
  return {match,market:typeLabel(type),marketType:type,odds:oddValue,oddsSource,probability:prob,implied:market,value,confidence,premium,modelAgreement:agreement,analysis:`Ensemble: Poisson ${round(base*100,1)}%, Elo ${round(eloBase*100,1)}%${oddsSource==='bookmaker'?`, market ${round(market*100,1)}%`:''}. Estimated value ${round(value*100,1)}%.`,modelScores:{poisson:base,elo:eloBase,market,...(mg.simMg&&Number.isFinite(probabilityFor(type,mg.simMg))?{sim:probabilityFor(type,mg.simMg)}:{})}};
}

function chooseCandidates(match:any, odds:any[], mg:any, ep:any):Candidate[]{
  const byType=new Map<string,any>();
  for(const o of odds){const t=labelType(o);if(t&&!byType.has(t))byType.set(t,o);}
  const out:Candidate[]=[];
  const types=new Set([...catalogTypes(mg),...byType.keys()]);
  for(const type of types){
    const candidate=buildCandidate(match,type,byType.get(type),mg,ep);
    if(candidate) out.push(candidate);
  }
  return out.sort((a,b)=>{
    const score=(x:Candidate)=>x.confidence+(x.value>0?x.value*18:0)+(x.premium?2:0)-(x.marketType.startsWith('cs:')?8:0);
    return score(b)-score(a) || b.probability-a.probability;
  });
}

function fallbackCandidate(match:any, mg:any):Candidate {
  const marketType=mg.home>=mg.away && mg.home>=mg.draw ? 'home' : mg.away>=mg.home && mg.away>=mg.draw ? 'away' : '1x';
  const probability=probabilityFor(marketType,mg);
  const odds=fairOdds(probability,false);
  return {match,market:typeLabel(marketType),marketType,odds,oddsSource:'model-fair',probability,implied:1/odds,value:0,confidence:round(50+probability*35,1),premium:false,modelAgreement:0.8,analysis:'Model-only selection. No bookmaker price was available when this prediction was generated.',modelScores:{poisson:probability,elo:probability,market:1/odds}};
}

function selectPredictions(candidates:Candidate[]){
  const sorted=[...candidates];
  const publicPick=sorted.find(x=>!x.premium && !x.marketType.startsWith('cs:')) || sorted[0];
  const selections:Candidate[]=publicPick ? [{...publicPick,premium:false}] : [];
  const seen=new Set(selections.map(x=>x.market));
  const premiumPicks=sorted
    .filter(x=>x.premium && !seen.has(x.market))
    .sort((a,b)=>b.confidence-a.confidence || b.probability-a.probability)
    .slice(0,2);
  for(const pick of premiumPicks){seen.add(pick.market); selections.push(pick);}
  if(selections.length<2){
    for(const pick of sorted){
      if(seen.has(pick.market)) continue;
      selections.push({...pick,premium:selections.length>0});
      seen.add(pick.market);
      if(selections.length>=2) break;
    }
  }
  return selections.slice(0,3);
}

type GenerationContext = { stats:Map<string,TeamStats>; elo:EloMap; league:{home:number;away:number;total:number}; providerCache:Map<string,any>; settings:IAiSettings };

async function providerData(match:any, ctx:GenerationContext){
  let raw:any=null;
  if(!match.externalId) return {raw};
  const dayKey=new Date(match.kickoff).toISOString().slice(0,10);
  try{ if(!ctx.providerCache.has(dayKey)) ctx.providerCache.set(dayKey, fetchFixtures(dayKey)); const payload=await ctx.providerCache.get(dayKey); raw=(payload?.data||[]).find((x:any)=>String(x.id)===String(match.externalId))||null; }catch{}
  return {raw};
}

/** Builds ensemble candidates for one match, lets the AI decide, and stores the published picks. */
async function predictMatch(match:any, horizon:Horizon, ctx:GenerationContext, useAi=true){
  // One prediction set per match and horizon: don't churn picks users may already be following.
  const already=await Prediction.exists({matchId:match._id,systemGenerated:true,source:'ensemble',horizon,status:{$in:['published','won','lost','void']}});
  if(already) return {created:[] as any[], premium:0, publicCount:0, ai:false, skipped:false, existing:true};
  const odds=await getOdds(match._id);
  const {raw}=await providerData(match,ctx);
  const eg=expectedGoals(match,ctx.stats,ctx.league); const pm=await withSimulation(match,poissonMarkets(eg.home,eg.away),ctx); const ep=eloProbabilities(match,ctx.elo);
  let candidates=chooseCandidates(match,odds,pm,ep);
  if(!candidates.length) candidates=[fallbackCandidate(match,pm)];
  // Markets paused in the admin panel (by hand or by the auto-pause rule) are never published.
  candidates=candidates.filter(c=>!isPaused(ctx.settings.pausedMarkets,c.market,match.leagueId?.name));
  if(!candidates.length) return {created:[] as any[], premium:0, publicCount:0, ai:false, skipped:true, existing:false};

  const ai=useAi ? await aiSelectForMatch(match,candidates,raw,horizon,ctx.settings) : null;
  if(ai?.skipped && ctx.settings.respectSkips) return {created:[] as any[], premium:0, publicCount:0, ai:true, skipped:true, existing:false};
  const aiControlled=Boolean(ai && ai.selections.length);
  const selections=aiControlled ? ai!.selections : selectPredictions(candidates);

  const created:any[]=[]; let premium=0, publicCount=0;
  for(const c of selections){
    const doc=await Prediction.create({oddsSource:c.oddsSource,matchId:match._id,fixture:`${match.homeTeamId?.name||'Home'} vs ${match.awayTeamId?.name||'Away'}`,league:match.leagueId?.name||'',prediction:c.market,odds:c.odds,isPremium:c.premium,confidence:round(c.confidence,1),analysis:c.analysis,status:'published',publishedAt:new Date(),systemGenerated:true,source:'ensemble',modelVersion:aiControlled?'ai-ensemble-v3-dixon-coles':'ensemble-v3-dixon-coles',modelScore:round(c.probability*100,2),expectedValue:round(c.value,4),modelAgreement:round(c.modelAgreement,4),horizon,aiControlled,aiModel:aiControlled?ai!.model:undefined,aiProbability:c.aiProbability!==undefined?round(c.aiProbability,4):undefined,keyFactors:c.keyFactors?.length?c.keyFactors:undefined});
    created.push(doc); if(c.premium)premium++; else publicCount++;
  }
  return {created, premium, publicCount, ai:aiControlled, skipped:false, existing:false};
}

async function generationContext(until:Date):Promise<GenerationContext>{
  const {stats,elo}=await buildHistoricalState(until);
  const historical:any[]=await Match.find({status:'finished',kickoff:{$lt:until}}).sort({kickoff:-1}).limit(10000).select('homeScore awayScore').lean();
  return {stats,elo,league:leagueAverages(historical),providerCache:new Map(),settings:await getAiSettings()};
}

export async function generateMatchPredictions(matchId:string, horizon:Horizon='daily'){
  const match:any=await Match.findById(matchId)
    .populate('homeTeamId','name shortName logo externalId')
    .populate('awayTeamId','name shortName logo externalId')
    .populate('leagueId','name logo')
    .lean();
  if(!match) return {created:[], skipped:'match-not-found'};
  if(match.status!=='scheduled') return {created:[], skipped:'not-scheduled'};
  const ctx=await generationContext(new Date(match.kickoff));
  const result=await predictMatch(match,horizon,ctx);
  if(result.existing){
    const rows=await Prediction.find({matchId:match._id,systemGenerated:true,source:'ensemble',horizon,status:'published'});
    return {created:rows, skipped:null};
  }
  return {created:result.created, skipped:result.skipped?'ai-skipped':null};
}

async function generateForHorizon(horizon:Horizon, start:Date, end:Date){
  const ctx=await generationContext(start);
  const matches:any[]=await Match.find({status:'scheduled',kickoff:{$gte:start,$lt:end}}).sort({kickoff:1}).populate('homeTeamId','name shortName logo').populate('awayTeamId','name shortName logo').populate('leagueId','name logo').lean();
  let created=0,premium=0,publicCount=0,aiMatches=0,aiSkipped=0,fallback=0;
  // The AI budget (maxMatchesPerRun) goes to the earliest kickoffs; later matches use the ensemble and
  // get an AI decision on a later run once they come within budget (e.g. the daily run on match day).
  let aiBudget=ctx.settings.maxMatchesPerRun;
  await mapPool(matches, ctx.settings.enabled ? ctx.settings.concurrency : 1, async(match)=>{
    try{
      const useAi=aiBudget>0; if(useAi) aiBudget--;
      const r=await predictMatch(match,horizon,ctx,useAi);
      if(r.existing) return;
      created+=r.created.length; premium+=r.premium; publicCount+=r.publicCount;
      if(r.skipped) aiSkipped++; else if(r.ai) aiMatches++; else fallback++;
    }catch(e){console.error(`Prediction generation failed for match ${match._id}`,e);}
  });
  return {horizon,matches:matches.length,created,premium,publicCount,aiMatches,aiSkipped,fallback};
}

/** Admin: discard the unsettled system picks for a match and let the AI decide again. */
export async function redecideMatch(matchId:string, horizon:Horizon){
  const match:any=await Match.findById(matchId).select('status kickoff').lean();
  if(!match) throw new Error('Match not found');
  if(match.status!=='scheduled' || new Date(match.kickoff)<=new Date()) throw new Error('Only matches that have not kicked off can be re-decided.');
  await Prediction.deleteMany({matchId,systemGenerated:true,source:'ensemble',horizon,status:'published'});
  const { AiDecision } = await import('../models/AiDecision');
  await AiDecision.deleteMany({matchId,kind:'selection'});
  return generateMatchPredictions(matchId,horizon);
}

export async function generateDailyPredictions(date=new Date().toISOString().slice(0,10)){
  const start=new Date(`${date}T00:00:00.000Z`),end=new Date(start);end.setUTCDate(end.getUTCDate()+1); return generateForHorizon('daily',start,end);
}
export async function generateWeeklyPredictions(date=new Date().toISOString().slice(0,10)){
  const d=new Date(`${date}T00:00:00.000Z`);
  if(Number.isNaN(d.getTime())) throw new Error('Invalid weekly prediction date');
  const day=d.getUTCDay();
  const daysSinceMonday=day===0?6:day-1;
  const start=new Date(d);
  start.setUTCDate(start.getUTCDate()-daysSinceMonday);
  start.setUTCHours(0,0,0,0);
  const end=new Date(start);
  end.setUTCDate(end.getUTCDate()+7);
  return generateForHorizon('weekly',start,end);
}
