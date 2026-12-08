"""Chronological backtest: footsim vs a Dixon-Coles style Poisson baseline on real league results.

Both models get exactly the same information (time-decayed attack / defence strengths built only from earlier
matches), so any difference comes from how the model turns strengths into probabilities.

    python -m app.footsim.backtest --csv eng_2016-17.csv eng_2017-18.csv ... --test-seasons 3 --sims 300
CSV format: footballcsv (Round,Date,Team 1,FT,Team 2)."""
from __future__ import annotations

import argparse
import csv
import json
import math
import time
from collections import defaultdict
from datetime import datetime

import numpy as np

from . import simulate as SIM

HALF_LIFE_DAYS = 200.0
SHRINK = 6.0


def read_csv(path: str, season: str):
    rows = []
    for r in csv.DictReader(open(path, encoding="utf-8")):
        ft = (r.get("FT") or "").strip()
        if "-" not in ft:
            continue
        try:
            hg, ag = [int(x) for x in ft.split("-")]
            d = datetime.strptime(r["Date"].strip(), "%a %b %d %Y")
        except Exception:
            continue
        rows.append({"date": d, "home": r["Team 1"].strip(), "away": r["Team 2"].strip(), "hg": hg, "ag": ag, "season": season, "round": int(r["Round"])})
    return rows


def strengths(history: list, team_h: str, team_a: str, now: datetime):
    """Time-decayed attack/defence multipliers (home and away pooled) and league home/away goal means."""
    w_tot = gh = ga = 0.0
    sc = defaultdict(float)
    cn = defaultdict(float)
    wt = defaultdict(float)
    for m in history:
        age = (now - m["date"]).days
        if age > 730:
            continue
        w = 0.5 ** (age / HALF_LIFE_DAYS)
        w_tot += w
        gh += w * m["hg"]
        ga += w * m["ag"]
        sc[m["home"]] += w * m["hg"]; cn[m["home"]] += w * m["ag"]; wt[m["home"]] += w
        sc[m["away"]] += w * m["ag"]; cn[m["away"]] += w * m["hg"]; wt[m["away"]] += w
    if w_tot < 20:
        return None
    mean_h, mean_a = gh / w_tot, ga / w_tot
    avg = (mean_h + mean_a) / 2

    def s(t):
        n = wt[t]
        return ((sc[t] + SHRINK * avg) / (n + SHRINK)) / avg, ((cn[t] + SHRINK * avg) / (n + SHRINK)) / avg

    ah, dh = s(team_h)
    aa, da = s(team_a)
    return {"att_h": ah, "def_h": dh, "att_a": aa, "def_a": da, "mean_h": mean_h, "mean_a": mean_a, "avg": avg}


def poisson_1x2(lh: float, la: float, rho: float = -0.06):
    ph = [math.exp(-lh) * lh ** k / math.factorial(k) for k in range(11)]
    pa = [math.exp(-la) * la ** k / math.factorial(k) for k in range(11)]
    H = D = A = O = 0.0
    for i in range(11):
        for j in range(11):
            p = ph[i] * pa[j]
            if i == 0 and j == 0: p *= 1 - lh * la * rho
            elif i == 0 and j == 1: p *= 1 + lh * rho
            elif i == 1 and j == 0: p *= 1 + la * rho
            elif i == 1 and j == 1: p *= 1 - rho
            if i > j: H += p
            elif i == j: D += p
            else: A += p
            if i + j > 2: O += p
    z = H + D + A
    return H / z, D / z, A / z, O / z


