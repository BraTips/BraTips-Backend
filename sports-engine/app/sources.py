"""Data sources.

History (for ratings):
  NBA  nba_api (stats.nba.com LeagueGameFinder)
  NFL  nfl_data_py.import_schedules (nflverse), falling back to the same nflverse CSV directly
  MLB  MLB StatsAPI schedule (official, free), falling back to pybaseball.schedule_and_record
  Any sport falls back to ESPN's public scoreboard history if its library is unavailable or blocked.

Upcoming games, live status, final scores and odds: ESPN public scoreboard (free, no key).
"""
from __future__ import annotations

import logging
from datetime import date, datetime, timedelta

import httpx
import pandas as pd

from .config import SPORTS, team_key

log = logging.getLogger("sports-engine")
ESPN = "https://site.api.espn.com/apis/site/v2/sports"
NFLVERSE_GAMES = "https://github.com/nflverse/nfldata/raw/master/data/games.csv"
COLUMNS = ["date", "season", "home", "away", "home_score", "away_score"]


def _get(url: str, params: dict | None = None, timeout: float = 25) -> dict:
    r = httpx.get(url, params=params, timeout=timeout, headers={"User-Agent": "BraTips/1.0"}, follow_redirects=True)
    r.raise_for_status()
    return r.json()


def season_for(sport: str, d: date) -> int:
    """Season label year: NBA/NFL seasons start in autumn and are named by their start year."""
    if sport == "nba":
        return d.year if d.month >= 10 else d.year - 1
    if sport == "nfl":
        return d.year if d.month >= 8 else d.year - 1
    if sport == "nhl":
        return d.year if d.month >= 9 else d.year - 1
    return d.year


# --------------------------------------------------------------------------- ESPN
def american_to_decimal(v) -> float | None:
    if v is None or v == "":
        return None
    s = str(v).strip()
    if s.upper() == "EVEN":
        return 2.0
    try:
        n = float(s)
    except ValueError:
        return None
    if n >= 100 or s.startswith("+"):
        return round(1 + n / 100, 3)
    if n <= -100:
        return round(1 + 100 / abs(n), 3)
    return n if 1 < n < 50 else None


def parse_odds(comp: dict) -> dict:
    o = (comp.get("odds") or [{}])[0] or {}
    home = o.get("homeTeamOdds") or {}
    away = o.get("awayTeamOdds") or {}
    out = {"provider": (o.get("provider") or {}).get("name"),
           "homeMoneyline": american_to_decimal(home.get("moneyLine") or (((o.get("moneyline") or {}).get("home") or {}).get("close") or {}).get("odds")),
           "awayMoneyline": american_to_decimal(away.get("moneyLine") or (((o.get("moneyline") or {}).get("away") or {}).get("close") or {}).get("odds"))}
    spread = o.get("spread")
    if spread is not None:
        try:
            mag = abs(float(spread))
            home_fav = home.get("favorite")
            if home_fav is None:
                home_fav = float(spread) < 0
            out["spreadHome"] = -mag if home_fav else mag
            out["spreadHomePrice"] = american_to_decimal(home.get("spreadOdds"))
            out["spreadAwayPrice"] = american_to_decimal(away.get("spreadOdds"))
        except (TypeError, ValueError):
            pass
    if o.get("overUnder"):
        try:
            out["total"] = float(o["overUnder"])
            out["overPrice"] = american_to_decimal(o.get("overOdds"))
            out["underPrice"] = american_to_decimal(o.get("underOdds"))
        except (TypeError, ValueError):
            pass
    return out


def espn_day_events(sport: str, day: date) -> list[dict]:
    """One day of ESPN scoreboard events. ESPN rejects date ranges, so every request is a single day.
    A failing day returns no events instead of failing the whole slate."""
    cfg = SPORTS[sport]
    try:
        data = _get(f"{ESPN}/{cfg.espn_path}/scoreboard", {"dates": f"{day:%Y%m%d}", "limit": 200})
    except Exception as e:  # noqa: BLE001
        log.warning("ESPN %s %s scoreboard failed: %s", sport, day, e)
        return []
    return data.get("events", [])


