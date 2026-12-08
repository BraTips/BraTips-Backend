"""BraTips sports engine: NBA / NFL / MLB / NHL ratings and priced candidate selections.

The Node backend calls this service, sends the candidates to the AI for the final decision,
stores the picks and settles them. Run: uvicorn app.main:app --port 8000
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
import os
import threading
import time
from datetime import date, timedelta

from fastapi import Depends, FastAPI, Header, HTTPException, Query

from . import sources
from .config import SPORTS
from .model import Ratings, build_ratings, candidates
from .football_routes import make_router as football_router, start_warmup_thread

logging.basicConfig(level=logging.INFO)
@asynccontextmanager
async def lifespan(_app):
    start_warmup_thread()  # compile / load the footsim kernel in the background
    yield


app = FastAPI(title="BraTips sports engine", version="1.1", lifespan=lifespan)

REFRESH_SECONDS = int(os.getenv("RATINGS_REFRESH_SECONDS", str(6 * 3600)))
TOKEN = os.getenv("SPORTS_ENGINE_TOKEN", "")
_cache: dict[str, tuple[float, Ratings]] = {}
_locks = {s: threading.Lock() for s in SPORTS}


def auth(x_engine_token: str | None = Header(default=None)):
    if TOKEN and x_engine_token != TOKEN:
        raise HTTPException(status_code=401, detail="Invalid engine token")


app.include_router(football_router(auth))


def sport_cfg(sport: str):
    cfg = SPORTS.get(sport.lower())
    if not cfg:
        raise HTTPException(status_code=404, detail=f"Unknown sport '{sport}'. Use one of {list(SPORTS)}")
    return cfg


def ratings_for(sport: str, force: bool = False) -> Ratings:
    hit = _cache.get(sport)
    if hit and not force and time.time() - hit[0] < REFRESH_SECONDS:
        return hit[1]
    with _locks[sport]:
        hit = _cache.get(sport)
        if hit and not force and time.time() - hit[0] < REFRESH_SECONDS:
            return hit[1]
        history, source = sources.load_history(sport)
        r = build_ratings(SPORTS[sport], history, source)
        _cache[sport] = (time.time(), r)
        logging.info("%s ratings built from %s: %d games, calibrated on %d", sport, source, r.history_games, r.trained_on)
        return r


@app.get("/health")
def health():
    return {"ok": True, "sports": list(SPORTS), "cached": {s: {"games": r.history_games, "source": r.source, "builtAt": t} for s, (t, r) in _cache.items()}}


@app.get("/v1/{sport}/slate", dependencies=[Depends(auth)])
def slate(sport: str, start: date | None = None, days: int = Query(default=1, ge=1, le=14)):
    cfg = sport_cfg(sport)
    start = start or date.today()
    games = sources.espn_events(cfg.key, start, start + timedelta(days=days - 1))
    r = ratings_for(cfg.key)
    out = []
    for g in games:
        item = dict(g)
        if g["status"] == "scheduled":
            proj = r.project(g["home"]["key"], g["away"]["key"])
            item["model"] = proj
            item["candidates"] = candidates(cfg, proj, g["odds"], g["home"]["name"], g["away"]["name"])
        out.append(item)
    return {"sport": cfg.key, "league": cfg.label, "ratingsSource": r.source, "historyGames": r.history_games, "calibratedOn": r.trained_on, "games": out}


@app.get("/v1/{sport}/ratings", dependencies=[Depends(auth)])
def ratings(sport: str, refresh: bool = False):
    cfg = sport_cfg(sport)
    r = ratings_for(cfg.key, force=refresh)
    top = sorted(r.elo.items(), key=lambda x: -x[1])
    return {"sport": cfg.key, "source": r.source, "historyGames": r.history_games, "calibratedOn": r.trained_on,
            "teams": [{"team": t, "elo": round(e, 1), "offense": round(r.off.get(t, 0), 2), "defense": round(r.dfn.get(t, 0), 2), "form": r.form.get(t, [])[-5:]} for t, e in top]}
