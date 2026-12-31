"""One-on-one sports (tennis, MMA/UFC): ESPN parsing, Elo ratings and priced candidates.

ESPN shapes are written from the public site API and are NOT verified from this build environment (no network).
Every parser is defensive: an unexpected shape yields no games, never an error.
"""
from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from concurrent.futures import ThreadPoolExecutor

import pandas as pd

from . import sources
from .config import DUEL_SPORTS

CLAY = re.compile(r"roland garros|french open|monte[ -]?carlo|madrid|rome|italian open|barcelona|hamburg|bastad|gstaad|umag|kitzb|estoril|marrakech|houston|buenos aires|rio open|geneva|lyon|bucharest|munich|cordoba|santiago|parma|palermo|prague|rabat|strasbourg|charleston|bogot", re.I)
GRASS = re.compile(r"wimbledon|queen|halle|s-hertogenbosch|stuttgart|mallorca|eastbourne|newport|birmingham|nottingham|bad homburg|berlin", re.I)


def surface_for(tournament: str | None, sport: str) -> str:
    if sport != "tennis":
        return "all"
    t = tournament or ""
    return "clay" if CLAY.search(t) else "grass" if GRASS.search(t) else "hard"


def _state(comp: dict, ev: dict) -> str:
    st = ((comp.get("status") or ev.get("status") or {}).get("type")) or {}
    name = str(st.get("name") or "")
    if st.get("completed"):
        return "finished"
    if "POSTPONED" in name.upper():
        return "postponed"
    if "CANCEL" in name.upper() or "WALKOVER" in name.upper() and not st.get("completed"):
        return "cancelled"
    return "live" if st.get("state") == "in" else "scheduled"


def _fighter(c: dict, sport: str) -> dict | None:
    a = c.get("athlete") or {}
    name = a.get("displayName") or a.get("fullName") or (c.get("team") or {}).get("displayName")
    if not name:
        return None
    pid = str(c.get("id") or a.get("id") or re.sub(r"[^a-z0-9]+", "-", name.lower()))
    head = a.get("headshot")
    flag = (a.get("flag") or {}).get("href") or (head.get("href") if isinstance(head, dict) else head)
    return {"id": f"espn:{pid}", "key": f"{sport}:{pid}", "name": name, "abbr": a.get("shortName") or name.split(" ")[-1][:3].upper(), "logo": flag if isinstance(flag, str) else None,
            "winner": c.get("winner"), "score": c.get("score"), "linescores": c.get("linescores") or []}


def _sets_won(me: dict, other: dict) -> float | None:
    mine, theirs = me.get("linescores") or [], other.get("linescores") or []
    n = min(len(mine), len(theirs))
    if not n:
        return None
    try:
        return float(sum(1 for i in range(n) if float(mine[i].get("value", 0)) > float(theirs[i].get("value", 0))))
    except (TypeError, ValueError, AttributeError):
        return None


def parse_event(ev: dict, sport: str, league_label: str) -> list[dict]:
    """Turns one ESPN event (a tournament or a fight card) into game dicts, one per match/fight."""
    comps: list[tuple[dict, str | None]] = []
    for g in ev.get("groupings") or []:
        slug = str((g.get("grouping") or {}).get("slug") or "")
        if sport == "tennis" and slug and "singles" not in slug:
            continue  # skip doubles
        comps += [(c, (g.get("grouping") or {}).get("displayName")) for c in g.get("competitions") or []]
    comps += [(c, None) for c in ev.get("competitions") or []]
    out = []
    for comp, _grp in comps:
        cs = sorted([c for c in comp.get("competitors") or [] if c.get("athlete") or c.get("team")], key=lambda c: c.get("order", 99))
        if len(cs) != 2:
            continue
        a, b = _fighter(cs[0], sport), _fighter(cs[1], sport)
        if not a or not b:
            continue
        status = _state(comp, ev)
        for me, other in ((a, b), (b, a)):
            if sport == "tennis":
                s = _sets_won(me, other)
                me["score"] = s if s is not None else (1.0 if me["winner"] else 0.0 if other["winner"] else None)
            else:
                me["score"] = 1.0 if me["winner"] else 0.0 if other["winner"] else None
        if status == "finished" and (a["score"] is None or b["score"] is None):
            status = "cancelled"
        tournament = ev.get("name") or ev.get("shortName")
        gid = comp.get("id") or ev.get("id")
        out.append({"id": f"espn:{sport}:{gid}", "sport": sport, "league": f"{league_label}", "kickoff": comp.get("date") or comp.get("startDate") or ev.get("date"),
                    "status": status, "season": None, "tournament": tournament, "surface": surface_for(tournament, sport),
                    "home": {k: a[k] for k in ("id", "key", "name", "abbr", "logo", "score")}, "away": {k: b[k] for k in ("id", "key", "name", "abbr", "logo", "score")},
                    "odds": sources.parse_odds(comp), "venue": tournament})
    return out


def _day_games(sport: str, day: date) -> list[dict]:
    cfg = DUEL_SPORTS[sport]
    out = []
    for path, label in cfg.espn_paths:
        try:
            data = sources._get(f"{sources.ESPN}/{path}/scoreboard", {"dates": f"{day:%Y%m%d}", "limit": 300})
        except Exception:  # noqa: BLE001
            continue
        for ev in data.get("events", []) or []:
            out += parse_event(ev, sport, label)
    return out


def _days(start: date, end: date) -> list[date]:
    return [start + timedelta(days=i) for i in range((end - start).days + 1)]


def fetch_games(sport: str, start: date, end: date) -> list[dict]:
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(lambda d: _day_games(sport, d), _days(start, end)))
    seen, games = set(), []
    for batch in results:
        for g in batch:
            if g["id"] not in seen:
                seen.add(g["id"]); games.append(g)
    return games


