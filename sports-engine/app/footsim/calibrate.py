"""Fit the simulator's behavioural parameters so a league-average match reproduces real match statistics.

Targets (data/targets.json) come from StatsBomb open data. The search is a simple (1+lambda) evolution
strategy with common random numbers, so it needs no gradients and tolerates the simulator's noise.

    python -m app.footsim.calibrate --iters 120 --sims 80
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np

from . import engine as E
from .constants import *  # noqa
from .profiles import build_team, to_arrays

HERE = os.path.dirname(__file__)
FREE = {  # name: (low, high)
    "pass_b0": (0.5, 4.0), "pass_skill": (1.0, 4.0), "pass_dist": (0.005, 0.08), "pass_press": (0.2, 3.0),
    "ctrl_b0": (1.5, 4.5), "ctrl_press": (0.2, 2.0), "int_k": (1.5, 5.0), "react": (0.3, 1.1),
    "temp_base": (1.0, 8.0), "temp_vis": (0.5, 6.0), "retention": (0.0, 40.0), "fwd_bias": (0.0, 2.0),
    "shot_scale": (0.1, 1.5), "shot_add": (-0.03, 0.01), "block_base": (0.03, 0.25), "on_target": (0.2, 0.6),
    "takeon_b0": (-0.5, 1.2), "takeon_k": (1.0, 6.0), "carry_bias": (-25.0, 10.0), "takeon_bias": (-45.0, 5.0),
    "foul_rate": (0.002, 0.03), "cross_scale": (0.1, 6.0), "cross_acc": (0.15, 0.45), "long_acc": (0.25, 0.6),
    "miss_sigma": (1.0, 5.0), "offside_k": (0.0, 0.08), "clear_bonus": (0.0, 12.0), "tackle": (0.05, 0.9),
    "foul_takeon": (0.05, 0.3), "dribble_len": (3.0, 9.0), "box_block": (0.0, 0.6), "patience": (0.0, 14.0), "tempo": (1.0, 2.8),
}
WEIGHTS = {"passes": 1.5, "passCompl": 5.0, "takeOns": 1.5, "toRate": 1.0, "shots": 2.0, "conv": 2.0, "xgShot": 2.0, "sotRate": 1.0,
           "blocked": 0.5, "fouls": 1.0, "corners": 1.0, "crosses": 1.0, "offsides": 0.7, "yellow": 0.4, "goals": 1.5}


def _realistic_start() -> np.ndarray:
    """Start in the region where passing is accurate and decisions are not near-random, so the search has to
    reduce shots through shot selection and defending instead of by making passes sloppy."""
    p = DEFAULT_PARAMS.copy()
    for k, v in {"pass_b0": 3.2, "pass_press": 1.0, "ctrl_b0": 3.4, "ctrl_press": 0.8, "int_k": 2.5, "react": 0.8, "temp_base": 4.0,
                 "retention": 12.0, "shot_add": -0.01, "box_block": 0.35, "patience": 4.0, "shot_scale": 0.7, "takeon_bias": -12.0, "carry_bias": -3.0, "tackle": 0.45}.items():
        p[PARAM_NAMES.index(k)] = v
    return p


REALISTIC_START = _realistic_start()


def load_targets(path: str | None = None) -> dict:
    with open(path or os.path.join(HERE, "data", "targets.json")) as f:
        t = json.load(f)["targets"]
    t = dict(t)
    t["goals"] = 1.35  # full 380-match PL 2015/16 average (the 45-match sample under-states it)
    return t


def summarize(out_team: np.ndarray) -> dict:
    m = out_team.mean(axis=0)
    tm = (m[0] + m[1]) / 2.0
    shots = max(tm[T_SHOTS], 1e-9)
    return {"passes": tm[T_PASS], "passCompl": tm[T_PASS_OK] / max(tm[T_PASS], 1e-9), "takeOns": tm[T_TAKEON],
            "toRate": tm[T_TAKEON_OK] / max(tm[T_TAKEON], 1e-9), "shots": tm[T_SHOTS], "conv": tm[T_GOALS] / shots,
            "xgShot": tm[T_XG] / shots, "sotRate": tm[T_SOT] / shots, "blocked": tm[T_BLOCKED], "fouls": tm[T_FOULS],
            "corners": tm[T_CORNERS], "crosses": tm[T_CROSS], "offsides": tm[T_OFFSIDES], "yellow": tm[T_YELLOW], "goals": tm[T_GOALS]}


def loss(sim: dict, target: dict) -> float:
    tot = 0.0
    for k, w in WEIGHTS.items():
        a, b = max(sim[k], 1e-3), max(target[k], 1e-3)
        tot += w * np.log(a / b) ** 2
    return float(tot)


def league_matchup(n: int, params: np.ndarray, seed: int, pairs: int = 6):
    """Average over several mirrored role-typical team pairings so one lucky draw does not dominate."""
    outs = []
    for i in range(pairs):
        h = build_team("H", ["4-3-3", "4-4-2", "4-2-3-1"][i % 3], seed=10 + i)
        a = build_team("A", ["4-2-3-1", "4-3-3", "4-4-2"][i % 3], seed=50 + i)
        att, role, anchor, style = to_arrays(h, a)
        ot, _, _ = E.run_many(att, role, anchor, style, params, max(4, n // pairs), seed + i)
        outs.append(ot)
    return np.concatenate(outs, axis=0)


def evaluate(params: np.ndarray, target: dict, sims: int, seed: int = 123) -> tuple[float, dict]:
    s = summarize(league_matchup(sims, params, seed))
    return loss(s, target), s


def run(iters: int = 100, sims: int = 72, seed: int = 0, start: np.ndarray | None = None, out: str | None = None, log=print):
    rng = np.random.default_rng(seed)
    target = load_targets()
    names = list(FREE)
    idx = [PARAM_NAMES.index(n) for n in names]
    lo = np.array([FREE[n][0] for n in names])
    hi = np.array([FREE[n][1] for n in names])
    best = (REALISTIC_START if start is None else start).copy()
    best_l, best_s = evaluate(best, target, sims)
    step = 0.18
    log(f"start loss {best_l:.3f}")
    t0 = time.time()
    for it in range(iters):
        improved = False
        for _ in range(3):
            cand = best.copy()
            k = rng.integers(3, 9)
            pick = rng.choice(len(names), size=k, replace=False)
            for p in pick:
                span = hi[p] - lo[p]
                cand[idx[p]] = np.clip(cand[idx[p]] + rng.normal(0, step * span), lo[p], hi[p])
            l, s = evaluate(cand, target, sims)
            if l < best_l:
                best, best_l, best_s, improved = cand, l, s, True
        step = max(0.04, step * (0.97 if improved else 0.93))
        if it % 10 == 0 or it == iters - 1:
            log(f"it {it:3d} loss {best_l:.3f} step {step:.3f} t={time.time() - t0:.0f}s")
            if out:
                json.dump({n: float(best[PARAM_NAMES.index(n)]) for n in PARAM_NAMES}, open(out, "w"), indent=1)
    return best, best_l, best_s


def load_params(path: str | None = None) -> np.ndarray:
    path = path or os.path.join(HERE, "data", "params.json")
    p = DEFAULT_PARAMS.copy()
    if os.path.exists(path):
        d = json.load(open(path))
        for i, n in enumerate(PARAM_NAMES):
            if n in d:
                p[i] = d[n]
    return p


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--iters", type=int, default=100)
    ap.add_argument("--sims", type=int, default=72)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--resume", action="store_true")
    a = ap.parse_args()
    out = os.path.join(HERE, "data", "params.json")
    best, l, s = run(a.iters, a.sims, a.seed, load_params(out) if a.resume else None, out)
    tg = load_targets()
    print("final loss", round(l, 3))
    for k in WEIGHTS:
        print(f"{k:10s} sim {s[k]:8.3f}  target {tg[k]:8.3f}")
