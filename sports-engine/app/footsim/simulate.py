"""High-level API: simulate a fixture many times and turn the results into betting-ready probabilities."""
from __future__ import annotations

import json
import math
import os
from functools import lru_cache

import numpy as np

from . import engine as E
from .calibrate import load_params
from .constants import *  # noqa
from .profiles import TeamSpec, build_team, load_profile_db, to_arrays

HERE = os.path.dirname(__file__)
EVENT_NAMES = ["pass", "carry", "takeOn", "shot", "foul", "goal", "corner", "throwIn", "goalKick", "offside",
               "interception", "cross", "longBall", "card", "kickOff", "loose"]


@lru_cache(maxsize=1)
def _elasticity() -> dict:
    p = os.path.join(HERE, "data", "elasticity.json")
    if os.path.exists(p):
        return json.load(open(p))
    return {"att_per_log": 3.0, "def_per_log": 3.0}  # fallback until fit_quality.py has been run


@lru_cache(maxsize=1)
def _params() -> np.ndarray:
    return load_params()


@lru_cache(maxsize=1)
def _profiles() -> dict:
    return load_profile_db()


def quality_from_strengths(attack: float, defence: float) -> tuple[float, float]:
    """attack = goals-scored multiplier vs league average (1.0 = average); defence = goals-conceded multiplier
    (below 1.0 = stronger defence). Returns (att_q, def_q) in simulator units."""
    el = _elasticity()
    att_q = math.log(max(attack, 0.2)) * el["att_per_log"]
    def_q = -math.log(max(defence, 0.2)) * el["def_per_log"]
    return float(np.clip(att_q, -3.5, 3.5)), float(np.clip(def_q, -3.5, 3.5))


def team_from_dict(d: dict, seed: int) -> TeamSpec:
    att_q = d.get("attQ")
    def_q = d.get("defQ")
    if att_q is None or def_q is None:
        aq, dq = quality_from_strengths(float(d.get("attack", 1.0)), float(d.get("defence", 1.0)))
        att_q = aq if att_q is None else att_q
        def_q = dq if def_q is None else def_q
    return build_team(d.get("name", "Team"), d.get("formation", "4-3-3"), float(att_q), float(def_q), d.get("style"),
                      d.get("players"), seed=seed, profile_db=_profiles())


def _pct(x, q):
    return float(np.percentile(x, q))


def hfa_for_share(home_share: float) -> float:
    """Home-advantage parameter that reproduces a league's share of goals scored by home teams (fit_quality.py curve)."""
    curve = _elasticity().get("hfa_curve")
    if not curve:
        return float(_params()[P_HFA])
    xs = [c[0] for c in curve]
    ys = [c[1] for c in curve]
    return float(np.interp(home_share, ys, xs))


def neutral_goals(hfa: float) -> float:
    """Average goals per team in a mirror match of average teams at this home advantage (measured by fit_quality.py)."""
    curve = _elasticity().get("hfa_curve")
    if curve and len(curve[0]) >= 3:
        return float(np.interp(hfa, [c[0] for c in curve], [c[2] for c in curve]))
    return float(_elasticity().get("neutral_goals", 1.0))


