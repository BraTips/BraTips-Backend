import { providerConfig } from '../config/providers';
import { OddsSnapshot } from '../models/OddsSnapshot';
import { env } from '../config/env';
import * as espn from './espnFootball';

/** ESPN (free, no key) is the default football source; set FOOTBALL_PROVIDER=sportmonks to use Sportmonks. */
export function useEspn(){ return env.FOOTBALL_PROVIDER!=='sportmonks'; }

type IncludeRequest = {
  path: string;
  includes: string[];
  optionalIncludes?: string[];
};

async function requestJson(url: string) {
  const c = providerConfig().sportmonks;

  if (!c.apiKey) {
    throw new Error(
      "Sportmonks API key is missing. Please set FOOTBALL_API_KEY in .env"
    );
  }

  const separator = url.includes("?") ? "&" : "?";
  const requestUrl =
    `${url}${separator}api_token=${encodeURIComponent(c.apiKey)}`;

  const r = await fetch(requestUrl, {
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20000),
  });

  const body = await r.json();

  if (!r.ok) {
    throw new Error(
      body?.message ||
      body?.error ||
      `Sportmonks request failed with HTTP ${r.status}`
    );
  }

  return body;
}

function errorMessage(error:any) {
  return String(error?.message || error || '');
}

export function isProviderAccessError(error:any) {
  return /do not have access|not included in your subscription|forbidden|unauthorized/i.test(errorMessage(error));
}

function inaccessibleInclude(error:any) {
  return errorMessage(error).match(/access to the ['"]([^'"]+)['"] include/i)?.[1]?.toLowerCase();
}

function includeRoot(include:string) {
  return include.split('.')[0].toLowerCase();
}

const disabledOptionalIncludeRoots = new Set<string>();

async function requestJsonWithOptionalIncludes({ path, includes, optionalIncludes = [] }: IncludeRequest) {
  const optionalRoots = new Set(optionalIncludes.map(includeRoot));
  let active = includes.filter((include) => !disabledOptionalIncludeRoots.has(includeRoot(include)));

  while (true) {
    try {
      return await requestJson(url(path, { include: active.join(';') }));
    } catch (error) {
      const blocked = inaccessibleInclude(error);
      if (blocked && !optionalRoots.has(blocked)) throw error;
      const next = active.filter((include) => {
        const root = includeRoot(include);
        return blocked ? root !== blocked : !optionalRoots.has(root);
      });

      if (!isProviderAccessError(error) || next.length === active.length) throw error;

      if (blocked) disabledOptionalIncludeRoots.add(blocked);
      else optionalRoots.forEach((root) => disabledOptionalIncludeRoots.add(root));
      console.warn(
        `Sportmonks optional include unavailable${blocked ? ` (${blocked})` : ''}; retrying without it.`
      );
      active = next;
    }
  }
}

function requireToken() { const c = providerConfig().sportmonks; if (!c.apiKey) throw new Error('Sportmonks is not configured. Set FOOTBALL_API_KEY in bratips-backend/.env.'); return c; }
function url(path: string, params: Record<string,string|undefined> = {}) { const c=requireToken(); const u=new URL(`${c.baseUrl}${path}`); Object.entries(params).forEach(([k,v])=>v!==undefined&&u.searchParams.set(k,v)); return u.toString(); }

const fixtureIncludes = ['participants','scores','state','events.type','lineups.player','statistics.type','xgfixture.type','predictions.type','league','venue'];
const optionalFixtureIncludes = ['events.type','lineups.player','statistics.type','xgfixture.type','predictions.type'];