def scores(p, outcome, over25, goals):
    """p = (H,D,A). Returns log-loss, rps, brier(over2.5)."""
    eps = 1e-6
    ll = -math.log(max(p[outcome], eps))
    cum_p = np.cumsum(p)[:2]
    obs = np.zeros(3); obs[outcome] = 1
    cum_o = np.cumsum(obs)[:2]
    rps = float(((cum_p - cum_o) ** 2).sum() / 2)
    return ll, rps


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", nargs="+", required=True)
    ap.add_argument("--test-seasons", type=int, default=3)
    ap.add_argument("--sims", type=int, default=300)
    ap.add_argument("--min-round", type=int, default=6)
    ap.add_argument("--out", default=None)
    ap.add_argument("--hfa", type=float, default=None)
    ap.add_argument("--dump", default=None, help="write one JSON line per match (probabilities, lambdas, outcome)")
    a = ap.parse_args()
    seasons = []
    for path in a.csv:
        name = path.split("/")[-1].replace(".csv", "")
        seasons.append((name, read_csv(path, name)))
    allm = sorted([m for _, rows in seasons for m in rows], key=lambda m: m["date"])
    test_names = {n for n, _ in seasons[-a.test_seasons:]}
    res = defaultdict(list)
    dump = open(a.dump, "w") if a.dump else None
    t0 = time.time()
    done = 0
    for m in allm:
        if m["season"] not in test_names or m["round"] < a.min_round:
            continue
        hist = [x for x in allm if x["date"] < m["date"]]
        st = strengths(hist, m["home"], m["away"], m["date"])
        if st is None:
            continue
        outcome = 0 if m["hg"] > m["ag"] else (1 if m["hg"] == m["ag"] else 2)
        over25 = 1.0 if m["hg"] + m["ag"] > 2 else 0.0
        # Poisson baseline: classic attack x defence x league mean
        lh = st["mean_h"] * st["att_h"] * st["def_a"]
        la = st["mean_a"] * st["att_a"] * st["def_h"]
        pH, pD, pA, pO = poisson_1x2(lh, la)
        sim = SIM.simulate({"name": m["home"], "attack": st["att_h"], "defence": st["def_h"]},
                           {"name": m["away"], "attack": st["att_a"], "defence": st["def_a"]}, n=a.sims, seed=1000 + done, hfa=a.hfa,
                           home_share=st["mean_h"] / (st["mean_h"] + st["mean_a"]), league_goals=st["avg"])
        sH, sD, sA = sim["result"]["homeWin"], sim["result"]["draw"], sim["result"]["awayWin"]
        sO = sim["totals"]["2.5"]["over"]
        # light smoothing so a 300-sim estimate never gives p=0
        k = 1.0 / a.sims
        sp = np.array([sH, sD, sA]) * (1 - 3 * k) + k
        models = {"poisson": (np.array([pH, pD, pA]), pO), "footsim": (sp, sO),
                  "blend50": (0.5 * np.array([pH, pD, pA]) + 0.5 * sp, 0.5 * pO + 0.5 * sO),
                  "uniform_base": (np.array([0.45, 0.25, 0.30]), 0.5)}
        for name, (p, po) in models.items():
            ll, rps = scores(p, outcome, over25, m["hg"] + m["ag"])
            res[name].append((ll, rps, (po - over25) ** 2, p[0], p[1], p[2], outcome, po, lh + la if name == "poisson" else sim["expectedGoals"]["total"]))
        if dump:
            dump.write(json.dumps({"home": m["home"], "away": m["away"], "date": m["date"].isoformat()[:10], "hg": m["hg"], "ag": m["ag"],
                                   "poisson": [pH, pD, pA, pO], "sim": [float(sH), float(sD), float(sA), float(sO)], "lh": lh, "la": la,
                                   "simGoals": [sim["expectedGoals"]["home"], sim["expectedGoals"]["away"]], "simXG": [sim["xG"]["home"], sim["xG"]["away"]],
                                   "att_h": st["att_h"], "def_h": st["def_h"], "att_a": st["att_a"], "def_a": st["def_a"]}) + "\n")
            dump.flush()
        done += 1
        if done % 100 == 0:
            run = {k: np.mean([r[0] for r in v]) for k, v in res.items() if k != "uniform_base"}
            print(f"{done} matches  {time.time() - t0:.0f}s  running log loss: " + "  ".join(f"{k} {x:.4f}" for k, x in run.items()), flush=True)
    print(f"\nmatches evaluated: {done}")
    print(f"{'model':14s} {'logloss':>8s} {'RPS':>8s} {'Brier O2.5':>11s} {'mean pH':>8s} {'mean pD':>8s} {'mean pA':>8s} {'meanTotGoals':>13s}")
    summary = {}
    for name, rows in res.items():
        r = np.array(rows)
        summary[name] = {"logloss": r[:, 0].mean(), "rps": r[:, 1].mean(), "brierOver25": r[:, 2].mean(), "pH": r[:, 3].mean(), "pD": r[:, 4].mean(),
                         "pA": r[:, 5].mean(), "meanTotalGoals": r[:, 8].mean(), "n": len(r)}
        s = summary[name]
        print(f"{name:14s} {s['logloss']:8.4f} {s['rps']:8.4f} {s['brierOver25']:11.4f} {s['pH']:8.3f} {s['pD']:8.3f} {s['pA']:8.3f} {s['meanTotalGoals']:13.2f}")
    outc = np.array([x[6] for x in res["poisson"]])
    print(f"actual: H {np.mean(outc == 0):.3f} D {np.mean(outc == 1):.3f} A {np.mean(outc == 2):.3f}")
    if a.out:
        json.dump(summary, open(a.out, "w"), indent=1, default=float)


if __name__ == "__main__":
    main()
