"""Build player attribute profiles (0..1) from StatsBomb open-data event files.

Each attribute is the role prior plus a shrunk z-score of a performance rate measured against other players
in the same role. Few minutes -> heavy shrinkage towards the role prior, so one match cannot make a star.

    python -m app.footsim.statsbomb --events /path/to/reduced_events --out data/profiles.json
Reduced event files are produced by ``fetch_statsbomb.py`` (also in this folder).
"""
from __future__ import annotations

import argparse
import collections
import glob
import json
import os

import numpy as np

from .constants import ATTR_NAMES, NATTR, ROLE_NAMES, ROLE_PRIOR

POS_TO_ROLE = {
    "Goalkeeper": "GK",
    "Center Back": "CB", "Left Center Back": "CB", "Right Center Back": "CB",
    "Left Back": "FB", "Right Back": "FB", "Left Wing Back": "FB", "Right Wing Back": "FB",
    "Center Defensive Midfield": "DM", "Left Defensive Midfield": "DM", "Right Defensive Midfield": "DM",
    "Center Midfield": "CM", "Left Center Midfield": "CM", "Right Center Midfield": "CM",
    "Center Attacking Midfield": "AM", "Left Attacking Midfield": "AM", "Right Attacking Midfield": "AM",
    "Left Wing": "WG", "Right Wing": "WG", "Left Midfield": "WG", "Right Midfield": "WG",
    "Center Forward": "ST", "Left Center Forward": "ST", "Right Center Forward": "ST", "Secondary Striker": "ST",
}
Z_SCALE = 0.13      # one standard deviation of performance = this much attribute
SHRINK_MIN = 450.0  # minutes at which a player's z-score is trusted ~50 %


def _acc():
    return collections.defaultdict(float)


def collect(files: list[str]) -> dict:
    P: dict = collections.defaultdict(_acc)
    pos_ct: dict = collections.defaultdict(collections.Counter)
    for f in files:
        ev = json.load(open(f))
        started, seen = set(), set()
        for e in ev:
            if e["t"] == "Starting XI":
                for name, _pos in e.get("lineup", []):
                    started.add(name)
        for e in ev:
            p = e.get("p")
            if not p:
                continue
            seen.add(p)
            a = P[p]
            t = e["t"]
            pos = e.get("pos")
            if pos in POS_TO_ROLE:
                pos_ct[p][POS_TO_ROLE[pos]] += 1
            a["events"] += 1
            if t == "Pass":
                if e.get("pt") in ("Corner", "Free Kick", "Throw-in", "Goal Kick", "Kick Off"):
                    continue
                a["pass"] += 1
                ok = e.get("o") is None
                a["pass_ok"] += ok
                if e.get("loc") and e.get("end"):
                    dx = (e["end"][0] - e["loc"][0]) * 0.875
                    if ok and dx > 12.0:
                        a["prog"] += 1
                if e.get("thr") and ok:
                    a["through"] += 1
                if e.get("cross"):
                    a["cross"] += 1
            elif t == "Shot" and e.get("st") != "Penalty":
                a["shots"] += 1
                a["goals"] += e.get("o") == "Goal"
                a["xg"] += e.get("xg") or 0.0
            elif t == "Dribble":
                a["to"] += 1
                a["to_ok"] += e.get("o") == "Complete"
            elif t == "Carry" and e.get("loc") and e.get("end"):
                a["carry"] += 1
                a["carry_len"] += ((e["end"][0] - e["loc"][0]) ** 2 + (e["end"][1] - e["loc"][1]) ** 2) ** 0.5 * 0.9
            elif t == "Duel" and e.get("dt") == "Tackle":
                a["tackle"] += 1
                a["tackle_won"] += e.get("o") in ("Won", "Success In Play", "Success Out")
            elif t == "Interception":
                a["intc"] += 1
            elif t == "Ball Recovery":
                a["recov"] += 1
            elif t == "Clearance":
                a["clear"] += 1
            elif t == "Foul Committed":
                a["fouls"] += 1
            elif t in ("Miscontrol", "Dispossessed"):
                a["misc"] += 1
        for p in seen:
            P[p]["minutes"] += 90.0 if p in started else 25.0
    for p, a in P.items():
        a["role"] = pos_ct[p].most_common(1)[0][0] if pos_ct[p] else None
    return P