def espn_events(sport: str, start: date, end: date) -> list[dict]:
    cfg = SPORTS[sport]
    events, seen, day = [], set(), start
    while day <= end:
        for ev in espn_day_events(sport, day):
            if ev.get("id") not in seen:
                seen.add(ev.get("id"))
                events.append(ev)
        day += timedelta(days=1)
    games = []
    for ev in events:
        comp = (ev.get("competitions") or [{}])[0]
        teams = {c.get("homeAway"): c for c in comp.get("competitors", [])}
        if "home" not in teams or "away" not in teams:
            continue
        st = (comp.get("status") or ev.get("status") or {}).get("type") or {}
        state = st.get("state")
        status = "finished" if st.get("completed") else "live" if state == "in" else "postponed" if "POSTPONED" in str(st.get("name")) else "cancelled" if "CANCEL" in str(st.get("name")) else "scheduled"

        def side(c):
            t = c.get("team") or {}
            return {"id": f"espn:{t.get('id')}", "name": t.get("displayName"), "abbr": t.get("abbreviation"), "logo": t.get("logo"),
                    "key": team_key(sport, t.get("abbreviation"), t.get("displayName")), "score": float(c["score"]) if c.get("score") not in (None, "") else None}
        h, a = side(teams["home"]), side(teams["away"])
        games.append({"id": f"espn:{sport}:{ev.get('id')}", "sport": sport, "league": cfg.label, "kickoff": ev.get("date"), "status": status,
                      "season": (ev.get("season") or {}).get("year"), "home": h, "away": a, "odds": parse_odds(comp),
                      "venue": (comp.get("venue") or {}).get("fullName")})
    return games


def espn_history(sport: str, start: date, end: date) -> pd.DataFrame:
    rows, cur = [], start
    while cur <= end:
        to = min(end, cur + timedelta(days=27))
        try:
            for g in espn_events(sport, cur, to):
                if g["status"] == "finished" and g["home"]["score"] is not None:
                    d = datetime.fromisoformat(g["kickoff"].replace("Z", "+00:00")).date()
                    rows.append([d, season_for(sport, d), g["home"]["key"], g["away"]["key"], g["home"]["score"], g["away"]["score"]])
        except Exception as e:  # noqa: BLE001
            log.warning("ESPN history %s %s failed: %s", sport, cur, e)
        cur = to + timedelta(days=1)
    return pd.DataFrame(rows, columns=COLUMNS)


# --------------------------------------------------------------------------- NBA (nba_api)
def nba_history(seasons: list[int]) -> pd.DataFrame:
    from nba_api.stats.endpoints import leaguegamefinder
    frames = []
    for s in seasons:
        label = f"{s}-{(s + 1) % 100:02d}"
        for kind in ("Regular Season", "Playoffs"):
            df = leaguegamefinder.LeagueGameFinder(season_nullable=label, league_id_nullable="00", season_type_nullable=kind, timeout=30).get_data_frames()[0]
            if not df.empty:
                df["SEASON_START"] = s
                frames.append(df)
    if not frames:
        return pd.DataFrame(columns=COLUMNS)
    return nba_pairs(pd.concat(frames))


def nba_pairs(df: pd.DataFrame) -> pd.DataFrame:
    """LeagueGameFinder returns one row per team; 'vs.' in MATCHUP marks the home side."""
    home = df[df["MATCHUP"].str.contains(" vs. ", regex=False)]
    away = df[df["MATCHUP"].str.contains(" @ ", regex=False)]
    m = home.merge(away, on="GAME_ID", suffixes=("_h", "_a"))
    return pd.DataFrame({
        "date": pd.to_datetime(m["GAME_DATE_h"]).dt.date, "season": m["SEASON_START_h"],
        "home": m["TEAM_ABBREVIATION_h"].map(lambda x: team_key("nba", x)), "away": m["TEAM_ABBREVIATION_a"].map(lambda x: team_key("nba", x)),
        "home_score": m["PTS_h"].astype(float), "away_score": m["PTS_a"].astype(float)})