def simulate(home: dict, away: dict, n: int = 2000, seed: int | None = None, hfa: float | None = None,
             home_share: float | None = None, league_goals: float | None = 1.35) -> dict:
    n = int(np.clip(n, 100, 20000))
    seed = int(seed if seed is not None else np.random.randint(1, 2**31 - 1))
    params = _params().copy()
    if hfa is None and home_share is not None:
        hfa = hfa_for_share(float(np.clip(home_share, 0.45, 0.65)))
    if hfa is not None:
        params[P_HFA] = hfa
    # Strengths are relative to "an average team in this league". Shift both attacks so an average match produces the
    # league's real goals per team (absolute level matters for over/under markets).
    home, away = dict(home), dict(away)
    if league_goals:
        shift = math.log(float(np.clip(league_goals, 0.6, 2.6)) / max(neutral_goals(float(params[P_HFA])), 0.3)) * _elasticity()["att_per_log"]
        for d in (home, away):
            if d.get("attQ") is None:
                aq, _ = quality_from_strengths(float(d.get("attack", 1.0)), float(d.get("defence", 1.0)))
                d["attQ"] = aq + shift
            else:
                d["attQ"] = float(d["attQ"]) + shift
    h = team_from_dict(home, seed=1 + seed % 97)
    a = team_from_dict(away, seed=101 + seed % 89)
    att, role, anchor, style = to_arrays(h, a)
    ot, op, gl = E.run_many(att, role, anchor, style, params, n, seed)
    g0 = ot[:, 0, T_GOALS].astype(int)
    g1 = ot[:, 1, T_GOALS].astype(int)
    tot = g0 + g1
    margin = g0 - g1
    ph, pd, pa = float((g0 > g1).mean()), float((g0 == g1).mean()), float((g0 < g1).mean())
    se = lambda p: math.sqrt(max(p * (1 - p), 1e-9) / n)

    grid = np.zeros((9, 9))
    for x, y in zip(np.minimum(g0, 8), np.minimum(g1, 8)):
        grid[x, y] += 1
    grid /= n
    top = sorted(((int(i), int(j), float(grid[i, j])) for i in range(9) for j in range(9)), key=lambda t: -t[2])[:12]

    lines = {}
    for ln in (0.5, 1.5, 2.5, 3.5, 4.5, 5.5):
        lines[str(ln)] = {"over": float((tot > ln).mean()), "under": float((tot < ln).mean())}
    team_totals = {"home": {str(l): float((g0 > l).mean()) for l in (0.5, 1.5, 2.5)},
                   "away": {str(l): float((g1 > l).mean()) for l in (0.5, 1.5, 2.5)}}
    ah = {}
    for l in (-2.5, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.5):
        d = margin + l
        win, push = float((d > 0).mean()), float((d == 0).mean())
        ah[str(l)] = {"homeWin": win, "push": push, "homeLoseHalf": float((d < 0).mean())}
    first_home = ot[:, 0, T_FIRSTGOAL].mean()
    nogoal = float((tot == 0).mean())

    players = []
    for team_i, spec in enumerate((h, a)):
        for s in range(11):
            idx = team_i * 11 + s
            st = op[:, idx, :]
            to = st[:, P_TO].mean()
            players.append({
                "team": spec.name, "name": spec.names[s], "role": ROLE_NAMES[int(spec.role[s])], "named": bool(spec.named[s]),
                "goals": float(st[:, P_GOALS].mean()), "anytimeScorer": float((st[:, P_GOALS] > 0).mean()),
                "shots": float(st[:, P_SHOTS_].mean()), "shotsOnTarget": float(st[:, P_SOT_].mean()), "xG": float(st[:, P_XG_].mean()),
                "assists": float(st[:, P_ASSIST].mean()), "anytimeAssist": float((st[:, P_ASSIST] > 0).mean()), "keyPasses": float(st[:, P_KEY].mean()),
                "passes": float(st[:, P_PASSES].mean()), "passAccuracy": float(st[:, P_PASS_OK_].sum() / max(st[:, P_PASSES].sum(), 1)),
                "takeOns": float(to), "takeOnsWon": float(st[:, P_TO_OK].mean()),
                "takeOnSuccess": float(st[:, P_TO_OK].sum() / max(st[:, P_TO].sum(), 1)),
            })

    def team_block(i):
        x = ot[:, i, :]
        poss_tot = ot[:, 0, T_POSS] + ot[:, 1, T_POSS]
        poss = (x[:, T_POSS] / np.maximum(poss_tot, 1))
        out = {"goals": float(x[:, T_GOALS].mean()), "xG": float(x[:, T_XG].mean()), "shots": float(x[:, T_SHOTS].mean()),
               "shotsOnTarget": float(x[:, T_SOT].mean()), "bigChances": float(x[:, T_BIGCH].mean()), "corners": float(x[:, T_CORNERS].mean()),
               "fouls": float(x[:, T_FOULS].mean()), "yellowCards": float(x[:, T_YELLOW].mean()), "redCards": float(x[:, T_RED].mean()),
               "offsides": float(x[:, T_OFFSIDES].mean()), "passes": float(x[:, T_PASS].mean()),
               "passAccuracy": float(x[:, T_PASS_OK].sum() / max(x[:, T_PASS].sum(), 1)), "takeOns": float(x[:, T_TAKEON].mean()),
               "takeOnsWon": float(x[:, T_TAKEON_OK].mean()), "crosses": float(x[:, T_CROSS].mean()),
               "possession": float(poss.mean()), "penalties": float(x[:, T_PEN].mean()),
               "shotsRange": [_pct(x[:, T_SHOTS], 10), _pct(x[:, T_SHOTS], 90)], "xGRange": [_pct(x[:, T_XG], 10), _pct(x[:, T_XG], 90)]}
        return out

    cards = ot[:, 0, T_YELLOW] + ot[:, 1, T_YELLOW] + 2 * (ot[:, 0, T_RED] + ot[:, 1, T_RED])
    corners = ot[:, 0, T_CORNERS] + ot[:, 1, T_CORNERS]
    return {
        "engine": "footsim-1", "sims": n, "seed": seed,
        "teams": {"home": h.name, "away": a.name, "homeFormation": h.formation, "awayFormation": a.formation},
        "result": {"homeWin": ph, "draw": pd, "awayWin": pa, "mcStdErr": {"homeWin": se(ph), "draw": se(pd), "awayWin": se(pa)}},
        "expectedGoals": {"home": float(g0.mean()), "away": float(g1.mean()), "total": float(tot.mean())},
        "xG": {"home": float(ot[:, 0, T_XG].mean()), "away": float(ot[:, 1, T_XG].mean())},
        "scorelines": [{"home": i, "away": j, "probability": p} for i, j, p in top],
        "scoreGrid": [round(float(v), 6) for v in grid.reshape(-1)],  # 9x9 row-major, [home goals][away goals], 8 = "8 or more"
        "totals": lines, "teamTotals": team_totals,
        "btts": float(((g0 > 0) & (g1 > 0)).mean()), "cleanSheet": {"home": float((g1 == 0).mean()), "away": float((g0 == 0).mean())},
        "firstGoal": {"home": float(first_home), "away": float(ot[:, 1, T_FIRSTGOAL].mean()), "none": nogoal},
        "winToNil": {"home": float(((g0 > 0) & (g1 == 0)).mean()), "away": float(((g1 > 0) & (g0 == 0)).mean())},
        "margin": {str(m): float((margin == m).mean()) for m in range(-4, 5)},
        "asianHandicap": ah,
        "cards": {"totalPointsMean": float(cards.mean()), "over3.5": float((cards > 3.5).mean()), "over4.5": float((cards > 4.5).mean())},
        "cornersTotal": {"mean": float(corners.mean()), "over8.5": float((corners > 8.5).mean()), "over9.5": float((corners > 9.5).mean()),
                         "over10.5": float((corners > 10.5).mean())},
        "stats": {"home": team_block(0), "away": team_block(1)},
        "players": players,
    }