export async function fetchLiveFootball() {
  if(useEspn()) return espn.fetchLiveFootball();
  requireToken();
  return requestJson(url('/livescores/inplay', { include:'participants;scores;events.type;periods;league;venue;state' }));
}
export async function fetchFixtures(date: string) {
  if(useEspn()) return espn.fetchFixtures(date);
  requireToken();
  return requestJsonWithOptionalIncludes({ path: `/fixtures/date/${encodeURIComponent(date)}`, includes: fixtureIncludes, optionalIncludes: optionalFixtureIncludes });
}
export async function fetchFixturesBetween(startDate: string, endDate: string) {
  if(useEspn()) return espn.fetchFixturesBetween(startDate, endDate);
  requireToken();
  return requestJsonWithOptionalIncludes({ path: `/fixtures/between/${encodeURIComponent(startDate)}/${encodeURIComponent(endDate)}`, includes: fixtureIncludes, optionalIncludes: optionalFixtureIncludes });
}
export async function fetchFixture(fixtureId: string) {
  if(useEspn()) return espn.fetchFixture(fixtureId);
  requireToken();
  return requestJsonWithOptionalIncludes({ path: `/fixtures/${encodeURIComponent(fixtureId)}`, includes: fixtureIncludes, optionalIncludes: optionalFixtureIncludes });
}
export async function fetchOdds(mode:'pre-match'|'inplay'='pre-match') {
  if(useEspn()) return espn.fetchOdds(mode);
  requireToken();
  return requestJson(url(`/odds/${mode}`, { include:'market;bookmaker;fixture' }));
}
export async function fetchFixtureOdds(fixtureId:string, mode:'pre-match'|'inplay'='pre-match') {
  if(useEspn()) return espn.fetchFixtureOdds(fixtureId, mode);
  requireToken();
  return requestJson(url(`/odds/${mode}/fixtures/${encodeURIComponent(fixtureId)}`, { include:'market;bookmaker;fixture' }));
}

export async function fetchFixtureValueBets(fixtureId:string) {
  if(useEspn()) return espn.fetchFixtureValueBets(fixtureId);
  requireToken();
  return requestJson(url(`/predictions/value-bets/fixtures/${encodeURIComponent(fixtureId)}`, { include:'type;fixture' }));
}

export async function fetchHeadToHead(team1ExternalId:string, team2ExternalId:string) {
  if(useEspn()) return espn.fetchHeadToHead(team1ExternalId, team2ExternalId);
  requireToken();
  return requestJson(url(`/fixtures/head-to-head/${encodeURIComponent(team1ExternalId)}/${encodeURIComponent(team2ExternalId)}`, { include:'participants;scores;league;venue;state' }));
}

export async function fetchStandingsBySeason(seasonExternalId:string) {
  if(useEspn()) return espn.fetchStandingsBySeason(seasonExternalId);
  requireToken();
  return requestJson(url(`/standings/seasons/${encodeURIComponent(seasonExternalId)}`, { include:'participant;details.type' }));
}

export async function fetchTeamRecentFixtures(teamExternalId:string, days=90) {
  if(useEspn()) return espn.fetchTeamRecentFixtures(teamExternalId, days);
  requireToken();
  const end=new Date();
  const start=new Date(end.getTime()-days*24*60*60*1000);
  const iso=(d:Date)=>d.toISOString().slice(0,10);
  return requestJson(url(`/fixtures/between/date/${iso(start)}/${iso(end)}/${encodeURIComponent(teamExternalId)}`, { include:'participants;scores;league;state' }));
}

export async function fetchXGoals(fixtureId:string) {
  if(useEspn()) return espn.fetchXGoals(fixtureId);
  requireToken();
  return requestJson(url(`/fixtures/${encodeURIComponent(fixtureId)}`, { include:'xgfixture.type;lineups.xGLineup.type;participants;scores' }));
}

function parseOddDate(value:any){
  if(!value) return undefined;
  const d=new Date(value);
  return Number.isNaN(d.getTime())?undefined:d;
}

function flattenOdds(payload:any){
  const data=Array.isArray(payload?.data)?payload.data:[];
  return data.map((o:any)=>({
    fixtureId:String(o.fixture_id ?? o.fixture?.id ?? ''),
    bookmakerId:Number(o.bookmaker_id ?? o.bookmaker?.id) || undefined,
    bookmakerName:o.bookmaker?.name || o.bookmaker?.title || '',
    marketId:Number(o.market_id ?? o.market?.id) || undefined,
    marketName:o.market?.name || o.market_description || '',
    label:String(o.label ?? o.name ?? ''),
    value:Number(o.value),
    bookmakerUpdatedAt:parseOddDate(o.latest_bookmaker_update || o.last_update || o.updated_at)
  })).filter((x:any)=>x.fixtureId && x.label && Number.isFinite(x.value) && x.value>0);
}

