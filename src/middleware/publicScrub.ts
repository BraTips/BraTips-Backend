import type { NextFunction, Request, Response } from 'express';

/**
 * Public responses never reveal which AI vendor or model wrote a pick, or the engine's internal notes.
 * Admin routes are left untouched so the control panel still shows the model in use.
 */
const HIDDEN_KEYS = new Set(['aiModel', 'model', 'aiRaw', 'prompt', 'usage']);
const TEXT_KEYS = new Set(['analysis', 'aiAnalysis', 'reasoning', 'summary', 'rationale']);

/** Drops the engine's "Market context: …" appendix and any model or vendor names from published text. */
export function cleanPublicText(s: string) {
  return s
    .replace(/\s*Market context:[\s\S]*$/i, '')
    .replace(/\b(chat ?gpt|gpt-[\w.-]+|openai|o[1-9](-mini)?)\b/gi, 'our AI')
    .trim();
}

export function scrubPublic(value: any): any {
  if (Array.isArray(value)) return value.map(scrubPublic);
  if (!value || typeof value !== 'object') return value;
  const out: any = {};
  for (const [k, v] of Object.entries(value)) {
    if (HIDDEN_KEYS.has(k) && (typeof v !== 'object' || v === null)) continue;
    out[k] = typeof v === 'string' && TEXT_KEYS.has(k) ? cleanPublicText(v) : scrubPublic(v);
  }
  return out;
}

export function publicScrub(req: Request, res: Response, next: NextFunction) {
  if (req.originalUrl.startsWith('/api/v1/admin')) return next();
  const json = res.json.bind(res);
  res.json = ((body: any) => json(scrubPublic(JSON.parse(JSON.stringify(body ?? null))))) as any;
  next();
}
