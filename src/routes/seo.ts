import { Router } from 'express';
import { env } from '../config/env';
import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';

/**
 * Server-rendered match preview pages and a sitemap, so search engines can index every fixture.
 * The public site (Vercel) rewrites /preview/* and /sitemap.xml to these routes, so they appear
 * on the main domain.
 */
export const seoRouter = Router();

const site = () => env.WEB_URL.replace(/\/$/, '');
const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const slugPart = (v: string) => String(v || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function previewSlug(m: any) {
  const d = new Date(m.kickoff).toISOString().slice(0, 10);
  return `${slugPart(m.homeTeamId?.name)}-vs-${slugPart(m.awayTeamId?.name)}-${d}-${m._id}`;
}
export function idFromSlug(slug: string) {
  return String(slug).match(/([a-f\d]{24})$/i)?.[1] || null;
}

function page(input: { title: string; description: string; canonical: string; body: string; jsonLd?: unknown }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(input.title)}</title><meta name="description" content="${esc(input.description)}"><link rel="canonical" href="${esc(input.canonical)}">
<meta property="og:type" content="article"><meta property="og:title" content="${esc(input.title)}"><meta property="og:description" content="${esc(input.description)}"><meta property="og:url" content="${esc(input.canonical)}"><meta property="og:site_name" content="BraTipsters"><meta name="twitter:card" content="summary">
<link rel="icon" href="${site()}/favicon.svg">${input.jsonLd ? `<script type="application/ld+json">${JSON.stringify(input.jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
<style>
:root{--ink:#0e1a30;--muted:#59667d;--line:#dfe4ec;--signal:#e8245c;--gold:#b7861a;--pitch:#11875d}
*{box-sizing:border-box}body{margin:0;font:15px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--ink);background:#eef1f6}
a{color:inherit}.top{background:#fff;border-bottom:1px solid var(--line)}.wrap{max-width:860px;margin:0 auto;padding:0 20px}
.top .wrap{display:flex;align-items:center;justify-content:space-between;height:60px}.top img{height:28px;display:block}
.btn{display:inline-block;background:var(--signal);color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:10px}
.hero{background:#0b1527;color:#fff;border-radius:18px;padding:26px;margin:24px 0}.hero small{color:#93a1b8}
h1{font-size:clamp(28px,5vw,40px);line-height:1.1;margin:6px 0 8px}h2{font-size:22px;margin:28px 0 10px}
.panel{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px 20px}
.pick{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 0;border-top:1px solid #eef1f5}.pick:first-child{border-top:0}
.pick b{font-size:16px}.odds{font-size:26px;font-weight:800;font-variant-numeric:tabular-nums}.muted{color:var(--muted)}
.chip{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;background:#eef1f6;color:var(--muted)}
.chip.ai{background:var(--ink);color:#fff}.chip.prem{background:#fbf3df;color:var(--gold)}
.form{display:flex;gap:4px}.form span{width:24px;height:24px;border-radius:5px;display:grid;place-items:center;font-size:12px;font-weight:700;color:#fff;background:#94a3b8}
.form .W{background:var(--pitch)}.form .L{background:var(--signal)}.cols{display:grid;grid-template-columns:1fr 1fr;gap:14px}
ul{padding-left:18px}.foot{font-size:12.5px;color:var(--muted);margin:36px 0 60px}
.list a{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid #eef1f5;text-decoration:none}.list a:first-child{border-top:0}
@media(max-width:640px){.cols{grid-template-columns:1fr}}
</style></head><body><header class="top"><div class="wrap"><a href="${site()}/"><img src="${site()}/logo.svg" alt="BraTipsters"></a><a class="btn" href="${site()}/picks">Today's tips</a></div></header>
<main class="wrap">${input.body}</main>
<footer class="wrap foot">18+ only. Predictions are information, not a guarantee. Past results don't guarantee future ones. Bet responsibly. © ${new Date().getFullYear()} BraTipsters.</footer></body></html>`;
}

async function form(teamId: any, before: Date) {
  const rows: any[] = await Match.find({ status: 'finished', kickoff: { $lt: before }, $or: [{ homeTeamId: teamId }, { awayTeamId: teamId }] }).sort({ kickoff: -1 }).limit(5).select('homeTeamId homeScore awayScore').lean();
  return rows.map((m) => { const home = String(m.homeTeamId) === String(teamId); const gf = home ? m.homeScore : m.awayScore, ga = home ? m.awayScore : m.homeScore; return gf > ga ? 'W' : gf < ga ? 'L' : 'D'; }).reverse();
}

seoRouter.get('/seo/preview/:slug', async (req, res, next) => {
  try {
    const id = idFromSlug(req.params.slug);
    const m: any = id ? await Match.findById(id).populate('homeTeamId', 'name').populate('awayTeamId', 'name').populate('leagueId', 'name country').lean() : null;
    if (!m) return res.status(404).type('html').send(page({ title: 'Match preview not found | BraTipsters', description: 'This match preview is not available.', canonical: `${site()}/preview`, body: `<div class="panel" style="margin-top:24px"><h1>Preview not found</h1><p class="muted">This fixture may have been removed. <a href="${site()}/preview">See all match previews</a>.</p></div>` }));
    const canonicalSlug = previewSlug(m);
    if (req.params.slug !== canonicalSlug) return res.redirect(301, `${site()}/preview/${canonicalSlug}`);
    const preds: any[] = await Prediction.find({ matchId: m._id, systemGenerated: true, status: { $in: ['published', 'won', 'lost', 'void'] } }).sort({ isPremium: 1, modelScore: -1 }).lean();
    const seen = new Set<string>();
    const free = preds.filter((p) => !p.isPremium && !seen.has(p.prediction) && seen.add(p.prediction));
    const premiumCount = new Set(preds.filter((p) => p.isPremium).map((p) => p.prediction)).size;
    const [homeForm, awayForm] = await Promise.all([form(m.homeTeamId?._id, new Date(m.kickoff)), form(m.awayTeamId?._id, new Date(m.kickoff))]);
    const home = m.homeTeamId?.name || 'Home', away = m.awayTeamId?.name || 'Away', league = m.leagueId?.name || 'Football';
    const ko = new Date(m.kickoff);
    const dateText = ko.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const lead = free[0];
    const title = `${home} vs ${away} prediction, ${ko.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })} | BraTipsters`;
    const description = lead ? `${home} vs ${away} (${league}) prediction: ${lead.prediction} at ${Number(lead.odds).toFixed(2)}. ${String(lead.analysis || '').slice(0, 110)}` : `${home} vs ${away} preview for ${dateText}: form, odds and our model's picks.`;
    const finished = m.status === 'finished';
    const pickRows = free.map((p) => `<div class="pick"><div><span class="chip ${p.aiControlled ? 'ai' : ''}">${p.aiControlled ? 'AI pick' : 'Model pick'}</span>${p.status !== 'published' ? ` <span class="chip">${esc(p.status)}</span>` : ''}<br><b>${esc(p.prediction)}</b>${p.confidence ? `<div class="muted" style="font-size:13px">${Math.round(p.confidence)}% confidence</div>` : ''}</div><div class="odds">${Number(p.odds).toFixed(2)}</div></div>`).join('');
    const analysis = lead?.analysis ? `<p>${esc(lead.analysis)}</p>` : '';
    const factors = (lead?.keyFactors || []).length ? `<ul>${lead.keyFactors.map((f: string) => `<li>${esc(f)}</li>`).join('')}</ul>` : '';
    const formBlock = (team: string, f: string[]) => `<div class="panel"><b>${esc(team)}</b><div class="muted" style="font-size:13px;margin:4px 0 8px">Last ${f.length} results, oldest first</div><div class="form">${f.map((r) => `<span class="${r}">${r}</span>`).join('') || '<span>–</span>'}</div></div>`;
    const body = `<section class="hero"><small>${esc(league)} · ${esc(dateText)}, ${ko.toISOString().slice(11, 16)} UTC</small><h1>${esc(home)} vs ${esc(away)} prediction</h1>${finished ? `<p>Final score: <b>${m.homeScore}–${m.awayScore}</b></p>` : `<p style="color:#c3cddd;margin:0">Our model's read of the match, with the reasoning behind it.</p>`}</section>
<h2>Our picks</h2><div class="panel">${pickRows || '<p class="muted">Picks for this match are published closer to kickoff.</p>'}${premiumCount ? `<div class="pick"><div><span class="chip prem">Premium</span><br><b>${premiumCount} more pick${premiumCount === 1 ? '' : 's'} with full reasoning</b></div><a class="btn" href="${site()}/subscription">Unlock</a></div>` : ''}</div>
${analysis || factors ? `<h2>Why</h2><div class="panel">${analysis}${factors}</div>` : ''}
<h2>Recent form</h2><div class="cols">${formBlock(home, homeForm)}${formBlock(away, awayForm)}</div>
<p style="margin-top:26px"><a class="btn" href="${site()}/matches/${m._id}">Open the full match centre</a></p>`;
    const jsonLd = { '@context': 'https://schema.org', '@type': 'SportsEvent', name: `${home} vs ${away}`, startDate: ko.toISOString(), sport: 'Soccer', eventStatus: finished ? 'https://schema.org/EventCompleted' : 'https://schema.org/EventScheduled', homeTeam: { '@type': 'SportsTeam', name: home }, awayTeam: { '@type': 'SportsTeam', name: away }, location: { '@type': 'Place', name: m.venue?.name || league }, url: `${site()}/preview/${canonicalSlug}` };
    res.set('Cache-Control', 'public, max-age=600, s-maxage=600').type('html').send(page({ title, description, canonical: `${site()}/preview/${canonicalSlug}`, body, jsonLd }));
  } catch (e) { next(e); }
});

/** Index of upcoming previews (next 3 days), paginated. */
seoRouter.get('/seo/previews', async (req, res, next) => {
  try {
    const pageNo = Math.max(1, Number(req.query.page) || 1), per = 40;
    const now = new Date(); now.setUTCHours(0, 0, 0, 0);
    const end = new Date(now.getTime() + 3 * 86400000);
    const ids = await Prediction.distinct('matchId', { systemGenerated: true, status: 'published' });
    const filter = { _id: { $in: ids }, kickoff: { $gte: now, $lt: end } };
    const [rows, total]: [any[], number] = await Promise.all([Match.find(filter).sort({ kickoff: 1 }).skip((pageNo - 1) * per).limit(per).populate('homeTeamId', 'name').populate('awayTeamId', 'name').populate('leagueId', 'name').lean(), Match.countDocuments(filter)]);
    const pages = Math.max(1, Math.ceil(total / per));
    const list = rows.map((m) => `<a href="${site()}/preview/${previewSlug(m)}"><span><b>${esc(m.homeTeamId?.name)} vs ${esc(m.awayTeamId?.name)}</b><br><span class="muted" style="font-size:13px">${esc(m.leagueId?.name || '')}</span></span><span class="muted">${new Date(m.kickoff).toUTCString().slice(0, 22)}</span></a>`).join('');
    const nav = pages > 1 ? `<p>${pageNo > 1 ? `<a href="${site()}/preview?page=${pageNo - 1}">Previous</a> ` : ''}Page ${pageNo} of ${pages}${pageNo < pages ? ` <a href="${site()}/preview?page=${pageNo + 1}">Next</a>` : ''}</p>` : '';
    res.set('Cache-Control', 'public, max-age=600, s-maxage=600').type('html').send(page({ title: 'Football match previews and predictions | BraTipsters', description: 'Previews and model predictions for upcoming football matches, with form and reasoning for every pick.', canonical: `${site()}/preview${pageNo > 1 ? `?page=${pageNo}` : ''}`, body: `<section class="hero"><h1>Match previews</h1><p style="color:#c3cddd;margin:0">Upcoming fixtures with our model's picks and reasoning.</p></section><div class="panel list">${list || '<p class="muted">No previews yet. Check back soon.</p>'}</div>${nav}` }));
  } catch (e) { next(e); }
});

seoRouter.get('/seo/sitemap.xml', async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 14 * 86400000), until = new Date(Date.now() + 7 * 86400000);
    const ids = await Prediction.distinct('matchId', { systemGenerated: true });
    const matches: any[] = await Match.find({ _id: { $in: ids }, kickoff: { $gte: since, $lte: until } }).sort({ kickoff: -1 }).limit(5000).populate('homeTeamId', 'name').populate('awayTeamId', 'name').select('kickoff updatedAt homeTeamId awayTeamId').lean();
    const statics = ['/', '/picks', '/preview', '/matches', '/tipsters', '/tipster-rankings', '/history', '/bet-of-the-day', '/sports/nba', '/sports/nfl', '/sports/mlb', '/sports/nhl', '/sports/tennis', '/sports/mma', '/premium-features', '/faq', '/how-to-use', '/about'];
    const urls = [
      ...statics.map((p) => `<url><loc>${site()}${p}</loc><changefreq>daily</changefreq></url>`),
      ...matches.map((m) => `<url><loc>${site()}/preview/${previewSlug(m)}</loc><lastmod>${new Date(m.updatedAt || m.kickoff).toISOString()}</lastmod><changefreq>hourly</changefreq></url>`)
    ];
    res.set('Cache-Control', 'public, max-age=1800, s-maxage=1800').type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`);
  } catch (e) { next(e); }
});