def _day_results(sport: str, day: date) -> list[tuple]:
    """Only what the ratings need: (id, date, winner, loser, surface)."""
    rows = []
    for g in _day_games(sport, day):
        hs, as_ = g["home"]["score"], g["away"]["score"]
        if g["status"] != "finished" or hs is None or as_ is None or hs == as_:
            continue
        w, l = (g["home"]["key"], g["away"]["key"]) if hs > as_ else (g["away"]["key"], g["home"]["key"])
        rows.append((g["id"], datetime.fromisoformat(str(g["kickoff"]).replace("Z", "+00:00")).date(), sys.intern(str(w)), sys.intern(str(l)), g["surface"]))
    return rows


def load_history(sport: str, today: date | None = None) -> tuple[pd.DataFrame, str]:
    """Each day's full ESPN reply is dropped as soon as its results are read; keeping a year of them used hundreds of MB."""
    today = today or date.today()
    cfg = DUEL_SPORTS[sport]
    seen, rows = set(), []
    with ThreadPoolExecutor(max_workers=3) as ex:
        for batch in ex.map(lambda d: _day_results(sport, d), _days(today - timedelta(days=cfg.history_days), today - timedelta(days=1))):
            for gid, *row in batch:
                if gid not in seen:
                    seen.add(gid); rows.append(row)
    return pd.DataFrame(rows, columns=["date", "winner", "loser", "surface"]).sort_values("date"), "espn"


def elo_p(diff: float) -> float:
    return 1.0 / (1.0 + 10 ** (-diff / 400.0))


@dataclass
class DuelRatings:
    sport: str
    k: float
    overall: dict = field(default_factory=dict)
    surface: dict = field(default_factory=dict)
    games: dict = field(default_factory=dict)
    form: dict = field(default_factory=dict)
    history_games: int = 0
    source: str = ""
    trained_on: int = 0

    def rating(self, p: str, surf: str) -> float:
        base = self.overall.get(p, 1500.0)
        if surf == "all":
            return base
        return 0.5 * base + 0.5 * self.surface.get((p, surf), base)

    def project(self, home: str, away: str, surf: str = "all") -> dict:
        rh, ra = self.rating(home, surf), self.rating(away, surf)
        # Few matches means the rating is uncertain: pull the probability toward 50%.
        n = min(self.games.get(home, 0), self.games.get(away, 0))
        shrink = min(1.0, 0.45 + n / 14)
        p = 0.5 + (elo_p(rh - ra) - 0.5) * shrink
        return {"eloHome": round(rh, 1), "eloAway": round(ra, 1), "eloDiff": round(rh - ra, 1), "projMargin": 0.0, "projTotal": 0.0, "eloMargin": 0.0,
                "pElo": round(p, 4), "pScoring": round(p, 4), "homeWinProb": round(min(max(p, 0.02), 0.98), 4), "surface": surf,
                "formHome": self.form.get(home, [])[-5:], "formAway": self.form.get(away, [])[-5:],
                "gamesHome": self.games.get(home, 0), "gamesAway": self.games.get(away, 0)}


def build_ratings(sport: str, history: pd.DataFrame, source: str = "") -> DuelRatings:
    cfg = DUEL_SPORTS[sport]
    r = DuelRatings(sport=sport, k=cfg.k, source=source)
    for row in history.itertuples():
        w, l, s = row.winner, row.loser, row.surface
        pw, pl = r.overall.get(w, 1500.0), r.overall.get(l, 1500.0)
        d = cfg.k * (1 - elo_p(pw - pl))
        r.overall[w], r.overall[l] = pw + d, pl - d
        if s != "all":
            sw, sl = r.surface.get((w, s), r.overall[w] - d), r.surface.get((l, s), r.overall[l] + d)
            ds = cfg.k * (1 - elo_p(sw - sl))
            r.surface[(w, s)], r.surface[(l, s)] = sw + ds, sl - ds
        for p, res in ((w, "W"), (l, "L")):
            r.games[p] = r.games.get(p, 0) + 1
            r.form.setdefault(p, []).append(res)
    r.history_games = len(history)
    return r


def _devig(a, b):
    if not a or not b:
        return (1 / a if a else None, 1 / b if b else None)
    ia, ib = 1 / a, 1 / b
    s = ia + ib
    return ia / s, ib / s


def candidates(sport: str, proj: dict, odds: dict, home_name: str, away_name: str) -> list[dict]:
    """Match/fight winner only. Without bookmaker prices the odds are the model's fair price, so no 'value' is claimed."""
    ph = proj["homeWinProb"]
    ih, ia = _devig(odds.get("homeMoneyline"), odds.get("awayMoneyline"))
    weight = min(1.0, min(proj["gamesHome"], proj["gamesAway"]) / 8)
    out = []
    for key, name, side, p_model, price, implied in (("ml_home", home_name, "home", ph, odds.get("homeMoneyline"), ih), ("ml_away", away_name, "away", 1 - ph, odds.get("awayMoneyline"), ia)):
        source = "bookmaker" if price else "model-fair"
        p = 0.8 * p_model + 0.2 * implied if (price and implied) else p_model
        p = min(max(p, 0.02), 0.98)
        o = price or round(min(max(0.95 / max(p, 0.02), 1.05), 40.0), 2)
        out.append({"key": key, "market": f"{name} to win", "meta": {"type": "ml", "side": side}, "odds": round(o, 3), "oddsSource": source, "probability": round(p, 4),
                    "modelProbability": round(p_model, 4), "implied": round(1 / o, 4), "value": round(p * o - 1, 4) if source == "bookmaker" else 0.0,
                    "modelAgreement": round(0.7 * (0.5 + 0.5 * weight), 3)})
    return out
