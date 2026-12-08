"""Per-sport model settings. Elo constants follow FiveThirtyEight's published methodology
(fivethirtyeight/data: nba-elo, nfl-elo, mlb-elo)."""
from dataclasses import dataclass


@dataclass(frozen=True)
class SportConfig:
    key: str
    label: str
    espn_path: str
    k: float              # Elo K-factor
    hca_elo: float        # home advantage in Elo points
    regress: float        # share of rating pulled back to the mean between seasons
    margin_sd: float      # std-dev of final margin around the projection
    total_sd: float       # std-dev of combined score around the projection
    hca_pts: float        # home advantage in points/runs for the scoring model
    halflife: float       # games for the scoring form average to halve its weight
    unit: str             # "Points" or "Runs"
    elo_per_point: float  # Elo difference worth one point of margin


SPORTS: dict[str, SportConfig] = {
    "nba": SportConfig("nba", "NBA", "basketball/nba", k=20, hca_elo=100, regress=0.25, margin_sd=12.5, total_sd=18.0, hca_pts=2.5, halflife=12, unit="Points", elo_per_point=28),
    "nfl": SportConfig("nfl", "NFL", "football/nfl", k=20, hca_elo=48, regress=1 / 3, margin_sd=13.5, total_sd=10.5, hca_pts=1.5, halflife=6, unit="Points", elo_per_point=25),
    "nhl": SportConfig("nhl", "NHL", "hockey/nhl", k=6, hca_elo=50, regress=1 / 3, margin_sd=2.35, total_sd=2.35, hca_pts=0.2, halflife=20, unit="Goals", elo_per_point=130),
    "mlb": SportConfig("mlb", "MLB", "baseball/mlb", k=4, hca_elo=24, regress=1 / 3, margin_sd=4.3, total_sd=4.4, hca_pts=0.15, halflife=25, unit="Runs", elo_per_point=90),
}

@dataclass(frozen=True)
class DuelConfig:
    """One-on-one sports: Elo ratings from ESPN results."""
    key: str
    label: str
    espn_paths: tuple  # (espn path, league label)
    k: float
    history_days: int


DUEL_SPORTS: dict[str, DuelConfig] = {
    "tennis": DuelConfig("tennis", "Tennis", (("tennis/atp", "ATP"), ("tennis/wta", "WTA")), k=28, history_days=400),
    "mma": DuelConfig("mma", "UFC", (("mma/ufc", "UFC"),), k=36, history_days=1100),
}

# Library abbreviations -> ESPN abbreviations, so history and the ESPN schedule refer to the same team.
NBA_ALIASES = {"GSW": "GS", "NOP": "NO", "NYK": "NY", "SAS": "SA", "UTA": "UTAH", "WAS": "WSH", "PHO": "PHX", "BRK": "BKN", "CHO": "CHA"}
NHL_ALIASES: dict[str, str] = {}  # history and schedule both come from ESPN, so abbreviations already match
NFL_ALIASES = {"LA": "LAR", "WAS": "WSH", "OAK": "LV", "SD": "LAC", "STL": "LAR"}
MLB_ALIASES = {"oakland athletics": "athletics", "cleveland indians": "cleveland guardians", "florida marlins": "miami marlins", "los angeles angels of anaheim": "los angeles angels"}


def team_key(sport: str, abbr: str | None = None, name: str | None = None) -> str:
    """Canonical team key: ESPN abbreviation for NBA/NFL, normalised full name for MLB."""
    if sport == "mlb":
        n = (name or "").strip().lower()
        return MLB_ALIASES.get(n, n)
    a = (abbr or "").strip().upper()
    aliases = NBA_ALIASES if sport == "nba" else NHL_ALIASES if sport == "nhl" else NFL_ALIASES
    return aliases.get(a, a)
