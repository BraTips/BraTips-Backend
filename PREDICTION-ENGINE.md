# BraTipsters Prediction Engine

The backend now generates automatic daily and 7-day football predictions from the fixtures available in MongoDB/Sportmonks.

## Ensemble

- Poisson/xG-style expected-goals model from historical home/away scoring and conceding rates.
- Elo team-strength model built chronologically from settled matches.
- Sportmonks Prediction API prior when fixture predictions are available.
- Bookmaker implied probability from the latest stored pre-match odds.
- Sportmonks Value Bet API is used when the account has that add-on; its fair-odd/value signal can promote a selection to Premium.

The engine combines these signals, calculates expected value, model agreement and confidence, and publishes one strongest public selection per match plus a second Premium selection when a qualifying value opportunity exists.

## Premium rules

A selection can be Premium when it has odds >= 2.00 and either:

- Sportmonks marks the outcome as a value bet and the ensemble probability is >= 48%, or
- ensemble expected value is >= 10%, probability >= 48%, and Poisson/Elo agreement is >= 72%.

These are screening rules, not guarantees of a winning result.

## Horizons

- `daily`: today's scheduled matches.
- `weekly`: the next seven days.

The scheduler refreshes upcoming fixtures/odds and generates both horizons automatically. Admins can also trigger both with `POST /api/v1/admin/prediction-engine/generate`.

## Premium access

Public users receive the fixture and Premium badge but not the locked selection, odds, confidence or analysis. Active/trialing Premium subscribers receive the complete record. Tipsters always receive all of their own predictions through `/api/v1/me/tipster`.

## AI decision layer (v3)

Every daily and weekly prediction is now decided by the AI (`src/services/aiPredictionService.ts`):

1. The statistical ensemble builds priced candidates for each match. The Poisson model now uses a **Dixon-Coles low-score correction** and **recency weighting** (240-day half-life), and Elo uses a goal-difference multiplier.
2. The AI receives the top 14 candidates plus realtime context: last 6 results per team, head-to-head, significant odds movement, confirmed lineups when published, and Sportmonks predictions.
3. The AI chooses up to 3 picks (one free plus up to two Premium), sets a calibrated probability, and writes the analysis and key factors users see. It can also **skip** a match when the data is too thin.
4. Guardrails: the AI can only pick listed candidates, so it cannot invent markets or odds. Its probability can move at most `maxProbabilityShift` (default 12 points) from the ensemble. Odds below 1.20 are rejected, Premium needs odds of at least 1.45, and every match keeps one free pick.
5. **Fallback:** if the AI is off, has no key, errors, or a match is past the per-run AI budget, the ensemble selection is published and labelled `ensemble-v3-dixon-coles`.
6. **Lineup check:** every 10 minutes, matches kicking off in 10–75 minutes with confirmed lineups get an AI review. It never changes a published pick. It marks the pick `confirmed`, or marks it `caution` and lowers the displayed confidence.
7. Decisions are cached for `cacheHours` (default 6), so daily and weekly runs share one AI call per match. Every decision and every failure is logged in `AiDecision` for the admin audit log.

Admin endpoints (`/api/v1/admin/ai/...`): `GET/PUT settings`, `GET status`, `GET decisions`, `POST test`, `POST redecide/:matchId`, `POST lineup-checks/run`.

## Free football data (no Sportmonks)

`FOOTBALL_PROVIDER=espn` is the default. `src/services/espnFootball.ts` reads ESPN's public site API (no key needed) and returns the same shape Sportmonks did, so the database and the rest of the code are unchanged. It covers fixtures, live scores, results, 1X2 and goals odds, confirmed lineups, match stats and standings. Head-to-head and recent form come from your own database.

On first start, if fewer than 1,500 ESPN results are stored, the server backfills 365 days of history in the background. You can also run it manually: `POST /api/v1/admin/sync/backfill-history {days}`. Choose leagues with `FOOTBALL_LEAGUES` (ESPN codes such as `eng.1,esp.1,uefa.champions`). The free source has no Sportmonks predictions or value bets; the Dixon-Coles/Elo model and the AI do not depend on them.

## NBA / NFL / MLB

See `sports-engine/README.md`. Every 3 hours the backend pulls each sport's slate from the engine and sends the candidates to the AI using the same guardrails as football. Results are settled every 20 minutes (moneyline, spread and total, with pushes voided). Picks are stored as `Prediction` documents with `sport`, `gameId` and `selectionMeta`.

## AI tipsters

Six AI tipster accounts (`src/services/aiTipsterService.ts`): BraAI Value Hunter, Banker and Goals Lab (football), BraAI Hoops (NBA), Gridiron (NFL) and Diamond (MLB). Each day, each one picks from the AI-reviewed selections in its own style and writes its own analysis. Its record is settled and ranked exactly like a human tipster's, and its profile is flagged `isAi` so the site labels it as AI. AI tipsters are excluded from the monthly cash reward pool. Admin: `GET /api/v1/admin/sports/ai-tipsters`, `POST .../ai-tipsters/run`, `PATCH .../ai-tipsters/:persona {active}`.
