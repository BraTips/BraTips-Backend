"""Shared constants for the BraTips football simulator (footsim).

Pitch is 105 x 68 m. Coordinates inside the engine are absolute: the home team (index 0) attacks
towards x = 105, the away team (index 1) towards x = 0. Formation anchors are stored in each team's
attacking frame (x measured from its own goal line) and mirrored for the away side.
"""
import numpy as np

PITCH_L, PITCH_W, GOAL_W = 105.0, 68.0, 7.32

PACE, DRIB, PASS, VIS, SHOOT, DEF, INTR, PHYS, STAM, GK, OFFB, AGG, CTRL = range(13)
NATTR = 13
ATTR_NAMES = ["pace", "dribbling", "passing", "vision", "finishing", "tackling", "interception",
              "physical", "stamina", "goalkeeping", "offball", "aggression", "control"]

R_GK, R_CB, R_FB, R_DM, R_CM, R_AM, R_WG, R_ST = range(8)
ROLE_NAMES = ["GK", "CB", "FB", "DM", "CM", "AM", "WG", "ST"]

ROLE_PRIOR = np.array([
    [0.45, 0.25, 0.50, 0.35, 0.10, 0.15, 0.45, 0.50, 0.50, 0.50, 0.10, 0.30, 0.45],  # GK
    [0.45, 0.30, 0.50, 0.40, 0.20, 0.70, 0.65, 0.70, 0.50, 0.05, 0.25, 0.55, 0.45],  # CB
    [0.60, 0.50, 0.52, 0.48, 0.25, 0.58, 0.55, 0.50, 0.60, 0.05, 0.50, 0.45, 0.50],  # FB
    [0.45, 0.45, 0.60, 0.55, 0.30, 0.65, 0.65, 0.60, 0.55, 0.05, 0.35, 0.55, 0.55],  # DM
    [0.50, 0.55, 0.60, 0.58, 0.40, 0.50, 0.50, 0.50, 0.55, 0.05, 0.50, 0.45, 0.58],  # CM
    [0.52, 0.65, 0.62, 0.68, 0.55, 0.35, 0.40, 0.40, 0.50, 0.05, 0.65, 0.35, 0.65],  # AM
    [0.65, 0.70, 0.52, 0.58, 0.55, 0.30, 0.35, 0.40, 0.55, 0.05, 0.70, 0.35, 0.62],  # WG
    [0.58, 0.55, 0.45, 0.45, 0.65, 0.25, 0.30, 0.65, 0.50, 0.05, 0.75, 0.45, 0.55],  # ST
], dtype=np.float64)

ROLE_ADV_ATT = np.array([0.05, 0.45, 0.75, 0.70, 0.90, 1.00, 1.00, 1.00])
ROLE_ADV_DEF = np.array([0.00, 0.90, 0.85, 0.80, 0.75, 0.55, 0.50, 0.30])

FORMATIONS = {
    "4-3-3":   [(0, 4, 34), (2, 30, 8), (1, 27, 24), (1, 27, 44), (2, 30, 60), (3, 42, 34), (4, 52, 22), (4, 52, 46), (6, 78, 9), (7, 83, 34), (6, 78, 59)],
    "4-2-3-1": [(0, 4, 34), (2, 30, 8), (1, 27, 24), (1, 27, 44), (2, 30, 60), (3, 42, 25), (3, 42, 43), (6, 66, 10), (5, 66, 34), (6, 66, 58), (7, 82, 34)],
    "4-4-2":   [(0, 4, 34), (2, 30, 8), (1, 27, 24), (1, 27, 44), (2, 30, 60), (6, 54, 9), (4, 50, 25), (4, 50, 43), (6, 54, 59), (7, 80, 26), (7, 80, 42)],
    "4-1-4-1": [(0, 4, 34), (2, 30, 8), (1, 27, 24), (1, 27, 44), (2, 30, 60), (3, 40, 34), (6, 60, 9), (4, 56, 25), (4, 56, 43), (6, 60, 59), (7, 82, 34)],
    "3-5-2":   [(0, 4, 34), (1, 26, 16), (1, 25, 34), (1, 26, 52), (2, 52, 5), (4, 48, 24), (3, 42, 34), (4, 48, 44), (2, 52, 63), (7, 80, 26), (7, 80, 42)],
    "3-4-3":   [(0, 4, 34), (1, 26, 16), (1, 25, 34), (1, 26, 52), (2, 52, 6), (4, 48, 26), (4, 48, 42), (2, 52, 62), (6, 78, 11), (7, 83, 34), (6, 78, 57)],
    "5-3-2":   [(0, 4, 34), (2, 36, 5), (1, 25, 20), (1, 24, 34), (1, 25, 48), (2, 36, 63), (4, 48, 22), (3, 44, 34), (4, 48, 46), (7, 78, 27), (7, 78, 41)],
}

