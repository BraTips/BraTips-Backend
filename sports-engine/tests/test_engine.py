from datetime import date, timedelta

import numpy as np
import pandas as pd
from fastapi.testclient import TestClient

from app import main, sources
from app.config import SPORTS, team_key
from app.model import build_ratings, candidates, elo_prob


def synthetic_history(sport="nba", n_days=400, strong="BOS", weak="DET"):
    rng = np.random.default_rng(1)
    teams = [strong, weak, "LAL", "MIA", "NY", "GS", "CHI", "DEN"]
    skill = {t: 0.0 for t in teams}
    skill[strong], skill[weak] = 8.0, -8.0
    rows, d = [], date(2024, 10, 22)
    for i in range(n_days):
        h, a = rng.choice(teams, 2, replace=False)
        margin = skill[h] - skill[a] + 2.5 + rng.normal(0, 12)
        base = 112 + rng.normal(0, 8)
        rows.append([d + timedelta(days=i // 4), 2024 if i < n_days * 0.6 else 2025, h, a, round(base + margin / 2), round(base - margin / 2)])
    df = pd.DataFrame(rows, columns=sources.COLUMNS)
    df.loc[df.home_score == df.away_score, "home_score"] += 1
    return df


def test_team_keys_map_library_codes_to_espn():
    assert team_key("nba", "GSW") == "GS" and team_key("nba", "NYK") == "NY"
    assert team_key("nfl", "LA") == "LAR" and team_key("nfl", "WAS") == "WSH"
    assert team_key("mlb", name="Oakland Athletics") == "athletics"


def test_odds_conversion_and_parsing():
    assert sources.american_to_decimal("-200") == 1.5
    assert sources.american_to_decimal("+150") == 2.5
    comp = {"odds": [{"provider": {"name": "DK"}, "spread": -5.5, "overUnder": 224.5,
                      "homeTeamOdds": {"moneyLine": -220, "favorite": True}, "awayTeamOdds": {"moneyLine": 180}}]}
    o = sources.parse_odds(comp)
    assert o["spreadHome"] == -5.5 and o["total"] == 224.5 and abs(o["homeMoneyline"] - 1.4545) < 1e-3


def test_ratings_learn_strong_and_weak_teams_and_calibrate():
    r = build_ratings(SPORTS["nba"], synthetic_history())
    assert r.team_elo("BOS") > 1550 > 1450 > r.team_elo("DET")
    assert r.calibrator is not None and r.trained_on >= 300
    p = r.project("BOS", "DET")["homeWinProb"]
    assert p > 0.75
    assert r.project("DET", "BOS")["homeWinProb"] < 0.5


def test_candidates_are_consistent_probabilities():
    r = build_ratings(SPORTS["nba"], synthetic_history())
    proj = r.project("BOS", "DET")
    prices = {"spreadHomePrice": 1.91, "spreadAwayPrice": 1.91, "overPrice": 1.91, "underPrice": 1.91}
    odds = {"homeMoneyline": 1.3, "awayMoneyline": 3.6, "spreadHome": -9.5, "total": 224.5, **prices}
    cands = candidates(SPORTS["nba"], proj, odds, "Boston Celtics", "Detroit Pistons")
    by = {c["key"]: c for c in cands}
    assert set(by) == {"ml_home", "ml_away", "spread_home", "spread_away", "over", "under"}
    assert abs(by["ml_home"]["modelProbability"] + by["ml_away"]["modelProbability"] - 1) < 1e-6
    assert abs(by["over"]["modelProbability"] + by["under"]["modelProbability"] - 1) < 1e-6
    assert by["spread_home"]["market"] == "Boston Celtics -9.5" and by["spread_away"]["meta"]["line"] == 9.5
    assert all(c["oddsSource"] == "bookmaker" for c in cands)
    # Without a bookmaker price, spread and total picks must be labelled as our own estimate with no value claimed.
    no_price = {k: v for k, v in odds.items() if k not in prices}
    unpriced = {c["key"]: c for c in candidates(SPORTS["nba"], proj, no_price, "Boston Celtics", "Detroit Pistons")}
    for key in ("spread_home", "spread_away", "over", "under"):
        assert unpriced[key]["oddsSource"] == "model-fair" and unpriced[key]["value"] == 0
    assert unpriced["ml_home"]["oddsSource"] == "bookmaker"
    no_odds = candidates(SPORTS["nba"], proj, {}, "A", "B")
    assert [c["oddsSource"] for c in no_odds] == ["model-fair", "model-fair"]


def test_elo_prob_symmetry():
    assert abs(elo_prob(0) - 0.5) < 1e-12 and abs(elo_prob(100) + elo_prob(-100) - 1) < 1e-12


def test_slate_endpoint_with_mocked_sources(monkeypatch):
    monkeypatch.setattr(sources, "load_history", lambda sport, today=None: (synthetic_history(), "test"))
    game = {"id": "espn:nba:1", "sport": "nba", "league": "NBA", "kickoff": "2026-12-06T23:30Z", "status": "scheduled", "season": 2026,
            "home": {"id": "espn:2", "name": "Boston Celtics", "abbr": "BOS", "key": "BOS", "logo": "", "score": None},
            "away": {"id": "espn:8", "name": "Detroit Pistons", "abbr": "DET", "key": "DET", "logo": "", "score": None},
            "odds": {"homeMoneyline": 1.3, "awayMoneyline": 3.6}, "venue": "TD Garden"}
    done = dict(game, id="espn:nba:2", status="finished")
    monkeypatch.setattr(sources, "espn_events", lambda sport, s, e: [game, done])
    main._cache.clear()
    body = TestClient(main.app).get("/v1/nba/slate?days=2").json()
    assert body["ratingsSource"] == "test" and len(body["games"]) == 2
    assert body["games"][0]["model"]["homeWinProb"] > 0.7 and len(body["games"][0]["candidates"]) == 2
    assert "candidates" not in body["games"][1]
    assert TestClient(main.app).get("/v1/cricket/slate").status_code == 404


def test_nba_api_rows_pair_into_games():
    df = pd.DataFrame({"GAME_ID": ["1", "1"], "GAME_DATE": ["2025-01-02", "2025-01-02"], "SEASON_START": [2024, 2024],
                       "MATCHUP": ["GSW vs. NYK", "NYK @ GSW"], "TEAM_ABBREVIATION": ["GSW", "NYK"], "PTS": [120, 110]})
    g = sources.nba_pairs(df).iloc[0]
    assert (g.home, g.away, g.home_score, g.away_score) == ("GS", "NY", 120.0, 110.0)


def test_nflverse_schedule_rows():
    df = pd.DataFrame({"season": [2025, 2025], "gameday": ["2025-09-07", "2025-12-25"], "home_team": ["LA", "KC"], "away_team": ["WAS", "DEN"],
                       "home_score": [24, None], "away_score": [17, None]})
    out = sources.nfl_frame(df)
    assert len(out) == 1 and out.iloc[0].home == "LAR" and out.iloc[0].away == "WSH"


def test_espn_events_requests_single_days_and_skips_failures(monkeypatch):
    from datetime import date
    from app import sources
    calls = []

    def fake_get(url, params=None, timeout=25):
        calls.append(params["dates"])
        if params["dates"] == "20261207":
            raise RuntimeError("400 Bad Request")
        return {"events": []}

    monkeypatch.setattr(sources, "_get", fake_get)
    assert sources.espn_events("nba", date(2026, 12, 6), date(2026, 12, 8)) == []
    assert calls == ["20261206", "20261207", "20261208"]  # never a "start-end" range


def test_nhl_config_and_candidates():
    from app.config import SPORTS, team_key
    from app.model import candidates
    cfg = SPORTS["nhl"]
    assert cfg.espn_path == "hockey/nhl" and cfg.unit == "Goals"
    assert team_key("nhl", abbr="bos") == "BOS"
    proj = {"homeWinProb": 0.58, "pElo": 0.57, "pScoring": 0.59, "projMargin": 0.4, "eloMargin": 0.35, "projTotal": 6.1, "gamesHome": 40, "gamesAway": 40}
    odds = {"homeMoneyline": 1.75, "awayMoneyline": 2.15, "spreadHome": -1.5, "spreadHomePrice": 2.6, "spreadAwayPrice": 1.5, "total": 6.0, "overPrice": 1.9, "underPrice": 1.9}
    keys = {c["key"] for c in candidates(cfg, proj, odds, "Bruins", "Leafs")}
    assert {"ml_home", "ml_away", "spread_home", "spread_away", "over", "under"} <= keys
    over = next(c for c in candidates(cfg, proj, odds, "Bruins", "Leafs") if c["key"] == "over")
    assert "Goals" in over["market"] and 0.4 < over["probability"] < 0.7


def _tennis_event():
    return {"id": "t1", "name": "Roland Garros", "date": "2026-05-30T00:00Z", "groupings": [
        {"grouping": {"slug": "mens-singles"}, "competitions": [{"id": "m1", "date": "2026-05-30T10:00Z", "status": {"type": {"state": "post", "completed": True, "name": "STATUS_FINAL"}},
            "competitors": [{"id": "11", "order": 1, "winner": True, "athlete": {"displayName": "Carlos Alcaraz"}, "linescores": [{"value": 6}, {"value": 4}, {"value": 7}]},
                            {"id": "22", "order": 2, "winner": False, "athlete": {"displayName": "Jannik Sinner"}, "linescores": [{"value": 4}, {"value": 6}, {"value": 5}]}]}]},
        {"grouping": {"slug": "mens-doubles"}, "competitions": [{"id": "d1", "competitors": [{"id": "1", "order": 1}, {"id": "2", "order": 2}]}]}]}


def test_tennis_parser_sets_surface_and_skips_doubles():
    from app.duel import parse_event
    games = parse_event(_tennis_event(), "tennis", "ATP")
    assert len(games) == 1
    g = games[0]
    assert g["status"] == "finished" and g["surface"] == "clay"
    assert (g["home"]["score"], g["away"]["score"]) == (2.0, 1.0)


def test_mma_parser_winner_flag_and_unknown_shapes():
    from app.duel import parse_event
    ev = {"id": "u1", "name": "UFC 999", "competitions": [{"id": "f1", "date": "2026-07-04T02:00Z", "status": {"type": {"state": "post", "completed": True}},
          "competitors": [{"id": "1", "order": 1, "winner": False, "athlete": {"displayName": "A Fighter"}}, {"id": "2", "order": 2, "winner": True, "athlete": {"displayName": "B Fighter"}}]}]}
    g = parse_event(ev, "mma", "UFC")[0]
    assert (g["home"]["score"], g["away"]["score"]) == (0.0, 1.0)
    assert parse_event({"id": "x"}, "mma", "UFC") == []
    assert parse_event({"id": "x", "competitions": [{"competitors": [{"id": "1"}]}]}, "mma", "UFC") == []


def test_duel_elo_and_candidates():
    import pandas as pd
    from datetime import date
    from app.duel import build_ratings, candidates
    rows = [[date(2026, 1, i + 1), "tennis:a", "tennis:b", "hard"] for i in range(12)] + [[date(2026, 2, 1), "tennis:b", "tennis:a", "hard"]]
    r = build_ratings("tennis", pd.DataFrame(rows, columns=["date", "winner", "loser", "surface"]))
    proj = r.project("tennis:a", "tennis:b", "hard")
    assert proj["homeWinProb"] > 0.6 and proj["gamesHome"] == 13
    unknown = r.project("tennis:x", "tennis:y", "hard")
    assert abs(unknown["homeWinProb"] - 0.5) < 0.01
    c = candidates("tennis", proj, {}, "A", "B")
    assert {x["key"] for x in c} == {"ml_home", "ml_away"} and all(x["oddsSource"] == "model-fair" and x["value"] == 0 for x in c)
    priced = candidates("tennis", proj, {"homeMoneyline": 1.5, "awayMoneyline": 2.6}, "A", "B")
    assert priced[0]["oddsSource"] == "bookmaker"
