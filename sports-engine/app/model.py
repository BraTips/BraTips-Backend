"""Rating models for NBA / NFL / MLB.

1. Elo with margin-of-victory multiplier and season regression (FiveThirtyEight method).
2. A scoring model: exponentially weighted offence/defence averages give projected scores,
   then normal distributions give win, spread and total probabilities.
3. A logistic-regression calibration fitted walk-forward on past games (the machine-learning
   step used by projects like kyleskom/NBA-Machine-Learning-Sports-Betting and
   georgedouzas/sports-betting), blended with the raw probability.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from .config import SportConfig


def norm_cdf(x: float) -> float:
    """Standard normal CDF. Same values as scipy.stats.norm.cdf without loading scipy (about 50 MB)."""
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def elo_prob(diff: float) -> float:
    return 1.0 / (1.0 + 10 ** (-diff / 400.0))


def mov_multiplier(sport: str, margin: float, winner_diff: float) -> float:
    m = abs(margin)
    if sport == "nba":
        return ((m + 3) ** 0.8) / (7.5 + 0.006 * winner_diff)
    return math.log(m + 1) * (2.2 / (winner_diff * 0.001 + 2.2))


@dataclass
class Ratings:
    cfg: SportConfig
    elo: dict[str, float] = field(default_factory=dict)
    off: dict[str, float] = field(default_factory=dict)
    dfn: dict[str, float] = field(default_factory=dict)
    form: dict[str, list[str]] = field(default_factory=dict)
    games: dict[str, int] = field(default_factory=dict)
    league_avg: float = 0.0
    calibrator: object | None = None
    trained_on: int = 0
    history_games: int = 0
    source: str = ""

    def team_elo(self, t: str) -> float:
        return self.elo.get(t, 1500.0)

    def project(self, home: str, away: str) -> dict:
        c = self.cfg
        avg = self.league_avg or 1.0
        oh, dh = self.off.get(home, avg), self.dfn.get(home, avg)
        oa, da = self.off.get(away, avg), self.dfn.get(away, avg)
        proj_home = (oh + da) / 2 + c.hca_pts / 2
        proj_away = (oa + dh) / 2 - c.hca_pts / 2
        diff = self.team_elo(home) + c.hca_elo - self.team_elo(away)
        margin = proj_home - proj_away
        p_elo = elo_prob(diff)
        p_pts = float(norm_cdf(margin / c.margin_sd))
        raw = 0.5 * p_elo + 0.5 * p_pts
        p = raw
        if self.calibrator is not None:
            cal = float(self.calibrator.predict_proba(np.array([[diff / 100.0, margin / c.margin_sd]]))[0, 1])
            p = 0.5 * raw + 0.5 * cal
        return {
            "eloHome": round(self.team_elo(home), 1), "eloAway": round(self.team_elo(away), 1), "eloDiff": round(diff, 1),
            "projHome": round(proj_home, 2), "projAway": round(proj_away, 2), "projMargin": round(margin, 2), "projTotal": round(proj_home + proj_away, 2),
            "eloMargin": round(diff / c.elo_per_point, 2),
            "pElo": round(p_elo, 4), "pScoring": round(p_pts, 4), "homeWinProb": round(min(max(p, 0.01), 0.99), 4),
            "formHome": self.form.get(home, [])[-5:], "formAway": self.form.get(away, [])[-5:],
            "gamesHome": self.games.get(home, 0), "gamesAway": self.games.get(away, 0),
        }


def build_ratings(cfg: SportConfig, history: pd.DataFrame, source: str = "") -> Ratings:
    """history columns: date, season, home, away, home_score, away_score (finished games only)."""
    r = Ratings(cfg=cfg, source=source)
    if history is None or history.empty:
        return r
    h = history.dropna(subset=["home_score", "away_score"]).sort_values("date")
    r.league_avg = float((h["home_score"].mean() + h["away_score"].mean()) / 2)
    alpha = 1 - 0.5 ** (1 / cfg.halflife)
    feats, outcomes = [], []
    season = None
    for row in h.itertuples(index=False):
        if season is not None and row.season != season:
            mean = float(np.mean(list(r.elo.values()))) if r.elo else 1500.0
            r.elo = {t: mean + (e - mean) * (1 - cfg.regress) for t, e in r.elo.items()}
        season = row.season
        home, away = row.home, row.away
        hs, as_ = float(row.home_score), float(row.away_score)
        if r.games.get(home, 0) >= 3 and r.games.get(away, 0) >= 3 and hs != as_:
            # Features use only information known before kick-off (walk-forward, no leakage).
            pre = r.project(home, away)
            feats.append([pre["eloDiff"] / 100.0, pre["projMargin"] / cfg.margin_sd])
            outcomes.append(1 if hs > as_ else 0)
        # Elo update
        eh, ea = r.team_elo(home), r.team_elo(away)
        diff = eh + cfg.hca_elo - ea
        expected = elo_prob(diff)
        actual = 1.0 if hs > as_ else 0.0 if hs < as_ else 0.5
        winner_diff = diff if hs > as_ else -diff
        mult = mov_multiplier(cfg.key, hs - as_, winner_diff) if hs != as_ else 1.0
        delta = cfg.k * mult * (actual - expected)
        r.elo[home], r.elo[away] = eh + delta, ea - delta
        # Scoring form
        for team, scored, allowed in ((home, hs, as_), (away, as_, hs)):
            r.off[team] = (1 - alpha) * r.off.get(team, r.league_avg) + alpha * scored
            r.dfn[team] = (1 - alpha) * r.dfn.get(team, r.league_avg) + alpha * allowed
            r.games[team] = r.games.get(team, 0) + 1
        r.form.setdefault(home, []).append("W" if hs > as_ else "L" if hs < as_ else "D")
        r.form.setdefault(away, []).append("W" if as_ > hs else "L" if as_ < hs else "D")
    r.history_games = len(h)
    if len(outcomes) >= 300 and 0 < sum(outcomes) < len(outcomes):
        from sklearn.linear_model import LogisticRegression
        model = LogisticRegression(C=1.0)
        model.fit(np.array(feats), np.array(outcomes))
        r.calibrator, r.trained_on = model, len(outcomes)
    return r


def _devig(a: float | None, b: float | None) -> tuple[float | None, float | None]:
    if not a or not b:
        return (1 / a if a else None, 1 / b if b else None)
    ia, ib = 1 / a, 1 / b
    s = ia + ib
    return ia / s, ib / s


def _fair(p: float) -> float:
    return round(min(max(0.95 / max(p, 0.02), 1.05), 40.0), 2)


def candidates(cfg: SportConfig, proj: dict, odds: dict, home_name: str, away_name: str) -> list[dict]:
    """Priced selections for moneyline, spread and total."""
    out = []
    data_weight = min(1.0, (proj["gamesHome"] + proj["gamesAway"]) / 20)
    agreement_ml = max(0.0, 1 - abs(proj["pElo"] - proj["pScoring"]) * 2)

    def add(key, market, meta, p_model, price, implied, agreement):
        source = "bookmaker" if price else "model-fair"
        p = 0.85 * p_model + 0.15 * implied if (price and implied) else p_model
        p = min(max(p, 0.02), 0.98)
        o = price or _fair(p)
        out.append({"key": key, "market": market, "meta": meta, "odds": round(o, 3), "oddsSource": source,
                    "probability": round(p, 4), "modelProbability": round(p_model, 4), "implied": round(1 / o, 4),
                    "value": round(p * o - 1, 4) if source == "bookmaker" else 0.0, "modelAgreement": round(agreement * (0.6 + 0.4 * data_weight), 3)})

    ph = proj["homeWinProb"]
    ih, ia = _devig(odds.get("homeMoneyline"), odds.get("awayMoneyline"))
    add("ml_home", f"{home_name} Moneyline", {"type": "ml", "side": "home"}, ph, odds.get("homeMoneyline"), ih, agreement_ml)
    add("ml_away", f"{away_name} Moneyline", {"type": "ml", "side": "away"}, 1 - ph, odds.get("awayMoneyline"), ia, agreement_ml)

    line = odds.get("spreadHome")
    if line is not None:
        margin = proj["projMargin"]
        p_home = float(1 - norm_cdf((-line - margin) / cfg.margin_sd))
        p_home_elo = float(1 - norm_cdf((-line - proj["eloMargin"]) / cfg.margin_sd))
        agree = max(0.0, 1 - abs(p_home - p_home_elo) * 2)
        # A missing price stays missing: add() then labels the pick model-fair instead of inventing bookmaker odds.
        sh, sa = odds.get("spreadHomePrice"), odds.get("spreadAwayPrice")
        i1, i2 = _devig(sh, sa)
        add("spread_home", f"{home_name} {line:+g}", {"type": "spread", "side": "home", "line": line}, p_home, sh, i1, agree)
        add("spread_away", f"{away_name} {-line:+g}", {"type": "spread", "side": "away", "line": -line}, 1 - p_home, sa, i2, agree)

    total = odds.get("total")
    if total:
        p_over = float(1 - norm_cdf((total - proj["projTotal"]) / cfg.total_sd))
        op, up = odds.get("overPrice"), odds.get("underPrice")
        i1, i2 = _devig(op, up)
        add("over", f"Over {total:g} {cfg.unit}", {"type": "total", "side": "over", "line": total}, p_over, op, i1, 0.7)
        add("under", f"Under {total:g} {cfg.unit}", {"type": "total", "side": "under", "line": total}, 1 - p_over, up, i2, 0.7)
    return out
