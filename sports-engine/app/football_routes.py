"""HTTP API for the footsim football match simulator. Mounted by main.py under /v1/football."""
from __future__ import annotations

import os
import threading
import time

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from .footsim import READY
from .footsim.constants import FORMATIONS, ROLE_NAMES

# On by itself once the build has compiled it (python -m app.build_sim). FOOTBALL_SIM_ENABLED=on/off overrides that;
# "on" without the build step compiles at start-up, which needs at least 1 GB of memory.
_setting = os.getenv("FOOTBALL_SIM_ENABLED", "auto").strip().lower()
ENABLED = READY.exists() if _setting in ("", "auto") else _setting in ("on", "1", "true", "yes")

_warm = {"done": False, "seconds": None}
_calib_cache: dict = {}


def warm_up():
    """Compile (or load from the numba cache) the simulation kernel so the first real request is fast."""
    if _warm["done"]:
        return
    from .footsim import simulate as SIM
    t = time.time()
    SIM.simulate({"name": "A"}, {"name": "B"}, n=100, seed=1)
    _warm["done"] = True
    _warm["seconds"] = round(time.time() - t, 1)


class PlayerIn(BaseModel):
    name: str = ""
    role: str | None = Field(default=None, description="GK CB FB DM CM AM WG ST")
    side: str | None = Field(default=None, description="L or R, helps place wide players")
    attrs: dict[str, float] | None = Field(default=None, description="Optional manual attributes 0..1 (pace, dribbling, passing, vision, finishing, tackling, interception, physical, stamina, goalkeeping, offball, aggression, control)")


class TeamIn(BaseModel):
    name: str = "Team"
    formation: str = "4-3-3"
    attack: float = Field(default=1.0, ge=0.2, le=3.0, description="Goals scored vs league average (1 = average)")
    defence: float = Field(default=1.0, ge=0.2, le=3.0, description="Goals conceded vs league average (below 1 = stronger defence)")
    attQ: float | None = Field(default=None, ge=-4, le=4)
    defQ: float | None = Field(default=None, ge=-4, le=4)
    style: dict[str, float] | None = Field(default=None, description="press, line, direct (0..1) and tempo (0.7..1.3)")
    players: list[PlayerIn] | None = None


class SimRequest(BaseModel):
    home: TeamIn
    away: TeamIn
    n: int = Field(default=2000, ge=100, le=20000)
    seed: int | None = None
    homeShare: float | None = Field(default=None, ge=0.4, le=0.7, description="League share of goals scored by home teams; sets home advantage")
    hfa: float | None = Field(default=None, ge=0.0, le=0.08)
    leagueGoals: float | None = Field(default=1.35, ge=0.6, le=2.6, description="Average goals per team per match in this league; sets the absolute goal level")


class ReplayRequest(BaseModel):
    home: TeamIn
    away: TeamIn
    seed: int = 1
    frames: bool = True


def make_router(auth) -> APIRouter:
    r = APIRouter(prefix="/v1/football", dependencies=[Depends(auth)])

    def simulator():
        if not ENABLED:
            raise HTTPException(status_code=503, detail="The football simulator is off. Add 'python -m app.build_sim' to the build command and redeploy.")
        from .footsim import simulate as SIM
        return SIM

    @r.post("/simulate")
    def simulate(req: SimRequest):
        SIM = simulator()
        try:
            return SIM.simulate(req.home.model_dump(), req.away.model_dump(), n=req.n, seed=req.seed, hfa=req.hfa, home_share=req.homeShare, league_goals=req.leagueGoals)
        except Exception as e:  # surface bad input as 422 instead of a bare 500
            raise HTTPException(status_code=422, detail=f"simulation failed: {e}")

    @r.post("/replay")
    def replay(req: ReplayRequest):
        SIM = simulator()
        return SIM.replay(req.home.model_dump(), req.away.model_dump(), seed=req.seed, with_frames=req.frames)

    @r.get("/players")
    def players(q: str = Query(default="", max_length=60), limit: int = Query(default=20, ge=1, le=100)):
        db = simulator()._profiles()
        ql = q.strip().lower()
        hits = [{"name": n, **p} for n, p in db.items() if not ql or ql in n.lower()]
        hits.sort(key=lambda x: -x.get("minutes", 0))
        return {"count": len(hits), "players": hits[:limit]}

    @r.get("/formations")
    def formations():
        return {"formations": list(FORMATIONS), "roles": ROLE_NAMES}

    @r.get("/calibration")
    def calibration(refresh: bool = False):
        """How closely a league-average match in the simulator reproduces real match statistics (StatsBomb)."""
        SIM = simulator()
        from .footsim import calibrate as CAL
        if refresh or "v" not in _calib_cache:
            target = CAL.load_targets()
            sim = CAL.summarize(CAL.league_matchup(120, SIM._params(), 99))
            _calib_cache["v"] = {"targetSource": "StatsBomb open data, Premier League 2015/16 sample", "loss": CAL.loss(sim, target),
                                 "stats": {k: {"sim": round(float(sim[k]), 3), "real": round(float(target[k]), 3)} for k in CAL.WEIGHTS}}
        return _calib_cache["v"]

    @r.get("/status")
    def status():
        return {"engine": "footsim-1", "enabled": ENABLED, "warm": _warm, "playerProfiles": len(simulator()._profiles()) if ENABLED else 0, "formations": list(FORMATIONS)}

    return r


def start_warmup_thread():
    if ENABLED:
        threading.Thread(target=warm_up, daemon=True).start()