def _shrunk_rate(num, den, prior_rate, k):
    return (num + prior_rate * k) / (den + k)


def build(P: dict, min_minutes: float = 90.0) -> dict:
    by_role: dict = collections.defaultdict(list)
    for p, a in P.items():
        if a["role"] and a["minutes"] >= min_minutes:
            by_role[a["role"]].append(p)
    out = {}
    for role, players in by_role.items():
        if len(players) < 4:
            continue
        pool = [P[p] for p in players]
        tot = lambda key: sum(a[key] for a in pool)
        mean_pass_ok = tot("pass_ok") / max(tot("pass"), 1.0)
        mean_to_ok = tot("to_ok") / max(tot("to"), 1.0) if tot("to") > 0 else 0.55
        mean_tk = tot("tackle_won") / max(tot("tackle"), 1.0) if tot("tackle") > 0 else 0.6
        mean_fin = (tot("goals") + 1.0) / (tot("xg") + 1.0)

        def m(a):
            n90 = max(a["minutes"] / 90.0, 0.25)
            return {
                "pass_ok": _shrunk_rate(a["pass_ok"], a["pass"], mean_pass_ok, 60),
                "prog": a["prog"] / max(a["pass"], 1.0),
                "to_ok": _shrunk_rate(a["to_ok"], a["to"], mean_to_ok, 8),
                "to90": a["to"] / n90,
                "fin": _shrunk_rate(a["goals"], a["xg"], mean_fin, 2.0) if a["xg"] > 0 else mean_fin,
                "xg90": (a["xg"] + 0.05 * 3) / (n90 + 3),
                "tk": _shrunk_rate(a["tackle_won"], a["tackle"], mean_tk, 6),
                "tk90": a["tackle"] / n90,
                "int90": (a["intc"] + 0.5 * a["recov"]) / n90,
                "foul90": a["fouls"] / n90,
                "misc90": a["misc"] / n90,
                "carry": (a["carry_len"] / a["carry"]) if a["carry"] > 4 else 5.0,
                "carry90": a["carry"] / n90,
                "clear90": a["clear"] / n90,
            }

        rows = {p: m(P[p]) for p in players}
        keys = list(next(iter(rows.values())))
        mu = {k: np.mean([r[k] for r in rows.values()]) for k in keys}
        sd = {k: (np.std([r[k] for r in rows.values()]) or 1.0) for k in keys}
        z = lambda r, k: (r[k] - mu[k]) / sd[k]
        ri = ROLE_NAMES.index(role)
        for p in players:
            r = rows[p]
            w = P[p]["minutes"] / (P[p]["minutes"] + SHRINK_MIN)
            comp = {
                "pace": 0.6 * z(r, "carry") + 0.4 * z(r, "carry90"),
                "dribbling": 0.5 * z(r, "to_ok") + 0.5 * z(r, "to90"),
                "passing": z(r, "pass_ok"),
                "vision": z(r, "prog"),
                "finishing": z(r, "fin") * 0.7 + z(r, "xg90") * 0.3,
                "tackling": 0.6 * z(r, "tk") + 0.4 * z(r, "tk90"),
                "interception": z(r, "int90"),
                "physical": 0.5 * z(r, "clear90") + 0.5 * z(r, "foul90"),
                "stamina": 0.0,
                "goalkeeping": 0.0,
                "offball": z(r, "xg90"),
                "aggression": z(r, "foul90"),
                "control": -z(r, "misc90"),
            }
            attrs = {}
            for ai, an in enumerate(ATTR_NAMES):
                v = ROLE_PRIOR[ri, ai] + Z_SCALE * w * float(np.clip(comp[an], -2.6, 2.6))
                attrs[an] = round(float(np.clip(v, 0.05, 0.97)), 3)
            out[p] = {"role": role, "minutes": round(P[p]["minutes"]), "attrs": attrs}
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--events", required=True, help="folder of reduced StatsBomb event json files (*_<id>.json)")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "data", "profiles.json"))
    ap.add_argument("--min-minutes", type=float, default=90.0)
    a = ap.parse_args()
    files = [f for f in glob.glob(os.path.join(a.events, "*_*.json")) if not os.path.basename(f).startswith("meta")]
    prof = build(collect(files), a.min_minutes)
    json.dump(prof, open(a.out, "w"), indent=0)
    print(f"{len(prof)} player profiles from {len(files)} matches -> {a.out}")
