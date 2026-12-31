"""The engine must fit a 512 MB server, so heavy libraries may only load when they are really needed."""
import subprocess
import sys
from datetime import date

from app import duel, sources
from app.model import norm_cdf


def test_startup_does_not_load_the_simulator_or_scipy():
    code = "import sys, app.main; app.main.start_warmup_thread(); print([m for m in ('numba','scipy','sklearn') if m in sys.modules])"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True, env={"PATH": "/usr/bin", "FOOTBALL_SIM_ENABLED": "off", "PYTHONPATH": ":".join(p for p in sys.path if p)})
    assert out.stdout.strip() == "[]"


def test_norm_cdf_matches_scipy():
    from scipy.stats import norm
    for x in (-6, -2.3, -0.5, 0, 0.1, 1.7, 5):
        assert abs(norm_cdf(x) - float(norm.cdf(x))) < 1e-12


def test_simulator_routes_answer_503_when_off(monkeypatch):
    from app import football_routes
    monkeypatch.setattr(football_routes, "ENABLED", False)
    from fastapi.testclient import TestClient
    from app.main import app
    c = TestClient(app)
    assert c.post("/v1/football/simulate", json={"home": {}, "away": {}}).status_code == 503
    assert c.get("/v1/football/status").json()["enabled"] is False


def test_history_counts_each_match_once(monkeypatch):
    side = lambda n, w: {"order": n, "winner": w, "athlete": {"id": str(n), "displayName": f"Fighter {n}"}, "id": str(n)}
    st = {"type": {"state": "post", "completed": True, "name": "STATUS_FINAL"}}
    event = {"id": "e", "date": "2026-12-01T12:00Z", "name": "Card", "competitions": [{"id": "1", "date": "2026-12-01T12:00Z", "competitors": [side(1, False), side(2, True)], "status": st}]}
    monkeypatch.setattr(sources, "_get", lambda *a, **k: {"events": [event]})
    df, source = duel.load_history("mma", date(2026, 12, 31))
    assert source == "espn" and len(df) == 1 and df.iloc[0]["winner"] != df.iloc[0]["loser"]
    assert len(duel.fetch_games("mma", date(2026, 12, 1), date(2026, 12, 3))) == 1
