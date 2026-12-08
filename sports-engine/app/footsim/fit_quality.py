"""Measure how team attack / defence quality shifts simulated goals, and store the mapping.

    python -m app.footsim.fit_quality
The result (data/elasticity.json) lets ``simulate.quality_from_strengths`` convert "this team scores 1.3x the
league average" into simulator units, so team-only fixtures need nothing but goals for / against."""
from __future__ import annotations

import json
import os

import numpy as np

from . import engine as E
from .calibrate import load_params
from .constants import *  # noqa
from .profiles import build_team, to_arrays

HERE = os.path.dirname(__file__)


def goals(att_h, def_h, att_a, def_a, n, seed, params):
    tot_h, tot_a = 0.0, 0.0
    for r in range(4):
        h = build_team("H", "4-3-3", att_h, def_h, seed=11 + r)
        a = build_team("A", "4-3-3", att_a, def_a, seed=11 + r)
        att, role, anchor, style = to_arrays(h, a)
        ot, _, _ = E.run_many(att, role, anchor, style, params, n // 4, seed + r)
        tot_h += ot[:, 0, T_GOALS].mean() / 4
        tot_a += ot[:, 1, T_GOALS].mean() / 4
    return tot_h, tot_a


def main(n: int = 1600):
    params = load_params()
    qs = [-2.0, -1.0, 0.0, 1.0, 2.0]
    base_h, base_a = goals(0, 0, 0, 0, n, 7, params)
    print(f"neutral pairing: home {base_h:.3f} away {base_a:.3f} goals")
    xs, ys_att, ys_def = [], [], []
    for q in qs:
        h_scored, _ = goals(q, 0, 0, 0, n, 7, params)          # home attack varies
        _, a_conc = goals(0, q, 0, 0, n, 7, params)            # home defence varies (away scores vs it)
        xs.append(q)
        ys_att.append(np.log(h_scored / base_h))
        ys_def.append(np.log(a_conc / base_a))
        print(f"q={q:+.1f} scored x{h_scored / base_h:.3f}  conceded x{a_conc / base_a:.3f}")
    xs = np.array(xs)
    s_att = float(np.polyfit(xs, ys_att, 1)[0])     # d log(goals) / d att_q
    s_def = float(np.polyfit(xs, ys_def, 1)[0])     # negative: better defence -> fewer conceded
    curve = []
    for hfa in (0.0, 0.01, 0.02, 0.03, 0.045, 0.06):
        pp = params.copy()
        pp[P_HFA] = hfa
        gh, ga = goals(0, 0, 0, 0, n, 11, pp)
        curve.append([hfa, gh / (gh + ga), (gh + ga) / 2.0])
        print(f"hfa={hfa:.3f} home goal share {gh / (gh + ga):.3f} ({gh:.2f}-{ga:.2f})")
    res = {"att_per_log": 1.0 / s_att, "def_per_log": 1.0 / -s_def, "neutral_home_goals": base_h, "neutral_away_goals": base_a, "hfa_curve": curve}
    json.dump(res, open(os.path.join(HERE, "data", "elasticity.json"), "w"), indent=1)
    print(res)


if __name__ == "__main__":
    main()