# --------------------------------------------------------------------------- NFL (nfl_data_py / nflverse)
def nfl_history(seasons: list[int]) -> pd.DataFrame:
    try:
        import nfl_data_py as nfl
        df = nfl.import_schedules(seasons)
    except Exception as e:  # noqa: BLE001 - library pins can clash; the CSV is the same nflverse data
        log.info("nfl_data_py unavailable (%s); reading nflverse games.csv directly", e)
        df = pd.read_csv(NFLVERSE_GAMES)
        df = df[df["season"].isin(seasons)]
    return nfl_frame(df)


def nfl_frame(df: pd.DataFrame) -> pd.DataFrame:
    df = df.dropna(subset=["home_score", "away_score"])
    return pd.DataFrame({
        "date": pd.to_datetime(df["gameday"]).dt.date, "season": df["season"],
        "home": df["home_team"].map(lambda x: team_key("nfl", x)), "away": df["away_team"].map(lambda x: team_key("nfl", x)),
        "home_score": df["home_score"].astype(float), "away_score": df["away_score"].astype(float)})


# --------------------------------------------------------------------------- MLB (StatsAPI / pybaseball)
def mlb_history(seasons: list[int]) -> pd.DataFrame:
    rows = []
    for s in seasons:
        try:
            data = _get("https://statsapi.mlb.com/api/v1/schedule", {"sportId": 1, "season": s, "gameType": "R,F,D,L,W", "fields": "dates,date,games,status,abstractGameState,teams,home,away,team,name,score"})
            for d in data.get("dates", []):
                for g in d.get("games", []):
                    if (g.get("status") or {}).get("abstractGameState") != "Final":
                        continue
                    h, a = g["teams"]["home"], g["teams"]["away"]
                    if h.get("score") is None or a.get("score") is None:
                        continue
                    rows.append([date.fromisoformat(d["date"]), s, team_key("mlb", name=h["team"]["name"]), team_key("mlb", name=a["team"]["name"]), float(h["score"]), float(a["score"])])
        except Exception as e:  # noqa: BLE001
            log.warning("MLB StatsAPI season %s failed (%s); trying pybaseball", s, e)
            rows.extend(_pybaseball_season(s))
    return pd.DataFrame(rows, columns=COLUMNS)


def _pybaseball_season(season: int) -> list[list]:
    from pybaseball import schedule_and_record
    from pybaseball.teamid_lookup import team_ids
    rows = []
    teams = team_ids(season)
    br_to_name = dict(zip(teams["teamIDBR"], teams["franchName"]))
    for _, t in teams.iterrows():
        try:
            df = schedule_and_record(season, t["teamIDBR"])
        except Exception:  # noqa: BLE001
            continue
        for r in df.itertuples():
            if getattr(r, "Home_Away", "") == "@" or pd.isna(getattr(r, "R", None)):
                continue  # keep each game once, from the home team's schedule
            rows.append([pd.to_datetime(f"{r.Date.split('(')[0].strip()} {season}", format="%A, %b %d %Y", errors="coerce").date(), season,
                         team_key("mlb", name=t.get("franchName")), team_key("mlb", name=br_to_name.get(str(r.Opp), str(r.Opp))), float(r.R), float(r.RA)])
    return rows


def load_history(sport: str, today: date | None = None) -> tuple[pd.DataFrame, str]:
    """Current and previous two seasons, from the sport's library, with ESPN as the fallback."""
    today = today or date.today()
    cur = season_for(sport, today)
    seasons = [cur - 2, cur - 1, cur]
    loaders = {"nba": (nba_history, "nba_api"), "nfl": (nfl_history, "nfl_data_py/nflverse"), "mlb": (mlb_history, "MLB StatsAPI/pybaseball")}
    if sport not in loaders:  # NHL: no stable free library, ESPN results are the history source
        return espn_history(sport, today - timedelta(days=420), today - timedelta(days=1)), "espn"
    fn, name = loaders[sport]
    try:
        df = fn(seasons)
        if len(df) >= 100:
            return df, name
        log.warning("%s returned only %d games; using ESPN history", name, len(df))
    except Exception as e:  # noqa: BLE001
        log.warning("%s history failed (%s); using ESPN history", name, e)
    return espn_history(sport, today - timedelta(days=550), today - timedelta(days=1)), "espn"
