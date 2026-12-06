# BraTips sports engine (NBA / NFL / MLB)

Python service that turns free sports data into priced prediction candidates. The Node backend calls it,
lets the AI make the final pick, stores it and settles it.

| Sport | History for ratings | Upcoming games, results and odds |
|---|---|---|
| NBA | `nba_api` (stats.nba.com LeagueGameFinder) | ESPN public scoreboard |
| NFL | `nfl_data_py.import_schedules` (nflverse), or the same nflverse CSV directly | ESPN public scoreboard |
| MLB | MLB StatsAPI schedule, with `pybaseball.schedule_and_record` as a fallback | ESPN public scoreboard |

If a sport's library is unavailable or blocked (stats.nba.com often blocks cloud servers), history falls back to ESPN.

**Model**
- Elo with a margin-of-victory multiplier and season regression, following FiveThirtyEight's method (fivethirtyeight/data).
- A scoring model built from weighted offence and defence averages, which gives projected scores.
- Logistic-regression calibration fitted walk-forward on past games, the ML step used by kyleskom/NBA-Machine-Learning-Sports-Betting and georgedouzas/sports-betting.

Candidates cover moneyline, spread/run line and totals. Each has a model probability, the market price and the expected value.

```bash
pip install -r requirements.txt
uvicorn app.main:app --port 8000     # or: docker compose up sports-engine
pytest -q
```

Endpoints: `GET /health`, `GET /v1/{nba|nfl|mlb}/slate?start=YYYY-MM-DD&days=N`, `GET /v1/{sport}/ratings`.
Set `SPORTS_ENGINE_TOKEN` here and in the backend to require the `x-engine-token` header.
