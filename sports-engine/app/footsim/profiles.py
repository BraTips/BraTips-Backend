"""Squads and player profiles for the simulator.

Two ways to describe a team:
  * team-only: a formation of role-typical players whose attributes are shifted by team attack /
    defence quality. Works for any fixture.
  * player-level: named players with attribute vectors (built from event data, e.g. StatsBomb, via
    ``statsbomb.py``) or manual overrides. Missing slots fall back to team-only players.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field

import numpy as np

from .constants import (ATTR_NAMES, CTRL, DEF, DRIB, FORMATIONS, GK, INTR, NATTR, OFFB, PACE, PASS, PHYS, ROLE_NAMES,
                        ROLE_PRIOR, SHOOT, VIS)

ATTACK_ATTRS = [DRIB, PASS, VIS, SHOOT, OFFB, CTRL]
DEFENCE_ATTRS = [DEF, INTR, PHYS, GK]
#          GK    CB    FB    DM    CM    AM    WG    ST
W_ATT = [0.00, 0.15, 0.40, 0.30, 0.60, 1.00, 1.00, 1.00]
W_DEF = [1.00, 1.00, 0.80, 1.00, 0.60, 0.25, 0.20, 0.10]
Q_SCALE = 0.12  # one unit of team quality = +/-0.12 on the relevant attributes

DATA_DIR = os.path.join(os.path.dirname(__file__), "data")


@dataclass
class TeamSpec:
    name: str
    formation: str
    role: np.ndarray            # (11,)
    anchor: np.ndarray          # (11,2)
    att: np.ndarray             # (11,13)
    names: list
    style: np.ndarray           # (4,) press, line, direct, tempo
    named: list = field(default_factory=list)


def load_profile_db(path: str | None = None) -> dict:
    path = path or os.path.join(DATA_DIR, "profiles.json")
    if not os.path.exists(path):
        return {}
    with open(path) as f:
        return json.load(f)


def _norm(s: str) -> str:
    return "".join(ch for ch in s.lower() if ch.isalnum() or ch == " ").strip()


def find_profile(db: dict, name: str):
    key = _norm(name)
    for pname, prof in db.items():
        if _norm(pname) == key:
            return pname, prof
    last = key.split(" ")[-1]
    hits = [(n, p) for n, p in db.items() if _norm(n).split(" ")[-1] == last]
    return hits[0] if len(hits) == 1 else (None, None)


def apply_quality(att: np.ndarray, role: np.ndarray, att_q: float, def_q: float) -> np.ndarray:
    out = att.copy()
    for i in range(len(role)):
        r = int(role[i])
        for a in ATTACK_ATTRS:
            out[i, a] += att_q * Q_SCALE * W_ATT[r]
        for a in DEFENCE_ATTRS:
            out[i, a] += def_q * Q_SCALE * W_DEF[r]
        out[i, PACE] += 0.25 * Q_SCALE * (att_q * W_ATT[r] + def_q * W_DEF[r]) * 0.5
    return np.clip(out, 0.02, 0.98)


def build_team(name: str, formation: str = "4-3-3", att_q: float = 0.0, def_q: float = 0.0, style: dict | None = None,
               players: list | None = None, seed: int = 0, profile_db: dict | None = None, jitter: float = 0.06) -> TeamSpec:
    if formation not in FORMATIONS:
        formation = "4-3-3"
    slots = FORMATIONS[formation]
    rng = np.random.default_rng(seed)
    role = np.array([s[0] for s in slots], dtype=np.int64)
    anchor = np.array([[s[1], s[2]] for s in slots], dtype=np.float64)
    att = ROLE_PRIOR[role].copy() + rng.normal(0, jitter, size=(11, NATTR))
    att = apply_quality(np.clip(att, 0.02, 0.98), role, att_q, def_q)
    names = [f"{name} {ROLE_NAMES[int(r)]}{i + 1}" for i, r in enumerate(role)]
    named = [False] * 11
    profile_db = profile_db if profile_db is not None else {}
    used: set = set()
    for p in players or []:
        pname = p.get("name", "")
        prof = p.get("attrs")
        if prof is None and pname:
            real, rp = find_profile(profile_db, pname)
            if rp is not None:
                prof = rp.get("attrs")
                pname = real
                if "role" not in p:
                    p = {**p, "role": rp.get("role")}
        if prof is None:
            continue
        want = p.get("role")
        want_i = ROLE_NAMES.index(want) if want in ROLE_NAMES else None
        slot, best = None, 1e9
        for i in range(11):
            if i in used:
                continue
            pen = 0.0 if (want_i is None or int(role[i]) == want_i) else 1.0
            if p.get("side") in ("L", "R"):
                pen += abs(anchor[i, 1] - (12 if p["side"] == "L" else 56)) / 68.0
            if pen < best:
                best, slot = pen, i
        if slot is None:
            continue
        used.add(slot)
        vec = np.array([prof[n] for n in ATTR_NAMES], dtype=np.float64) if isinstance(prof, dict) else np.asarray(prof, dtype=np.float64)
        att[slot] = np.clip(vec, 0.02, 0.98)
        names[slot] = pname
        named[slot] = True
    st = style or {}
    style_arr = np.array([st.get("press", 0.5), st.get("line", 0.5), st.get("direct", 0.5), st.get("tempo", 1.0)], dtype=np.float64)
    return TeamSpec(name, formation, role, anchor, att, names, style_arr, named)


def to_arrays(home: TeamSpec, away: TeamSpec):
    att = np.vstack([home.att, away.att]).astype(np.float64)
    role = np.concatenate([home.role, away.role]).astype(np.int64)
    anchor = np.vstack([home.anchor, away.anchor]).astype(np.float64)
    style = np.vstack([home.style, away.style]).astype(np.float64)
    return att, role, anchor, style