export async function syncFixtureOdds(match:any, mode:'pre-match'|'inplay'='pre-match') {
  if(!match?.externalId) return 0;
  const payload=await fetchFixtureOdds(String(match.externalId),mode);
  const odds=flattenOdds(payload);
  let saved=0;
  for(const odd of odds){
    const previous=await OddsSnapshot.findOne({matchId:match._id,bookmakerId:odd.bookmakerId,marketId:odd.marketId,label:odd.label,mode}).sort({recordedAt:-1});
    const changed=!previous || previous.value!==odd.value;
    if(!changed) continue;
    const movementPct=previous?.value ? Number(((odd.value-previous.value)/previous.value*100).toFixed(2)) : undefined;
    await OddsSnapshot.create({matchId:match._id,fixtureExternalId:odd.fixtureId,bookmakerId:odd.bookmakerId,bookmakerName:odd.bookmakerName,marketId:odd.marketId,marketName:odd.marketName,label:odd.label,value:odd.value,previousValue:previous?.value,movementPct,mode,bookmakerUpdatedAt:odd.bookmakerUpdatedAt,recordedAt:new Date()});
    saved++;
  }
  return saved;
}

export async function syncUpcomingOdds(limit=80){
  const { Match } = await import('../models/Match');
  const now=new Date(); const end=new Date(now.getTime()+72*60*60*1000);
  const matches=await Match.find({status:'scheduled',kickoff:{$gte:now,$lte:end},externalId:useEspn()?/^espn:/:{$exists:true,$ne:''}}).sort({kickoff:1}).limit(limit);
  let saved=0;
  for(const match of matches){
    try{ saved+=await syncFixtureOdds(match,'pre-match'); }catch(e){ if(isProviderAccessError(e)){ console.warn('Odds sync skipped because the provider plan does not allow this endpoint.'); break; } console.error('Odds sync failed',String(match.externalId),e); }
  }
  return {matches:matches.length,saved};
}

export { flattenOdds };

function cleanExternalId(value:any) {
  const id = String(value ?? '').trim();
  return id || undefined;
}

function cleanText(value:any, fallback:string) {
  const text = String(value ?? '').trim();
  return text || fallback;
}

function isDuplicateKeyError(error:any) {
  return error?.code === 11000 || error?.codeName === 'DuplicateKey';
}

