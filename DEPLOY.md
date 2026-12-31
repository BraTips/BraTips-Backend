# Deploying BraTips: Render (backend + sports engine) and Vercel (public + admin)

## 1. Render: sports engine (new service)

The fastest way is **New → Blueprint** with this repo (`render.yaml` defines both services). If you would rather keep your existing backend service, create only the engine by hand:

- **New → Web Service** → this repo
- Root Directory: `sports-engine` · Runtime: Python 3
- Build: `pip install -r requirements.txt && python -m app.build_sim` (the second step prepares the football simulator)
- Start: `uvicorn app.main:app --host 0.0.0.0 --port $PORT`
- Health check path: `/health`
- Region: **the same as the backend**
- Env: `PYTHON_VERSION=3.12.8`, `SPORTS_ENGINE_TOKEN=<any long random string>`
- Plan: Starter recommended. On Free it sleeps and rebuilds its ratings (1–2 min) whenever it wakes; that still works, just slower.

## 2. Render: backend environment

Add or update these variables on the backend service. It redeploys on save. Delete any old `FOOTBALL_PROVIDER`, `FOOTBALL_API_*`, `ODDS_*` and `XGOALS_*` variables; they are no longer used.

| Key | Value |
|---|---|
| `OPENAI_API_KEY` | your OpenAI key |
| `OPENAI_MODEL` | optional; check it with AI Control → Test connection |
| `CORS_ORIGINS` | optional, extra site addresses allowed to call the API, comma-separated (for example a Vercel preview URL). The www and non-www forms of WEB_URL and ADMIN_URL are allowed automatically. |
| `FOOTBALL_LEAGUES` | optional, comma-separated ESPN league codes. The default list includes the Ghana Premier League (`gha.1`); if you set this yourself, include `gha.1`. |
| `SPORTS_ENGINE_URL` | the engine's URL, e.g. `https://bratips-sports-engine.onrender.com`, or its internal `host:port` |
| `SPORTS_ENGINE_TOKEN` | the same value as on the engine |
| `PAYSTACK_SECRET_KEY` | `sk_live_...` |
| `PAYSTACK_PLAN_LITE_MONTHLY` … `PAYSTACK_PLAN_PREMIUM_YEARLY` | `PLN_...` codes |
| `PAYSTACK_CURRENCY` / `TIPSTER_REWARD_CURRENCY` | both `GHS`. They must match or the server won't start. |
| `TELEGRAM_BOT_TOKEN` | from @BotFather, for automatic Telegram posts |
| `WEB_URL` / `ADMIN_URL` | your exact Vercel URLs (CORS only allows these two) |

**Plan:** the backend runs all scheduled jobs in-process (fixtures, AI picks, lineup checks, settlement, AI tipsters). A **Free** instance sleeps after 15 idle minutes and those jobs stop, so the backend needs at least **Starter**.

## 3. Paystack

Dashboard → Settings → API Keys & Webhooks → Webhook URL:
`https://<your-backend>.onrender.com/api/v1/billing/paystack/webhook`

## 3b. Premium passes (mobile money)

Admin → **Premium & passes** sets the pass prices (defaults: Day GHS 10, Week GHS 35, 30 days GHS 99). They use the same Paystack key and webhook as subscriptions. Nothing else to configure. Paystack offers mobile money and card at checkout; each pass adds days of Premium on top of any time the member already has.

## 3c. Premium Telegram channel

1. Create a private Telegram group or channel for Premium members.
2. Add your bot (same `TELEGRAM_BOT_TOKEN` as the public channel) as an admin with **Invite users** and **Ban users**.
3. Admin → **Premium & passes**: paste the chat id (starts with `-100`), switch the channel on, **Save**, then **Connect bot**.

Members tap **Join Premium Telegram** on the Premium page; the bot approves their join request only while Premium is active and removes lapsed members every hour.

## 3d. Picks lock at kick-off, results and auto-pause

- Once a published pick's match kicks off, its selection, odds and match can't be changed (API returns 409). Settlement still works.
- The public **Results** page (`/results`) shows profit, win rate and return by month, market and competition.
- Admin → **AI performance** shows the same per market and competition. The auto-pause rule (default: return of -15% or worse over 60 days with at least 40 picks) is checked daily at 03:00 GMT; paused markets stop being published until you resume them.

## 4. Vercel (both projects)

No code or config changes are needed; `vercel.json` already routes every path, including `/sports/*`, to the app.
Make sure `VITE_API_URL=https://<your-backend>.onrender.com/api/v1` is set for Production, then **redeploy**. Vite bakes it in at build time.

## 4b. Search previews

The public repo's `vercel.json` sends `/preview/*` and `/sitemap.xml` to `https://backend.bratipsters.com`. If your backend domain is different, change those three lines. Then submit `https://<your-site>/sitemap.xml` in Google Search Console. `public/robots.txt` points to `https://bratipsters.com/sitemap.xml`; change that too if your domain differs.

## 5. After the first deploy

- Admin → **Sports & AI Tipsters**: check the engine shows *online*, then press *Run today* for each sport.
- Football history (a year of ESPN results) loads automatically in the background on first start. Progress shows in Sync history.
- Admin → **AI Control** → *Test connection*.