PARAM_NAMES = [
    "pass_b0", "pass_skill", "pass_dist", "pass_press", "ctrl_b0", "ctrl_skill", "ctrl_press",
    "int_k", "react", "temp_base", "temp_vis", "retention", "fwd_bias", "shot_scale", "shot_add",
    "block_base", "block_lane", "on_target", "takeon_b0", "takeon_k", "carry_bias", "takeon_bias",
    "foul_rate", "cross_scale", "cross_acc", "long_acc", "hfa", "corner_conv", "miss_sigma", "out_prob",
    "offside_k", "clear_bonus", "dribble_len", "foul_takeon", "tempo", "tackle", "box_block", "patience", "game_state",
]
(P_PASS_B0, P_PASS_SKILL, P_PASS_DIST, P_PASS_PRESS, P_CTRL_B0, P_CTRL_SKILL, P_CTRL_PRESS,
 P_INT_K, P_REACT, P_TEMP_BASE, P_TEMP_VIS, P_RETENTION, P_FWD_BIAS, P_SHOT_SCALE, P_SHOT_ADD,
 P_BLOCK_BASE, P_BLOCK_LANE, P_ON_TARGET, P_TAKEON_B0, P_TAKEON_K, P_CARRY_BIAS, P_TAKEON_BIAS,
 P_FOUL_RATE, P_CROSS_SCALE, P_CROSS_ACC, P_LONG_ACC, P_HFA, P_CORNER_CONV, P_MISS_SIGMA, P_OUT_PROB,
 P_OFFSIDE_K, P_CLEAR_BONUS, P_DRIBBLE_LEN, P_FOUL_TAKEON, P_TEMPO, P_TACKLE, P_BOX_BLOCK, P_PATIENCE, P_GAMESTATE) = range(len(PARAM_NAMES))

DEFAULT_PARAMS = np.array([
    2.0, 2.5, 0.030, 0.9, 2.7, 2.0, 1.0,
    3.0, 0.70, 2.0, 3.0, 2.0, 0.25, 0.5, 0.0,
    0.12, 0.50, 0.43, 0.45, 3.0, 0.0, 0.0,
    0.010, 1.0, 0.30, 0.40, 0.02, 1.0, 2.0, 0.45,
    0.03, 4.0, 7.0, 0.15, 1.0, 0.35, 0.30, 3.0, 1.0,
], dtype=np.float64)
assert len(DEFAULT_PARAMS) == len(PARAM_NAMES)

(T_GOALS, T_SHOTS, T_SOT, T_XG, T_PASS, T_PASS_OK, T_TAKEON, T_TAKEON_OK, T_FOULS, T_YELLOW, T_RED,
 T_CORNERS, T_OFFSIDES, T_POSS, T_BLOCKED, T_CROSS, T_PEN, T_BIGCH, T_FIRSTGOAL, T_PMISS, T_PINT, T_PCTRL, T_TACKLES) = range(23)
NT = 23
TEAM_STAT_NAMES = ["goals", "shots", "shotsOnTarget", "xG", "passes", "passesCompleted", "takeOns", "takeOnsWon",
                   "fouls", "yellowCards", "redCards", "corners", "offsides", "possessionSeconds", "blockedShots",
                   "crosses", "penalties", "bigChances", "firstGoal", "passMisses", "passInterceptions", "passControlLost", "tacklesWon"]
(P_GOALS, P_SHOTS_, P_XG_, P_SOT_, P_PASSES, P_PASS_OK_, P_KEY, P_TO, P_TO_OK, P_ASSIST) = range(10)
NP = 10
PLAYER_STAT_NAMES = ["goals", "shots", "xG", "shotsOnTarget", "passes", "passesCompleted", "keyPasses",
                     "takeOns", "takeOnsWon", "assists"]
MAX_GOALS = 24
