/** Groups a pick's market label into a family used for results and for pausing weak markets. */
export function marketCategory(label = '') {
  const s = label.toLowerCase();
  if (/both teams|btts/.test(s)) return 'Both teams to score';
  if (/double chance|\b1x\b|\bx2\b|\b12\b/.test(s)) return 'Double chance';
  if (/draw no bet|\bdnb\b/.test(s)) return 'Draw no bet';
  if (/over|under/.test(s)) return 'Goals and totals';
  if (/handicap|spread|[+-]\d/.test(s)) return 'Handicap and spread';
  if (/win|draw|moneyline|\bml\b/.test(s)) return 'Match result';
  return 'Other';
}
export const MARKET_CATEGORIES = ['Match result', 'Double chance', 'Draw no bet', 'Goals and totals', 'Both teams to score', 'Handicap and spread', 'Other'];

export type Pause = { category: string; league?: string };
/** A pause with no league applies everywhere; with a league, only to that competition. */
export function isPaused(pauses: Pause[] | undefined, market: string, league?: string) {
  if (!pauses?.length) return false;
  const cat = marketCategory(market);
  return pauses.some((p) => p.category === cat && (!p.league || (league && p.league.toLowerCase() === league.toLowerCase())));
}