async function upsertLeague(League:any, fixture:any) {
  const externalId = cleanExternalId(fixture.league_id ?? fixture.league?.id);
  const name = cleanText(fixture.league?.name, externalId ? `League ${externalId}` : 'Unknown League');
  const country = cleanText(fixture.league?.country?.name ?? fixture.league?.country, 'Unknown');
  const update = { name, country, logo: fixture.league?.image_path || '', active: true, ...(externalId ? { externalId } : {}) };
  const selectors = externalId ? [{ externalId }, { name, country }] : [{ name, country }];

  try {
    return await League.findOneAndUpdate(
      { $or: selectors },
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await League.findOne({ name, country }) || (externalId ? await League.findOne({ externalId }) : null);
    if (!existing) throw error;
    return League.findByIdAndUpdate(existing._id, update, { new: true });
  }
}

async function upsertSeason(Season:any, league:any, fixture:any) {
  const externalId = cleanExternalId(fixture.season_id ?? fixture.season?.id);
  if (!externalId) return null;

  const name = cleanText(fixture.season?.name, `Season ${externalId}`);
  const update = { leagueId: league._id, externalId, name, active: true };

  try {
    return await Season.findOneAndUpdate(
      { leagueId: league._id, $or: [{ externalId }, { name }] },
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await Season.findOne({ leagueId: league._id, name }) || await Season.findOne({ leagueId: league._id, externalId });
    if (!existing) throw error;
    return Season.findByIdAndUpdate(existing._id, update, { new: true });
  }
}

export async function syncFixtures(fixtures:any[], statusOverride?: 'scheduled'|'live'|'finished'|'postponed'|'cancelled') {
  const { League } = await import('../models/League'); const { Team } = await import('../models/Team'); const { Match } = await import('../models/Match'); const { Season } = await import('../models/Season');
  let upserted=0;
  for (const f of fixtures) {
    const participants = Array.isArray(f.participants) ? f.participants : [];
    const home = participants.find((p:any)=>p.meta?.location==='home') || participants[0];
    const away = participants.find((p:any)=>p.meta?.location==='away') || participants[1];
    const league = await upsertLeague(League, f);
    const season = await upsertSeason(Season, league, f);
    const saveTeam=async(p:any)=>Team.findOneAndUpdate({externalId:String(p?.id ?? '')},{externalId:String(p?.id ?? ''),name:p?.name||'Unknown',shortName:p?.short_code||'',logo:p?.image_path || p?.image?.path || p?.logo || '',active:true},{upsert:true,new:true,setDefaultsOnInsert:true});
    const homeTeam=await saveTeam(home), awayTeam=await saveTeam(away);
    const scores=Array.isArray(f.scores)?f.scores:[];
    const scoreFor=(participantId:any)=>{
      const candidates=scores.filter((s:any)=>String(s.participant_id)===String(participantId));
      const preferred=candidates.find((s:any)=>String(s.description||'').toUpperCase()==='CURRENT')
        || candidates.find((s:any)=>/2ND|SECOND|1ST|FIRST|HALF|FULL|FINAL|CURRENT/i.test(String(s.description||'')))
        || candidates[0];
      return Number(preferred?.score?.goals ?? preferred?.goals ?? 0);
    };
    const state=[f.state?.developer_name,f.state?.short_name,f.state?.name,f.state?.description].filter(Boolean).join(' ');
    const stateId=Number(f.state?.id);
    const hasResult=Boolean(f.result_info||f.finished_at||f.final_score) || scores.length>0;
    const detectedStatus=/LIVE|INPLAY|HALFTIME|1ST_HALF|2ND_HALF|FIRST_HALF|SECOND_HALF|BREAK/i.test(state)
      ? 'live'
      : /POSTPONED/i.test(state)
        ? 'postponed'
        : /CANCELLED|CANCELED/i.test(state)
          ? 'cancelled'
          : /FT|FINISHED|AFTER_EXTRA_TIME|AFTER_PENALTIES|AWARDED|FT_PEN|ENDED|COMPLETE/i.test(state)
            ? 'finished'
            : (stateId===5 || stateId===6 || stateId===7 || stateId===8) && hasResult
              ? 'finished'
              : 'scheduled';
          const status=statusOverride || detectedStatus;
    await Match.findOneAndUpdate({externalId:String(f.id)},{externalId:String(f.id),leagueId:league!._id,seasonId:season?._id,homeTeamId:homeTeam!._id,awayTeamId:awayTeam!._id,kickoff:new Date(f.starting_at),status,homeScore:scoreFor(home?.id),awayScore:scoreFor(away?.id),venue:{name:f.venue?.name,city:f.venue?.city}},{upsert:true,new:true,setDefaultsOnInsert:true});
    upserted++;
  }
  return upserted;
}

export async function syncLiveFixtures(fixtures:any[]) {
  const { Match } = await import('../models/Match');
  const activeExternalIds=[...new Set(fixtures.map((f:any)=>cleanExternalId(f.id)).filter(Boolean))];
  const upserted=await syncFixtures(fixtures);
  const staleFilter:any={status:'live',externalId:{$exists:true,$ne:''}};
  if(activeExternalIds.length) staleFilter.externalId={$nin:activeExternalIds};
  const stale=await Match.find(staleFilter).sort({kickoff:1}).limit(100);
  let refreshed=0;
  for(const match of stale){
    try{
      const payload:any=await fetchFixture(String(match.externalId));
      if(payload?.data) refreshed+=await syncFixtures([payload.data]);
    }catch(e){console.error('Stale live fixture refresh failed',String(match.externalId),e);}
  }
  return {upserted,refreshed,staleChecked:stale.length};
}
