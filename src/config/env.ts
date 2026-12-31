import 'dotenv/config';
import { z } from 'zod';
const schema = z.object({
  NODE_ENV: z.enum(['development','test','production']).default('development'), PORT: z.coerce.number().default(5000),
  MONGODB_URI: z.string().min(1), JWT_ACCESS_SECRET: z.string().min(32), JWT_REFRESH_SECRET: z.string().min(32),
  ACCESS_TOKEN_EXPIRES_IN: z.string().default('15m'), REFRESH_TOKEN_EXPIRES_IN: z.string().default('7d'),
  WEB_URL: z.string().url(), ADMIN_URL: z.string().url(), REDIS_URL: z.string().optional(),
  ADMIN_BOOTSTRAP_EMAIL: z.string().email(), ADMIN_BOOTSTRAP_PASSWORD: z.string().min(12), ADMIN_BOOTSTRAP_NAME: z.string().min(2).max(100),
  STRIPE_SECRET_KEY: z.string().optional(), STRIPE_WEBHOOK_SECRET: z.string().optional(), STRIPE_CURRENCY: z.string().default('usd'), TIPSTER_REWARD_CURRENCY: z.string().default('usd'), STRIPE_PRICE_LITE_MONTHLY: z.string().optional(), STRIPE_PRICE_PREMIUM_MONTHLY: z.string().optional(), STRIPE_PRICE_LITE_YEARLY: z.string().optional(), STRIPE_PRICE_PREMIUM_YEARLY: z.string().optional(),
  FOOTBALL_LEAGUES: z.string().optional(),
  CORS_ORIGINS: z.string().optional(),
  EMAIL_CONFIG_ENCRYPTION_KEY: z.string().min(32).optional(), CLOUDFLARE_ACCOUNT_ID: z.string().optional(), OPENAI_API_KEY: z.string().optional(), OPENAI_MODEL: z.string().default('gpt-5.6-luna'),
  SPORTS_ENGINE_URL: z.string().min(1).default('http://localhost:8000'), SPORTS_ENGINE_TOKEN: z.string().optional(), SPORTS_ENABLED: z.string().default('nba,nfl,mlb,nhl,tennis,mma'), AI_TIPSTERS_ENABLED: z.string().default('true'),
  // Football match simulator (sports-engine /v1/football/*). off = not called, shadow = computed and logged only, blend = mixed into the score grid.
  FOOTBALL_SIM_MODE: z.enum(['off','shadow','blend']).default('off'), FOOTBALL_SIM_WEIGHT: z.coerce.number().min(0).max(1).default(0.35), FOOTBALL_SIM_RUNS: z.coerce.number().int().min(200).max(10000).default(1500),
  // Hidden learning trial: learns from settled picks weekly and records what it would have said. Never changes published picks.
  LEARNING_TRIAL: z.enum(['on','off']).default('on'),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  // Pinnacle API login for live betting. Only set these after Pinnacle approves API access.
  PINNACLE_USERNAME: z.string().optional(), PINNACLE_PASSWORD: z.string().optional(),
  // Web push (generate once with `npx web-push generate-vapid-keys`).
  VAPID_PUBLIC_KEY: z.string().optional(), VAPID_PRIVATE_KEY: z.string().optional(), VAPID_SUBJECT: z.string().default('mailto:support@bratipsters.com'),
  // Match highlights: official YouTube channels (comma separated channel ids) and an optional Scorebat token.
  YOUTUBE_API_KEY: z.string().optional(), HIGHLIGHT_CHANNEL_IDS: z.string().optional(), SCOREBAT_TOKEN: z.string().optional(),
  BILLING_PROVIDER: z.enum(['paystack','stripe']).optional(),
  PAYSTACK_SECRET_KEY: z.string().optional(), PAYSTACK_CURRENCY: z.string().default('GHS'),
  PAYSTACK_PLAN_LITE_MONTHLY: z.string().optional(), PAYSTACK_PLAN_PREMIUM_MONTHLY: z.string().optional(), PAYSTACK_PLAN_LITE_YEARLY: z.string().optional(), PAYSTACK_PLAN_PREMIUM_YEARLY: z.string().optional()
}).superRefine((v,ctx)=>{
  if(v.STRIPE_SECRET_KEY && v.STRIPE_CURRENCY.toUpperCase()!==v.TIPSTER_REWARD_CURRENCY.toUpperCase()){
    ctx.addIssue({code:'custom',path:['TIPSTER_REWARD_CURRENCY'],message:'TIPSTER_REWARD_CURRENCY must match STRIPE_CURRENCY when Stripe is enabled. Tipster rewards do not perform FX conversion.'});
  }
  if(v.PAYSTACK_SECRET_KEY && v.BILLING_PROVIDER!=='stripe' && v.PAYSTACK_CURRENCY.toUpperCase()!==v.TIPSTER_REWARD_CURRENCY.toUpperCase()){
    ctx.addIssue({code:'custom',path:['TIPSTER_REWARD_CURRENCY'],message:'TIPSTER_REWARD_CURRENCY must match PAYSTACK_CURRENCY (e.g. both GHS) when Paystack is the billing provider. Tipster rewards do not perform FX conversion.'});
  }
});
export const env = schema.parse(process.env);
