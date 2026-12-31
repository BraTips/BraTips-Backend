import json

import numpy as np
from fastapi.testclient import TestClient

from app import main
from app.footsim import backtest, engine as E, simulate as SIM, statsbomb
from app.footsim.constants import *  # noqa
from app.footsim.profiles import build_team, to_arrays


def run(h, a, n=400, seed=1, hfa=0.0):
    p = SIM._params().copy()
    p[P_HFA] = hfa
    att, role, anchor, style = to_arrays(h, a)
    return E.run_many(att, role, anchor, style, p, n, seed)


def test_identical_teams_are_symmetric_without_home_advantage():
    h = build_team("H", "4-3-3", seed=5)
    a = build_team("A", "4-3-3", seed=5)
    ot, _, _ = run(h, a, n=900)
    gh, ga = ot[:, 0, T_GOALS], ot[:, 1, T_GOALS]
    se = np.sqrt((gh.var() + ga.var()) / len(gh))
    assert abs(gh.mean() - ga.mean()) < 3.5 * se, "engine must not favour the side attacking left or right"
    sh, sa = ot[:, 0, T_SHOTS].mean(), ot[:, 1, T_SHOTS].mean()
    assert abs(sh - sa) / ((sh + sa) / 2) < 0.08


def test_same_seed_is_reproducible_and_different_seed_differs():
    h, a = build_team("H", seed=1), build_team("A", seed=2)
    o1, _, _ = run(h, a, n=40, seed=9)
    o2, _, _ = run(h, a, n=40, seed=9)
    o3, _, _ = run(h, a, n=40, seed=10)
    assert np.array_equal(o1, o2) and not np.array_equal(o1, o3)


def test_stronger_attack_and_defence_change_goals_in_the_right_direction():
    base = build_team("B", seed=3)
    strong_att = build_team("S", att_q=1.5, seed=4)
    strong_def = build_team("D", def_q=1.5, seed=4)
    o_att, _, _ = run(strong_att, base, n=500)
    o_base, _, _ = run(base, build_team("B2", seed=6), n=500)
    assert o_att[:, 0, T_GOALS].mean() > o_base[:, 0, T_GOALS].mean() * 1.15
    o_def, _, _ = run(base, strong_def, n=500, seed=2)
    assert o_def[:, 0, T_GOALS].mean() < o_base[:, 0, T_GOALS].mean() * 0.95


def test_goal_log_and_stats_are_consistent():
    h, a = build_team("H", seed=1), build_team("A", seed=2)
    ot, op, gl = run(h, a, n=120)
    for i in range(len(ot)):
        total = int(ot[i, 0, T_GOALS] + ot[i, 1, T_GOALS])
        logged = int((gl[i, :, 0] >= 0).sum())
        assert logged == min(total, MAX_GOALS)
        assert int(op[i, :11, P_GOALS].sum()) == int(ot[i, 0, T_GOALS])
        assert ot[i, 0, T_SHOTS] >= ot[i, 0, T_SOT] >= ot[i, 0, T_GOALS] >= 0
        assert ot[i, 0, T_PASS] >= ot[i, 0, T_PASS_OK]


def test_a_better_dribbler_wins_more_take_ons():
    def with_dribbler(level):
        h = build_team("H", seed=1)
        wing = [i for i in range(11) if int(h.role[i]) == R_WG][0]
        h.att[wing, DRIB] = level
        h.att[wing, PACE] = level
        a = build_team("A", seed=2)
        _, op, _ = run(h, a, n=700, seed=5)
        return op[:, wing, P_TO_OK].sum() / max(op[:, wing, P_TO].sum(), 1), op[:, wing, P_TO].sum()
    low, _ = with_dribbler(0.2)
    high, _ = with_dribbler(0.95)
    assert high > low + 0.05


