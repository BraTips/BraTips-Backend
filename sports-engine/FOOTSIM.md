# FootSim — agent-based football match simulator

Plays a full 90-minute match with 22 player agents, a moving ball and real geometry, thousands of times.
The share of runs a team wins / draws / scores in is the prediction.

## How a match runs
- 22 agents move each tick toward role/formation anchors, shifted by ball position, team tactics, pressing, offside line, fatigue.
- The player on the ball chooses pass / cross / long ball / shot / dribble. Each option is valued with an xT-style threat surface; choice is a softmax whose temperature depends on the player's vision.
- Passes are won or lost by lane geometry: can a defender reach the lane before the ball? Receiver control is a separate roll. Pressure saturates.
- Shots use a geometric xG (fitted on 1,929 StatsBomb shots), then block / on-target / keeper-save steps.
- Tackles, fouls, cards, offsides, corners, free kicks, penalties, throw-ins, goal kicks, substitutions, fatigue, game-state tactics (trailing teams push).
- 13 attributes per player. Named players (641 built from StatsBomb open data) override role-typical slots.
- Core is a numba kernel: ~11–16 ms per match, so 5,000 runs take roughly a minute.

## API (sports-engine)
- `POST /v1/football/simulate` — body: `home`, `away` (name, formation, attack, defence, style, players[]), `runs`, `seed`, `leagueGoals`, `homeShare`, `hfa`. Returns 1X2, 9x9 score grid, over/under, BTTS, handicaps, per-player anytime scorer and take-ons, team stats.
- `POST /v1/football/replay` — one match as an event stream; `app/footsim/viewer.py` renders it as an HTML pitch replay.
- `GET /v1/football/players | formations | calibration | status`

## BraTips integration (Backend)
Env: `FOOTBALL_SIM_MODE=off|shadow|blend` (default `off`), `FOOTBALL_SIM_WEIGHT=0.35`, `FOOTBALL_SIM_RUNS=1500`.
- `shadow`: simulator runs next to the normal Poisson model and is logged in `SimShadow`, but never changes a published prediction.
- `blend`: simulated score grid is mixed into the Poisson grid with `FOOTBALL_SIM_WEIGHT`.
- Admin: `/api/v1/admin/football-sim/{status,preview,replay,players,preview-match/:matchId,shadow-report}`.

**Rollout advice:** run `shadow` for several weeks, read `shadow-report`, and only then try `blend`.

## Calibration (StatsBomb Premier League 2015/16, per team per match)
| Stat | Sim | Real |
|---|---|---|
| Goals (before league scaling) | 1.64 | 1.35 |
| Shots | 15.3 | 12.8 |
| Offsides | 1.85 | 1.69 |
| Corners | 5.5 | 5.3 |
| Pass completion | 67% | 78% |
| Take-ons | 14.5 | 17.8 |
| Take-on success | 48% | 60% |
| Blocked shots | 8.3 | 4.2 |
| Fouls | 15.5 | 12.2 |
| Crosses | 9.0 | 11.6 |
| xG per shot | 0.13 | 0.09 |

Absolute goal level is rescaled to the league average (`leagueGoals`) so totals are right; the gaps above are known weaknesses. Goalkeeper and stamina attributes have no open data and sit at role priors.

## Backtest (England, 2019-20, 330 matches, chronological, 300 sims/match)
| Model | Log loss | RPS | Brier O2.5 |
|---|---|---|---|
| Uniform | 1.0598 | 0.2305 | 0.2500 |
| Dixon-Coles Poisson | 0.9734 | 0.2013 | 0.2449 |
| FootSim alone | 0.9811 | 0.2009 | 0.2594 |
| 50/50 blend | 0.9709 | 0.1994 | 0.2500 |

Reading it honestly: team-only, the simulator is statistically level with Poisson (differences are within noise on 330 matches). Mean probabilities match actual outcome frequencies; the draw rate matches (0.24 vs 0.23). The blend is marginally best but not significantly. **The simulator's real promise is things Poisson cannot do — lineups, a missing star, formation and tactic changes, player props — and the team-level backtest cannot test that.** Forward testing in `shadow` mode with real lineups is how to prove it.

## Reproduce
```
python -m app.footsim.fetch_statsbomb   # data -> targets / profiles
python -m app.footsim.calibrate --iters 40 --sims 300
python -m app.footsim.fit_quality
python -m app.footsim.backtest --csv eng_2018-19.csv eng_2019-20.csv --test-seasons 1 --sims 300
python -m pytest sports-engine/tests
```
Data: StatsBomb open data (check their licence/attribution terms before commercial use) and footballcsv.

## Turning it on
1. Engine build command: `pip install -r requirements.txt && python -m app.build_sim`. This compiles the simulator during the build, so the running engine fits 512 MB. It then switches on by itself.
2. Backend: set `FOOTBALL_SIM_MODE` to `shadow` (recorded only) or `blend` (mixed into the predictions with weight `FOOTBALL_SIM_WEIGHT`).

One match with 1,500 runs takes about 15 seconds on one full processor core, and longer on small plans. Lower `FOOTBALL_SIM_RUNS` (for example 600) if it is too slow. `FOOTBALL_SIM_ENABLED=off` on the engine turns it off.