def replay(home: dict, away: dict, seed: int = 1, with_frames: bool = True, max_events: int = 4000) -> dict:
    """One full match as an event stream (+ all 22 positions at each event) for visualisation."""
    h = team_from_dict(home, seed=1 + seed % 97)
    a = team_from_dict(away, seed=101 + seed % 89)
    att, role, anchor, style = to_arrays(h, a)
    ot, op, gl, fr, ev, n = E.run_one_replay(att, role, anchor, style, _params(), int(seed), int(max_events))
    names = h.names + a.names
    events = []
    for i in range(n):
        e = ev[i]
        row = {"t": round(float(e[0]) / 60.0, 2), "type": EVENT_NAMES[int(e[1])], "team": int(e[2]), "player": names[int(e[3])],
               "x": round(float(e[4]), 1), "y": round(float(e[5]), 1), "score": [int(e[6]), int(e[7])],
               "ball": [round(float(fr[i, 1]), 1), round(float(fr[i, 2]), 1)]}
        if with_frames:
            row["pos"] = [round(float(v), 1) for v in fr[i, 3:47]]
        events.append(row)
    goals = [{"minute": round(float(g[0]), 1), "team": int(g[1]), "player": names[int(g[2])]} for g in gl if g[0] >= 0]
    return {"engine": "footsim-1", "seed": seed, "home": h.name, "away": a.name, "players": names,
            "final": [int(ot[0, T_GOALS]), int(ot[1, T_GOALS])], "goals": goals, "events": events,
            "stats": {"home": {k: float(ot[0, i]) for i, k in enumerate(TEAM_STAT_NAMES)}, "away": {k: float(ot[1, i]) for i, k in enumerate(TEAM_STAT_NAMES)}}}