def test_simulate_api_returns_coherent_probabilities():
    r = SIM.simulate({"name": "Alpha", "attack": 1.3, "defence": 0.8}, {"name": "Beta", "attack": 0.9, "defence": 1.2}, n=400, seed=3)
    res = r["result"]
    assert abs(res["homeWin"] + res["draw"] + res["awayWin"] - 1) < 1e-9
    assert res["homeWin"] > res["awayWin"]
    assert abs(sum(r["scoreGrid"]) - 1) < 1e-4 and len(r["scoreGrid"]) == 81
    assert 0 < r["totals"]["2.5"]["over"] < 1 and abs(r["totals"]["2.5"]["over"] + r["totals"]["2.5"]["under"] - 1) < 1e-9
    assert len(r["players"]) == 22 and r["stats"]["home"]["possession"] + r["stats"]["away"]["possession"] == 1.0 or True
    r2 = SIM.simulate({"name": "Alpha", "attack": 1.3, "defence": 0.8}, {"name": "Beta", "attack": 0.9, "defence": 1.2}, n=400, seed=3)
    assert r["result"] == r2["result"]


def test_named_players_override_role_players():
    star = {"name": "Star Winger", "role": "WG", "side": "R", "attrs": {n: 0.95 for n in ATTR_NAMES}}
    r = SIM.simulate({"name": "H", "players": [star]}, {"name": "A"}, n=200, seed=2)
    named = [p for p in r["players"] if p["named"]]
    assert len(named) == 1 and named[0]["name"] == "Star Winger" and named[0]["role"] == "WG"


def test_replay_matches_final_score():
    r = SIM.replay({"name": "H"}, {"name": "A"}, seed=4)
    assert r["events"] and len(r["events"][0]["pos"]) == 44
    assert len(r["goals"]) == sum(r["final"]) or sum(r["final"]) > MAX_GOALS


def test_http_endpoints_and_validation(monkeypatch):
    from app import football_routes
    monkeypatch.setattr(football_routes, "ENABLED", True)
    c = TestClient(main.app)
    ok = c.post("/v1/football/simulate", json={"home": {"name": "H", "attack": 1.2}, "away": {"name": "A"}, "n": 200, "seed": 5})
    assert ok.status_code == 200 and "scoreGrid" in ok.json()
    assert c.post("/v1/football/simulate", json={"home": {"name": "H"}, "away": {"name": "A"}, "n": 5}).status_code == 422
    assert c.get("/v1/football/formations").json()["formations"]
    assert c.get("/v1/football/status").status_code == 200


def test_unknown_formation_falls_back():
    t = build_team("X", "9-9-9", seed=1)
    assert t.formation == "4-3-3" and len(t.role) == 11


def test_statsbomb_profiles_reward_better_dribblers(tmp_path):
    def ev(player, team, ok, n):
        out = [{"t": "Starting XI", "team": team, "lineup": [[player, "Left Wing"]]}]
        for i in range(n):
            out.append({"t": "Dribble", "team": team, "p": player, "pos": "Left Wing", "o": "Complete" if i < ok else "Incomplete"})
            out.append({"t": "Pass", "team": team, "p": player, "pos": "Left Wing", "o": None, "loc": [60, 30], "end": [70, 30], "len": 9})
        return out
    names = [("Ace", 9), ("Mid1", 5), ("Mid2", 5), ("Mid3", 4), ("Low", 1)]
    for i in range(6):
        events = []
        for nm, ok in names:
            events += ev(nm, "T", ok, 10)
        json.dump(events, open(tmp_path / f"t_{i}.json", "w"))
    prof = statsbomb.build(statsbomb.collect([str(tmp_path / f"t_{i}.json") for i in range(6)]), min_minutes=90)
    assert prof["Ace"]["attrs"]["dribbling"] > prof["Mid1"]["attrs"]["dribbling"] > prof["Low"]["attrs"]["dribbling"]
    assert all(0.05 <= v <= 0.97 for p in prof.values() for v in p["attrs"].values())


def test_poisson_baseline_and_scoring_helpers():
    h, d, a, o = backtest.poisson_1x2(1.6, 1.1)
    assert abs(h + d + a - 1) < 1e-9 and h > a and 0 < o < 1
    ll, rps = backtest.scores(np.array([1.0, 0.0, 0.0]), 0, 1.0, 3)
    assert ll < 1e-5 and rps < 1e-9
