import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMorningPost, buildResultsPost, buildStreakPost, toWhatsApp, unsubscribeToken, verifyUnsubscribe, buildDigestEmail } from '../src/services/marketingService';
import { newCode } from '../src/services/referralService';
import { previewSlug, idFromSlug } from '../src/routes/seo';

const pick = (h: string, a: string, p: string, o: number, t = '2026-12-06T15:00:00Z') => ({ kickoff: new Date(t), home: h, away: a, prediction: p, odds: o });

test('morning post lists picks, premium teaser, honest record and responsible footer', () => {
  const text = buildMorningPost({ date: new Date('2026-12-06T08:00:00Z'), picks: [pick('Arsenal', 'Chelsea', 'Over 2.5 Goals', 1.85), pick('Celtics <script>', 'Pistons', 'Celtics -5.5', 1.91)], premiumCount: 3, record: { wins: 40, losses: 20 }, url: 'https://x/picks' });
  assert.match(text, /<b>Today's board: Sunday 6 December<\/b>/);
  assert.match(text, /15:00  Arsenal v Chelsea\n➤ <b>Over 2\.5 Goals<\/b> @ 1\.85/);
  assert.match(text, /Celtics &lt;script&gt;/, 'team names are escaped for Telegram HTML');
  assert.match(text, /🔒 3 more Premium picks/);
  assert.match(text, /40 won, 20 lost, 67% win rate/);
  assert.match(text, /18\+ only\. No pick is guaranteed/);
});

test('results post shows losses as plainly as wins and computes unit profit', () => {
  const text = buildResultsPost({ date: new Date(), url: 'u', settled: [
    { home: 'A', away: 'B', prediction: 'Home Win', odds: 2.0, status: 'won' },
    { home: 'C', away: 'D', prediction: 'BTTS - Yes', odds: 1.8, status: 'lost' },
    { home: 'E', away: 'F', prediction: 'Draw No Bet - Home', odds: 1.5, status: 'void' }] });
  assert.match(text, /1 won, 1 lost/);
  assert.match(text, /✅ A v B/); assert.match(text, /❌ C v D/); assert.match(text, /➖ E v F/);
  assert.match(text, /Day profit: \+0\.00 units/);
});

test('streak post and WhatsApp conversion', () => {
  const t = buildStreakPost({ username: 'BraAI_Banker', streak: 7, isAi: true, url: 'https://x/t' });
  assert.match(t, /won 7 in a row/); assert.match(t, /AI tipsters/);
  assert.equal(toWhatsApp('<b>Hi &amp; bye</b> <i>x</i> &lt;y&gt;'), '*Hi & bye* _x_ <y>');
});

test('unsubscribe tokens verify only for the right user', () => {
  const u = 'aaaaaaaaaaaaaaaaaaaaaaaa', v = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const tok = unsubscribeToken(u);
  assert.equal(verifyUnsubscribe(u, tok), true);
  assert.equal(verifyUnsubscribe(v, tok), false);
  assert.equal(verifyUnsubscribe(u, 'short'), false);
  const html = buildDigestEmail({ name: 'Ama', picks: [pick('A', 'B', 'Home Win', 1.7)], premiumCount: 1, record: { wins: 3, losses: 1 }, unsubscribe: 'https://x/unsubscribe?u=1&t=2' });
  assert.match(html, /Unsubscribe/); assert.match(html, /opted in/);
});

test('referral codes use an unambiguous alphabet', () => {
  for (let i = 0; i < 200; i++) { const c = newCode(); assert.match(c, /^[A-HJ-NP-Z2-9]{7}$/); }
});

test('preview slugs are readable and round-trip to the match id', () => {
  const m = { _id: '6650aaaaaaaaaaaaaaaaaaaa', kickoff: '2026-12-06T15:00:00Z', homeTeamId: { name: 'Atlético Madrid' }, awayTeamId: { name: 'Hearts of Oak' } };
  const slug = previewSlug(m);
  assert.equal(slug, 'atletico-madrid-vs-hearts-of-oak-2026-12-06-6650aaaaaaaaaaaaaaaaaaaa');
  assert.equal(idFromSlug(slug), m._id);
  assert.equal(idFromSlug('nonsense'), null);
});

test('public responses hide the AI model and engine notes', async () => {
  const { scrubPublic, cleanPublicText } = await import('../src/middleware/publicScrub');
  const out = scrubPublic({ data: [{ prediction: 'Home Win', model: 'gpt-5.6-luna', aiModel: 'gpt-5.6-luna', analysis: 'Strong home form. Market context: Bookmaker price from DraftKings (Fulltime Result).', aiReview: { aiModel: 'x', note: 'ok' } }] });
  assert.equal(out.data[0].model, undefined); assert.equal(out.data[0].aiModel, undefined); assert.equal(out.data[0].aiReview.aiModel, undefined);
  assert.equal(out.data[0].analysis, 'Strong home form.');
  assert.equal(cleanPublicText('Picked by ChatGPT using gpt-5.6.'), 'Picked by our AI using our AI.');
});
