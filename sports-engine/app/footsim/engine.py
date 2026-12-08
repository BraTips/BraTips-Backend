"""footsim kernel: a full 22-player football match simulation, compiled with numba.

One call to ``sim_match`` plays 90+ minutes. Each loop iteration is one on-ball *decision*:
the ball carrier looks at every teammate (pass lane geometry, interception timing of each
defender, receiver pressure), at a dribble/take-on, a shot, a cross or a long ball, scores each
option by expected possession value (an xT-style threat map) and picks one with a skill-dependent
softmax. The action is resolved physically/probabilistically, positions of all 22 players are
advanced with a movement model (shape, pressing, marking, fatigue) and the clock moves on.

Plain scalar math + numpy so numba compiles it to machine code. Without numba it still runs, far slower.
"""
import numpy as np
from math import exp, sqrt, atan2, pi

from .constants import *  # noqa: F401,F403

try:  # pragma: no cover
    from numba import njit
    HAVE_NUMBA = True
except Exception:  # pragma: no cover
    HAVE_NUMBA = False

    def njit(*args, **kwargs):
        if len(args) == 1 and callable(args[0]) and not kwargs:
            return args[0]
        return lambda f: f

S_MODE, S_HOLD, S_POSS, S_BX, S_BY, S_RK, S_RX, S_RY = range(8)
M_OPEN, M_GOALKICK, M_CORNER, M_FREEKICK, M_PENALTY, M_THROW, M_KICKOFF = range(7)
(E_PASS, E_CARRY, E_TAKEON, E_SHOT, E_FOUL, E_GOAL, E_CORNER, E_THROW, E_GOALKICK, E_OFFSIDE,
 E_INTERCEPT, E_CROSS, E_LONG, E_CARD, E_KICKOFF, E_LOOSE) = range(16)


@njit(cache=True)
def sig(x):
    if x > 30.0:
        return 1.0
    if x < -30.0:
        return 0.0
    return 1.0 / (1.0 + exp(-x))


@njit(cache=True)
def clampf(x, lo, hi):
    if x < lo:
        return lo
    if x > hi:
        return hi
    return x


@njit(cache=True)
def xg_loc(ax, ay, head):
    """Shot quality from location (attacking frame). Logistic fitted on 1,929 StatsBomb shots."""
    dx = 105.0 - ax
    dy = ay - 34.0
    if dx < 0.3:
        dx = 0.3
    d = sqrt(dx * dx + dy * dy)
    ang = atan2(7.32 * dx, dx * dx + dy * dy - 13.3956)
    if ang < 0.0:
        ang += pi
    return sig(-1.9351 - 0.0904 * d + 2.0083 * ang - 1.0723 * head)


@njit(cache=True)
def threat(ax, ay):
    """Expected-threat surface: chance a possession at (ax, ay) ends in a goal (xT-like)."""
    dx = 105.0 - ax
    dy = ay - 34.0
    if dx < 0.3:
        dx = 0.3
    d = sqrt(dx * dx + dy * dy)
    ang = atan2(7.32 * dx, dx * dx + dy * dy - 13.3956)
    if ang < 0.0:
        ang += pi
    af = ang / 0.7
    if af > 1.0:
        af = 1.0
    return 0.002 + 0.20 * exp(-((d / 18.0) ** 1.3)) * (0.45 + 0.55 * af)


@njit(cache=True)
def speed_of(att, fat, i):
    return (4.5 + 4.5 * att[i, PACE]) * (1.0 - 0.22 * fat[i])


@njit(cache=True)
def pressure_at(px, py, pos, active, att, opp):
    s = 0.0
    for q in range(opp, opp + 11):
        if active[q] == 0:
            continue
        dx = pos[q, 0] - px
        dy = pos[q, 1] - py
        d = sqrt(dx * dx + dy * dy)
        s += exp(-d / 3.5) * (0.7 + 0.6 * att[q, AGG])
    return 1.0 - exp(-s)  # saturates: one tight marker is already most of the pressure


@njit(cache=True)
def lane_probs(hx, hy, tx, ty, tflight, pos, active, att, fat, opp, k_int, react, pq, uq):
    """Per-defender chance of cutting out a ball travelling (hx,hy)->(tx,ty); returns P(nobody does).

    A defender intercepts if he reaches the closest point of the lane before the ball does:
    p = 0.8 * sigmoid(k * (ball_time_at_point - defender_reach_time))."""
    dx = tx - hx
    dy = ty - hy
    l2 = dx * dx + dy * dy + 1e-9
    pc = 1.0
    for n in range(11):
        q = opp + n
        pq[n] = 0.0
        uq[n] = 2.0
        if active[q] == 0:
            continue
        qx = pos[q, 0] - hx
        qy = pos[q, 1] - hy
        u = (qx * dx + qy * dy) / l2
        if u < 0.06:
            continue
        if u > 0.9:
            continue  # the contest at the receiver is handled by control + pressure
        cx = hx + u * dx
        cy = hy + u * dy
        ex = pos[q, 0] - cx
        ey = pos[q, 1] - cy
        perp = sqrt(ex * ex + ey * ey)
        if perp > 8.0:
            continue
        v = speed_of(att, fat, q) * 0.85
        reach = (perp - 0.9 if perp > 0.9 else 0.0) / v + react - 0.25 * att[q, INTR]
        p = 0.8 * sig(k_int * (u * tflight - reach))
        pq[n] = p
        uq[n] = u
        pc *= (1.0 - p)
    return pc


@njit(cache=True)
def loose_ball(x, y, favor, bias, pos, active, att, fat):
    """Who wins a 50/50 ball at (x,y): quickest to it, with a small time bonus for team ``favor``."""
    best = 0
    bt = 1e9
    for i in range(22):
        if active[i] == 0:
            continue
        dx = pos[i, 0] - x
        dy = pos[i, 1] - y
        d = sqrt(dx * dx + dy * dy)
        tt = d / (speed_of(att, fat, i) * 0.9) + 0.35 * np.random.random() + 0.2 * (1.0 - att[i, CTRL])
        if i // 11 == favor:
            tt -= bias
        if tt < bt:
            bt = tt
            best = i
    return best


@njit(cache=True)
def place_formation(pos, anchor):
    for i in range(22):
        ax = anchor[i, 0]
        pos[i, 0] = ax if i < 11 else 105.0 - ax
        pos[i, 1] = anchor[i, 1]


@njit(cache=True)
def move_all(pos, anchor, role, att, fat, active, style, bx, by, poss, holder, dt, push):
    old = pos.copy()  # both teams react to the same snapshot, so processing order cannot favour one side
    for k in range(2):
        own = 11 * k
        sgn = 1.0 if k == 0 else -1.0
        bxa = bx if k == 0 else 105.0 - bx
        inposs = (k == poss)
        n1 = -1
        n2 = -1
        d1 = 1e9
        d2 = 1e9
        if not inposs:
            for j in range(own + 1, own + 11):
                if active[j] == 0:
                    continue
                dxb = pos[j, 0] - bx
                dyb = pos[j, 1] - by
                d = sqrt(dxb * dxb + dyb * dyb)
                if d < d1:
                    d2 = d1
                    n2 = n1
                    d1 = d
                    n1 = j
                elif d < d2:
                    d2 = d
                    n2 = j
        opp = 11 * (1 - k)
        m1 = -1.0
        m2 = -1.0
        for q in range(opp, opp + 11):
            if active[q] == 0:
                continue
            oa = old[q, 0] if k == 0 else 105.0 - old[q, 0]
            if oa > m1:
                m2 = m1
                m1 = oa
            elif oa > m2:
                m2 = oa
        line_cap = (m2 if m2 > 52.5 else 52.5) - 0.8
        for j in range(own, own + 11):
            if active[j] == 0:
                continue
            if j == holder:
                pos[j, 0] = bx
                pos[j, 1] = by
                continue
            r = role[j]
            ax = anchor[j, 0]
            ay = anchor[j, 1]
            effort = 0.62
            if inposs:
                shift = (bxa - 52.5) * 0.72 + push[k]
                tx = ax + shift * ROLE_ADV_ATT[r]
                if r >= R_CM:
                    run = (att[j, OFFB] - 0.35) * 8.0
                    if r >= R_AM:
                        run *= 1.2
                    tx += run
                    effort = 0.8
                cap = bxa + 30.0 - 6.0 * att[j, OFFB]
                if r >= R_AM and tx > cap:
                    tx = cap
                if r >= R_CM and tx > line_cap and j != holder:
                    tx = line_cap
                ty = 34.0 + (ay - 34.0) * 0.95 + (by - 34.0) * 0.22
            else:
                shift = (bxa - 60.0) * 0.50 + (style[k, 1] - 0.5) * 14.0 + push[k] * 0.5
                tx = ax + shift * ROLE_ADV_DEF[r]
                ty = 34.0 + (ay - 34.0) * 0.85 + (by - 34.0) * 0.35
                effort = 0.7
            if r == R_GK:
                tx = 3.0 + bxa * 0.05
                ty = 34.0 + (by - 34.0) * 0.18
                effort = 0.6
            tx = clampf(tx, 2.0, 103.0)
            ty = clampf(ty, 2.0, 66.0)
            gx = tx if k == 0 else 105.0 - tx
            gy = ty
            if (not inposs) and r != R_GK:
                if j == n1 or (j == n2 and (style[k, 0] > 0.55 or bxa < 36.0)):
                    gx = bx - sgn * (1.3 if j == n1 else 3.5)  # jockey goal-side, do not stand on the ball
                    gy = by
                    effort = 1.0 if j == n1 else 0.85
                elif r <= R_DM and bxa < 38.0:
                    # goal-side cover: sit between the ball and our own goal, a few metres off the carrier
                    vx = -bxa
                    vy = 34.0 - by
                    vn = sqrt(vx * vx + vy * vy) + 1e-9
                    cxo = bxa + 6.5 * vx / vn
                    cyo = by + 6.5 * vy / vn
                    cxa = cxo if k == 0 else 105.0 - cxo
                    gx = gx * 0.45 + cxa * 0.55
                    gy = gy * 0.45 + cyo * 0.55
                elif r <= R_CM:
                    bd = 14.0
                    mx = 0.0
                    my = 0.0
                    found = False
                    for q in range(opp + 1, opp + 11):
                        if active[q] == 0:
                            continue
                        ddx = old[q, 0] - gx
                        ddy = old[q, 1] - gy
                        dd = sqrt(ddx * ddx + ddy * ddy)
                        if dd < bd:
                            bd = dd
                            mx = old[q, 0] - sgn * 2.0
                            my = old[q, 1] + (34.0 - old[q, 1]) * 0.08
                            found = True
                    if found:
                        wm = 0.35 if r <= R_FB else 0.22
                        gx = gx * (1.0 - wm) + mx * wm
                        gy = gy * (1.0 - wm) + my * wm
            dx = gx - pos[j, 0]
            dy = gy - pos[j, 1]
            dist = sqrt(dx * dx + dy * dy)
            step = speed_of(att, fat, j) * effort * dt
            if dist > 1e-6:
                f = 1.0 if dist <= step else step / dist
                pos[j, 0] += dx * f
                pos[j, 1] += dy * f
            pos[j, 0] = clampf(pos[j, 0] + 0.35 * np.random.randn(), 0.5, 104.5)
            pos[j, 1] = clampf(pos[j, 1] + 0.35 * np.random.randn(), 0.5, 67.5)


@njit(cache=True)
def box_duel(k, pos, active, att, role):
    """Aerial contest in the box for a delivery by team k. Returns (winner, 1 if attacker won)."""
    opp = 11 * (1 - k)
    wa = np.zeros(22)
    wsum = 0.0
    for i in range(22):
        if active[i] == 0:
            continue
        kk = i // 11
        ax = pos[i, 0] if k == 0 else 105.0 - pos[i, 0]
        if ax < 86.0 or abs(pos[i, 1] - 34.0) > 17.0:
            continue
        if kk == k:
            if role[i] == R_GK:
                continue
            w = exp(2.4 * att[i, PHYS] + 0.9 * att[i, OFFB] - 0.6)
        else:
            w = exp(2.4 * att[i, PHYS] + 0.9 * att[i, DEF]) * (0.35 if role[i] == R_GK else 1.0) * 1.05
        wa[i] = w
        wsum += w
    if wsum <= 0.0:
        return opp, 0
    r = np.random.random() * wsum
    acc = 0.0
    win = opp
    for i in range(22):
        acc += wa[i]
        if r <= acc and wa[i] > 0.0:
            win = i
            break
    return win, (1 if win // 11 == k else 0)


@njit(cache=True)
def give_ball(w, x, y, pos, S):
    S[S_MODE] = M_OPEN
    S[S_HOLD] = w
    S[S_POSS] = w // 11
    S[S_BX] = x
    S[S_BY] = y
    pos[w, 0] = x
    pos[w, 1] = y


@njit(cache=True)
def do_shot(sh, k, ax, ay, head, kind, pos, active, att, fat, params, out_team, out_pl, goals, goal_log,
            S, t, T1, lastp, lastpt):
    """Resolve a shot. kind: 0 open play, 1 free kick, 2 penalty, 3 header from a delivery.
    Updates stats and the restart state. Returns extra seconds consumed."""
    opp = 11 * (1 - k)
    gk = opp
    gkok = active[gk] == 1
    gkf = 1.0
    if gkok:
        gkf = exp(-0.9 * (att[gk, GK] - 0.5))
    out_team[k, T_SHOTS] += 1.0
    out_pl[sh, P_SHOTS_] += 1.0
    if lastp >= 0 and lastp != sh and lastp // 11 == k and (t - lastpt) < 8.0:
        out_pl[lastp, P_KEY] += 1.0
    xg = 0.0
    outcome = 3  # 0 goal, 1 saved, 2 blocked, 3 off target
    if kind == 2:
        xg = 0.76 + 0.25 * (att[sh, SHOOT] - 0.5)
        if gkok:
            xg -= 0.30 * (att[gk, GK] - 0.5)
        xg = clampf(xg, 0.5, 0.92)
        r = np.random.random()
        if r < xg:
            outcome = 0
        elif r < xg + (1.0 - xg) * 0.55:
            outcome = 1
        out_team[k, T_PEN] += 1.0
    else:
        x_abs = pos[sh, 0]
        y_abs = pos[sh, 1]
        press = pressure_at(x_abs, y_abs, pos, active, att, opp)
        xg0 = xg_loc(ax, ay, head)
        fin = exp(1.2 * (att[sh, SHOOT] - 0.5))
        pf = 1.0
        if kind == 0:
            pf = 1.0 - 0.25 * (press if press < 1.5 else 1.5) / 1.5
        xg = clampf(xg0 * fin * pf * gkf, 0.002, 0.95)
        gxabs = 105.0 if k == 0 else 0.0
        pq = np.zeros(11)
        uq = np.zeros(11)
        pc = lane_probs(x_abs, y_abs, gxabs, 34.0, 0.5, pos, active, att, fat, opp, params[P_INT_K], params[P_REACT], pq, uq)
        pb = params[P_BLOCK_BASE] + params[P_BLOCK_LANE] * (1.0 - pc)
        if kind == 1:
            pb = 0.28
        if head > 0.5:
            pb *= 0.5
        pb = clampf(pb, 0.02, 0.70)
        pon = clampf(params[P_ON_TARGET] * (0.85 + 0.3 * att[sh, SHOOT]) + 0.8 * xg, 0.2, 0.95)
        pg = clampf(xg / ((1.0 - pb) * pon), 0.0, 0.95)
        if np.random.random() < pb:
            outcome = 2
        elif np.random.random() > pon:
            outcome = 3
        elif np.random.random() < pg:
            outcome = 0
        else:
            outcome = 1
    out_team[k, T_XG] += xg
    out_pl[sh, P_XG_] += xg
    if xg > 0.30:
        out_team[k, T_BIGCH] += 1.0
    if outcome == 0 or outcome == 1:
        out_team[k, T_SOT] += 1.0
        out_pl[sh, P_SOT_] += 1.0
    if outcome == 2:
        out_team[k, T_BLOCKED] += 1.0
    extra = 3.0
    if outcome == 0:
        goals[k] += 1
        out_team[k, T_GOALS] += 1.0
        out_pl[sh, P_GOALS] += 1.0
        if lastp >= 0 and lastp != sh and lastp // 11 == k and (t - lastpt) < 8.0:
            out_pl[lastp, P_ASSIST] += 1.0
        minute = t / 60.0 if t < T1 else 45.0 + (t - T1) / 60.0
        total = goals[0] + goals[1]
        if total <= MAX_GOALS:
            goal_log[total - 1, 0] = minute
            goal_log[total - 1, 1] = k
            goal_log[total - 1, 2] = sh
        if out_team[k, T_FIRSTGOAL] == 0.0 and out_team[1 - k, T_FIRSTGOAL] == 0.0:
            out_team[k, T_FIRSTGOAL] = 1.0
        S[S_MODE] = M_KICKOFF
        S[S_RK] = 1 - k
        extra = 40.0
    elif outcome == 1:
        r = np.random.random()
        if r < 0.55 and gkok:
            gxp = 4.0 if (1 - k) == 0 else 101.0
            give_ball(gk, gxp, 34.0, pos, S)
            extra = 5.0
        elif r < 0.78:
            S[S_MODE] = M_CORNER
            S[S_RK] = k
        else:
            lx = 98.0 if k == 0 else 7.0
            ly = clampf(34.0 + 6.0 * np.random.randn(), 3.0, 65.0)
            give_ball(loose_ball(lx, ly, k, 0.2, pos, active, att, fat), lx, ly, pos, S)
    elif outcome == 2:
        if np.random.random() < 0.30:
            S[S_MODE] = M_CORNER
            S[S_RK] = k
        else:
            lx = clampf(pos[sh, 0] + (3.0 if k == 0 else -3.0), 1.0, 104.0)
            ly = pos[sh, 1]
            give_ball(loose_ball(lx, ly, 1 - k, 0.25, pos, active, att, fat), lx, ly, pos, S)
    else:
        if np.random.random() < 0.93 or not gkok:
            S[S_MODE] = M_GOALKICK
            S[S_RK] = 1 - k
        else:
            lx = clampf(pos[sh, 0] + (6.0 if k == 0 else -6.0), 1.0, 104.0)
            ly = pos[sh, 1]
            give_ball(loose_ball(lx, ly, 1 - k, 0.0, pos, active, att, fat), lx, ly, pos, S)
    return extra


@njit(cache=True)
def out_of_play(lx, ly, last_team, S):
    """Set the restart after the ball left the pitch last touched by ``last_team``."""
    if ly < 0.0 or ly > 68.0:
        S[S_MODE] = M_THROW
        S[S_RK] = 1 - last_team
        S[S_RX] = clampf(lx, 1.0, 104.0)
        S[S_RY] = 0.0 if ly < 0.0 else 68.0
    elif lx > 105.0:
        if last_team == 0:
            S[S_MODE] = M_GOALKICK
            S[S_RK] = 1
        else:
            S[S_MODE] = M_CORNER
            S[S_RK] = 0
    else:
        if last_team == 1:
            S[S_MODE] = M_GOALKICK
            S[S_RK] = 0
        else:
            S[S_MODE] = M_CORNER
            S[S_RK] = 1


@njit(cache=True)
def best_of(k, att, role, attr, rmin, rmax, active):
    b = 11 * k
    bv = -1.0
    for i in range(11 * k, 11 * k + 11):
        if active[i] == 0 or role[i] < rmin or role[i] > rmax:
            continue
        if att[i, attr] > bv:
            bv = att[i, attr]
            b = i
    return b


@njit(cache=True)
def sim_match(att0, role, anchor, style, params, out_team, out_pl, goal_log, frames, events, record):
    """Simulate one match. ``att0`` (22,13) attributes, ``role`` (22,), ``anchor`` (22,2) formation
    anchors in each team's attacking frame, ``style`` (2,4) = press, line, direct, tempo.
    Results go into ``out_team`` (2,NT), ``out_pl`` (22,NP), ``goal_log`` (MAX_GOALS,3).
    With ``record`` = 1, positions per event go to ``frames`` and events to ``events``.
    Returns the number of recorded events."""
    att = att0.copy()
    for i in range(11):
        for a in range(NATTR):
            att[i, a] = min(1.0, att[i, a] + params[P_HFA])
    pos = np.zeros((22, 2))
    active = np.ones(22, dtype=np.int64)
    fat = np.zeros(22)
    t_in = np.zeros(22)
    yel = np.zeros(22, dtype=np.int64)
    goals = np.zeros(2, dtype=np.int64)
    S = np.zeros(8)
    push = np.zeros(2)
    pq = np.zeros(11)
    uq = np.zeros(11)
    c_kind = np.zeros(16, dtype=np.int64)
    c_u = np.zeros(16)
    c_j = np.zeros(16, dtype=np.int64)
    c_tx = np.zeros(16)
    c_ty = np.zeros(16)
    c_off = np.zeros(16, dtype=np.int64)
    c_pe = np.zeros(16)
    c_pctrl = np.zeros(16)
    c_flight = np.zeros(16)
    c_aux = np.zeros(16)

    place_formation(pos, anchor)
    T1 = 2700.0 + 60.0 + 100.0 * np.random.random()
    T_END = T1 + 2700.0 + 120.0 + 240.0 * np.random.random()
    t = 0.0
    half = 0
    first_kick = 0 if np.random.random() < 0.5 else 1
    S[S_MODE] = M_KICKOFF
    S[S_RK] = first_kick
    S[S_POSS] = first_kick
    S[S_BX] = 52.5
    S[S_BY] = 34.0
    lastp = -1
    lastpt = -100.0
    ft_team = -1
    ft_n = 0
    subbed = False
    nrec = 0
    nsteps = 0
    maxrec = frames.shape[0]

    while nsteps < 6000:
        nsteps += 1
        for i in range(22):
            tp = t - t_in[i]
            fat[i] = clampf((tp / 5400.0) ** 1.3 * (1.15 - 0.9 * att[i, STAM]), 0.0, 1.0)
        if half == 0 and t >= T1:
            half = 1
            place_formation(pos, anchor)
            S[S_MODE] = M_KICKOFF
            S[S_RK] = 1 - first_kick
        if half == 1 and t >= T_END:
            break
        # substitutions: the three most tired outfielders per side are replaced around the hour mark
        if (not subbed) and t > 3700.0:
            subbed = True
            for k in range(2):
                for _ in range(3):
                    wi = -1
                    wf = 0.2
                    for j in range(11 * k + 1, 11 * k + 11):
                        if active[j] == 1 and t_in[j] == 0.0 and fat[j] > wf:
                            wf = fat[j]
                            wi = j
                    if wi >= 0:
                        t_in[wi] = t
                        for a in range(NATTR):
                            att[wi, a] = 0.55 * att[wi, a] + 0.45 * ROLE_PRIOR[role[wi], a]
        late = clampf((t - 3000.0) / 2400.0, 0.0, 1.0)
        for k in range(2):
            gd = goals[k] - goals[1 - k]
            if gd < 0:
                push[k] = (3.0 + 5.0 * late) * (1.0 if gd == -1 else 1.4)
            elif gd > 0:
                push[k] = -(1.0 + 4.0 * late) * (1.0 if gd == 1 else 1.3)
            else:
                push[k] = 0.0
            push[k] *= params[P_GAMESTATE]
            push[k] += (style[k, 1] - 0.5) * 6.0

        mode = int(S[S_MODE])
        dt = 2.0
        ev_type = -1
        ev_team = 0
        ev_pl = 0
        ev_x = 0.0
        ev_y = 0.0

        if mode == M_OPEN:
            h0 = int(S[S_HOLD])
            k0 = h0 // 11
            opp0 = 11 * (1 - k0)
            dn = 99.0
            qn = -1
            for q in range(opp0 + 1, opp0 + 11):
                if active[q] == 0:
                    continue
                d = sqrt((pos[q, 0] - pos[h0, 0]) ** 2 + (pos[q, 1] - pos[h0, 1]) ** 2)
                if d < dn:
                    dn = d
                    qn = q
            if qn >= 0 and dn < 3.0 and np.random.random() < params[P_TACKLE] * (1.0 - dn / 3.0):
                skc = (0.45 * att[h0, DRIB] + 0.20 * att[h0, PACE] + 0.20 * att[h0, CTRL] + 0.15 * att[h0, PHYS]) * (1.0 - 0.12 * fat[h0])
                dfc = (0.40 * att[qn, DEF] + 0.25 * att[qn, PACE] + 0.20 * att[qn, INTR] + 0.15 * att[qn, PHYS]) * (1.0 - 0.12 * fat[qn])
                if np.random.random() > sig(params[P_TAKEON_B0] + params[P_TAKEON_K] * (skc - dfc)):
                    if np.random.random() < 0.18:
                        out_team[1 - k0, T_FOULS] += 1.0
                        ax0 = pos[h0, 0] if k0 == 0 else 105.0 - pos[h0, 0]
                        inb = ax0 > 88.5 and abs(pos[h0, 1] - 34.0) < 20.2
                        S[S_RK] = k0
                        S[S_RX] = pos[h0, 0]
                        S[S_RY] = pos[h0, 1]
                        S[S_MODE] = M_PENALTY if inb else M_FREEKICK
                        if np.random.random() < 0.11:
                            yel[qn] += 1
                            out_team[1 - k0, T_YELLOW] += 1.0
                            if yel[qn] >= 2:
                                active[qn] = 0
                                out_team[1 - k0, T_RED] += 1.0
                        ev_type = E_FOUL
                    else:
                        out_team[1 - k0, T_TACKLES] += 1.0
                        give_ball(qn, pos[h0, 0], pos[h0, 1], pos, S)
                        ev_type = E_INTERCEPT
                    ev_team = 1 - k0
                    ev_pl = qn
                    dt = 1.5
                    mode = -1

        if mode == M_KICKOFF:
            k = int(S[S_RK])
            place_formation(pos, anchor)
            h = best_of(k, att, role, PASS, R_CM, R_ST, active)
            give_ball(h, 52.5, 34.0, pos, S)
            ev_type = E_KICKOFF
            ev_team = k
            ev_pl = h
            dt = 3.0
        elif mode == M_GOALKICK:
            k = int(S[S_RK])
            h = 11 * k
            if active[h] == 0:
                h = best_of(k, att, role, DEF, R_CB, R_CB, active)
            gxp = 5.5 if k == 0 else 99.5
            give_ball(h, gxp, 34.0, pos, S)
            ev_type = E_GOALKICK
            ev_team = k
            ev_pl = h
            dt = 12.0
        elif mode == M_THROW:
            k = int(S[S_RK])
            rx = S[S_RX]
            ry = S[S_RY]
            bd = 1e9
            h = 11 * k + 1
            for j in range(11 * k + 1, 11 * k + 11):
                if active[j] == 0:
                    continue
                d = sqrt((pos[j, 0] - rx) ** 2 + (pos[j, 1] - ry) ** 2)
                if d < bd:
                    bd = d
                    h = j
            give_ball(h, rx, 0.5 if ry < 1.0 else 67.5, pos, S)
            ev_type = E_THROW
            ev_team = k
            ev_pl = h
            dt = 9.0
        elif mode == M_CORNER:
            k = int(S[S_RK])
            out_team[k, T_CORNERS] += 1.0
            taker = best_of(k, att, role, PASS, R_FB, R_AM, active)
            cy = 0.0 if np.random.random() < 0.5 else 68.0
            pos[taker, 0] = 105.0 if k == 0 else 0.0
            pos[taker, 1] = cy
            for j in range(22):
                if active[j] == 0 or j == taker or role[j] == R_GK:
                    continue
                kk = j // 11
                if kk == k and (role[j] >= R_CM or role[j] == R_CB):
                    bxx = 94.0 + 3.0 * np.random.random()
                    pos[j, 0] = bxx if k == 0 else 105.0 - bxx
                    pos[j, 1] = clampf(34.0 + 9.0 * np.random.randn(), 5.0, 63.0)
                elif kk != k and role[j] != R_ST:
                    bxx = 95.0 + 3.0 * np.random.random()
                    pos[j, 0] = bxx if k == 0 else 105.0 - bxx
                    pos[j, 1] = clampf(34.0 + 9.0 * np.random.randn(), 5.0, 63.0)
            out_team[k, T_PASS] += 1.0
            out_pl[taker, P_PASSES] += 1.0
            ev_type = E_CORNER
            ev_team = k
            ev_pl = taker
            dt = 25.0
            pdel = clampf(0.38 * params[P_CORNER_CONV] + 0.35 * (att[taker, PASS] - 0.5), 0.1, 0.8)
            if np.random.random() < pdel:
                out_team[k, T_PASS_OK] += 1.0
                out_pl[taker, P_PASS_OK_] += 1.0
                w, isatt = box_duel(k, pos, active, att, role)
                if isatt == 1:
                    lastp = taker
                    lastpt = t
                    bxx = 93.0 + 5.0 * np.random.random()
                    pos[w, 0] = bxx if k == 0 else 105.0 - bxx
                    pos[w, 1] = clampf(34.0 + 5.0 * np.random.randn(), 22.0, 46.0)
                    S[S_BX] = pos[w, 0]
                    S[S_BY] = pos[w, 1]
                    dt += do_shot(w, k, bxx, pos[w, 1], 1.0, 3, pos, active, att, fat, params, out_team, out_pl,
                                  goals, goal_log, S, t, T1, lastp, lastpt)
                elif np.random.random() < 0.2:
                    S[S_MODE] = M_CORNER
                    S[S_RK] = k
                else:
                    lx = 88.0 if k == 0 else 17.0
                    ly = clampf(34.0 + 12.0 * np.random.randn(), 3.0, 65.0)
                    give_ball(loose_ball(lx, ly, 1 - k, 0.3, pos, active, att, fat), lx, ly, pos, S)
            else:
                lx = 92.0 if k == 0 else 13.0
                give_ball(loose_ball(lx, 34.0, 1 - k, 0.6, pos, active, att, fat), lx, 34.0, pos, S)
        elif mode == M_PENALTY:
            k = int(S[S_RK])
            sh = best_of(k, att, role, SHOOT, R_AM, R_ST, active)
            ev_type = E_SHOT
            ev_team = k
            ev_pl = sh
            dt = 40.0 + do_shot(sh, k, 94.0, 34.0, 0.0, 2, pos, active, att, fat, params, out_team, out_pl,
                                goals, goal_log, S, t, T1, lastp, lastpt)
        elif mode == M_FREEKICK:
            k = int(S[S_RK])
            rx = S[S_RX]
            ry = S[S_RY]
            axf = rx if k == 0 else 105.0 - rx
            dgoal = sqrt((105.0 - axf) ** 2 + (ry - 34.0) ** 2)
            dt = 14.0
            ev_type = E_FOUL
            ev_team = 1 - k
            if dgoal < 30.0 and np.random.random() < 0.55:
                sh = best_of(k, att, role, SHOOT, R_CM, R_ST, active)
                pos[sh, 0] = rx
                pos[sh, 1] = ry
                ev_pl = sh
                dt += do_shot(sh, k, axf, ry, 0.0, 1, pos, active, att, fat, params, out_team, out_pl,
                              goals, goal_log, S, t, T1, lastp, lastpt)
            else:
                bd = 1e9
                h = 11 * k + 1
                for j in range(11 * k + 1, 11 * k + 11):
                    if active[j] == 0:
                        continue
                    d = sqrt((pos[j, 0] - rx) ** 2 + (pos[j, 1] - ry) ** 2)
                    if d < bd:
                        bd = d
                        h = j
                give_ball(h, rx, ry, pos, S)
                ev_pl = h
        elif mode == M_OPEN:
            # ------------------------------------------------------------ open play
            h = int(S[S_HOLD])
            k = h // 11
            S[S_POSS] = k
            own = 11 * k
            opp = 11 * (1 - k)
            sgn = 1.0 if k == 0 else -1.0
            hx = pos[h, 0]
            hy = pos[h, 1]
            S[S_BX] = hx
            S[S_BY] = hy
            ax_h = hx if k == 0 else 105.0 - hx
            ay_h = hy
            press_h = pressure_at(hx, hy, pos, active, att, opp)
            gd = goals[k] - goals[1 - k]
            direct = style[k, 2]
            if gd < 0:
                direct += 0.25 * late * params[P_GAMESTATE]
            elif gd > 0:
                direct -= 0.15 * late * params[P_GAMESTATE]
            m1 = -1.0
            m2 = -1.0
            for q in range(opp, opp + 11):
                if active[q] == 0:
                    continue
                oa = pos[q, 0] if k == 0 else 105.0 - pos[q, 0]
                if oa > m1:
                    m2 = m1
                    m1 = oa
                elif oa > m2:
                    m2 = oa
            off_line = m2 if m2 > 52.5 else 52.5
            # time spent in the final third by this team without shooting: pressure to try something
            if k != ft_team:
                ft_team = k
                ft_n = 0
            if ax_h > 62.0:
                ft_n += 1
            else:
                ft_n = 0
            tau = params[P_TEMP_BASE] + params[P_TEMP_VIS] * (1.0 - att[h, VIS])
            nc = 0
            # --- pass options
            for j in range(own, own + 11):
                if j == h or active[j] == 0:
                    continue
                lead = 0.0
                if role[j] >= R_CM:
                    lead = 2.0 + 4.0 * att[j, OFFB]
                tx = clampf(pos[j, 0] + sgn * lead, 1.0, 104.0)
                ty = pos[j, 1]
                dxp = tx - hx
                dyp = ty - hy
                d = sqrt(dxp * dxp + dyp * dyp)
                if d < 3.0:
                    continue
                atx = tx if k == 0 else 105.0 - tx
                off = 0
                if role[j] != R_GK and atx > ax_h + 1.0 and atx > off_line - 0.3:
                    if np.random.random() < params[P_OFFSIDE_K]:
                        off = 1
                    else:
                        atx = off_line - 0.5
                        tx = atx if k == 0 else 105.0 - atx
                        dxp = tx - hx
                        d = sqrt(dxp * dxp + dyp * dyp)
                        if d < 3.0:
                            continue
                sp0 = 9.0 + 0.9 * d
                if sp0 > 26.0:
                    sp0 = 26.0
                flight = d / (0.8 * sp0) + 0.2
                pc = lane_probs(hx, hy, tx, ty, flight, pos, active, att, fat, opp, params[P_INT_K], params[P_REACT], pq, uq)
                if atx > 88.5 and abs(ty - 34.0) < 20.2 and ax_h < 88.5:
                    pc *= (1.0 - params[P_BOX_BLOCK])  # the penalty area is crowded: entries are contested
                pe = sig(params[P_PASS_B0] + params[P_PASS_SKILL] * (att[h, PASS] - 0.5)
                         - params[P_PASS_DIST] * (d - 8.0 if d > 8.0 else 0.0) - params[P_PASS_PRESS] * press_h - 0.4 * fat[h])
                pj = pressure_at(tx, ty, pos, active, att, opp)
                pctrl = sig(params[P_CTRL_B0] + params[P_CTRL_SKILL] * (att[j, CTRL] - 0.5) - params[P_CTRL_PRESS] * pj)
                pok = pe * pc * pctrl
                vt = threat(atx, ty)
                vo = threat(105.0 - atx, ty)
                u = 1000.0 * (pok * vt - (1.0 - pok) * 0.5 * vo) + params[P_RETENTION] * pok \
                    + params[P_FWD_BIAS] * direct * (atx - ax_h) * 0.5 + np.random.randn() * (0.6 + 2.0 * (1.0 - att[h, VIS]))
                c_kind[nc] = 0
                c_u[nc] = u
                c_j[nc] = j
                c_tx[nc] = tx
                c_ty[nc] = ty
                c_off[nc] = off
                c_pe[nc] = pe
                c_pctrl[nc] = pctrl
                c_flight[nc] = flight
                nc += 1
            # --- cross (wide, final third)
            if ax_h > 76.0 and (ay_h < 17.0 or ay_h > 51.0) and role[h] != R_GK:
                pdel = clampf(params[P_CROSS_ACC] * (0.7 + 0.6 * att[h, PASS]) * (1.0 - 0.4 * (press_h if press_h < 1.2 else 1.2)), 0.05, 0.8)
                u = 1000.0 * params[P_CROSS_SCALE] * (pdel * 0.048 - (1.0 - pdel) * 0.002) + 1.6 * (att[h, VIS] - 0.5) + np.random.randn() * 1.0
                c_kind[nc] = 1
                c_u[nc] = u
                c_j[nc] = h
                c_tx[nc] = 97.0 if k == 0 else 8.0
                c_ty[nc] = 34.0
                c_pe[nc] = pdel
                c_flight[nc] = 1.6
                nc += 1
            # --- long ball / clearance
            if role[h] == R_GK or (role[h] == R_CB and ax_h < 30.0) or (ax_h < 30.0 and press_h > 0.8):
                axt = ax_h + 38.0
                if axt > 92.0:
                    axt = 92.0
                ayt = clampf(34.0 + 11.0 * np.random.randn(), 6.0, 62.0)
                pl = clampf(params[P_LONG_ACC] * (0.8 + 0.4 * att[h, PASS]) * (1.0 - 0.25 * (press_h if press_h < 1.5 else 1.5) / 1.5), 0.1, 0.75)
                vt = threat(axt, ayt)
                vo = threat(105.0 - axt, ayt)
                u = 1000.0 * (pl * vt - (1.0 - pl) * 0.5 * vo) + 4.8 * direct - 2.0
                if ax_h < 35.0:
                    u += params[P_CLEAR_BONUS] * press_h
                if role[h] == R_GK:
                    u += 2.5
                u += np.random.randn() * 1.0
                c_kind[nc] = 2
                c_u[nc] = u
                c_j[nc] = h
                c_tx[nc] = axt if k == 0 else 105.0 - axt
                c_ty[nc] = ayt
                c_pe[nc] = pl
                c_flight[nc] = 2.6
                nc += 1
            # --- shot
            dgoal = sqrt((105.0 - ax_h) ** 2 + (ay_h - 34.0) ** 2)
            if ax_h > 62.0 and dgoal < 34.0 and role[h] != R_GK:
                xg0 = xg_loc(ax_h, ay_h, 0.0) * exp(1.2 * (att[h, SHOOT] - 0.5)) * (1.0 - 0.25 * (press_h if press_h < 1.5 else 1.5) / 1.5)
                gxabs = 105.0 if k == 0 else 0.0
                pcs = lane_probs(hx, hy, gxabs, 34.0, 0.5, pos, active, att, fat, opp, params[P_INT_K], params[P_REACT], pq, uq)
                xge = xg0 * (1.0 - 0.3 * (1.0 - pcs))
                u = 1000.0 * (params[P_SHOT_SCALE] * xge + params[P_SHOT_ADD]) + 5.0 * (att[h, SHOOT] - 0.5) + params[P_PATIENCE] * ft_n + np.random.randn() * 1.0
                c_kind[nc] = 3
                c_u[nc] = u
                c_j[nc] = h
                c_tx[nc] = gxabs
                c_ty[nc] = 34.0
                c_pe[nc] = xge
                nc += 1
            # --- dribble / take-on
            gx = 105.0 - ax_h
            gyl = 0.35 * (34.0 - ay_h)
            gn = sqrt(gx * gx + gyl * gyl) + 1e-9
            ux = sgn * gx / gn
            uy = gyl / gn
            L = 3.0 + params[P_DRIBBLE_LEN] * att[h, DRIB] * (0.7 + 0.6 * att[h, PACE])
            if L > 14.0:
                L = 14.0
            nx = clampf(hx + ux * L, 1.0, 104.0)
            ny = clampf(hy + uy * L, 1.0, 67.0)
            blk = -1
            bf = 1e9
            nb = 0
            for q in range(opp + 1, opp + 11):
                if active[q] == 0:
                    continue
                rx = pos[q, 0] - hx
                ry = pos[q, 1] - hy
                f = rx * ux + ry * uy
                lat = abs(rx * uy - ry * ux)
                if f > -1.5 and f < L + 3.0 and lat < 3.0 + 0.1 * (f if f > 0.0 else 0.0):
                    nb += 1
                    if f < bf:
                        bf = f
                        blk = q
            takeon = 0
            if blk >= 0:
                takeon = 1
                skill = (0.45 * att[h, DRIB] + 0.20 * att[h, PACE] + 0.20 * att[h, CTRL] + 0.15 * att[h, PHYS]) * (1.0 - 0.12 * fat[h])
                defn = (0.40 * att[blk, DEF] + 0.25 * att[blk, PACE] + 0.20 * att[blk, INTR] + 0.15 * att[blk, PHYS]) * (1.0 - 0.12 * fat[blk])
                pw = sig(params[P_TAKEON_B0] + params[P_TAKEON_K] * (skill - defn) - 0.45 * (nb - 1))
            else:
                pw = clampf(0.96 - 0.12 * press_h, 0.5, 0.97)
            atn = nx if k == 0 else 105.0 - nx
            vt = threat(atn, ny) + (0.003 if takeon == 1 else 0.0)
            vo = threat(105.0 - atn, ny)
            u = 1000.0 * (pw * vt - (1.0 - pw) * 0.6 * vo) + 6.0 * (att[h, DRIB] - 0.5) \
                + (params[P_TAKEON_BIAS] if takeon == 1 else params[P_CARRY_BIAS]) + np.random.randn() * 1.0
            c_kind[nc] = 4
            c_u[nc] = u
            c_j[nc] = blk
            c_tx[nc] = nx
            c_ty[nc] = ny
            c_pe[nc] = pw
            c_aux[nc] = takeon
            nc += 1

            # --- softmax choice
            umax = -1e9
            for n in range(nc):
                if c_u[n] > umax:
                    umax = c_u[n]
            tot = 0.0
            for n in range(nc):
                tot += exp((c_u[n] - umax) / tau)
            r = np.random.random() * tot
            acc = 0.0
            pick = 0
            for n in range(nc):
                acc += exp((c_u[n] - umax) / tau)
                if r <= acc:
                    pick = n
                    break
            kind = c_kind[pick]
            tx = c_tx[pick]
            ty = c_ty[pick]

            # --- a foul by the defending side (pressure-driven) pre-empts the action
            if np.random.random() < params[P_FOUL_RATE] * (0.35 + press_h):
                fl = -1
                bd = 1e9
                for q in range(opp + 1, opp + 11):
                    if active[q] == 0:
                        continue
                    d = sqrt((pos[q, 0] - hx) ** 2 + (pos[q, 1] - hy) ** 2) / (0.6 + att[q, AGG])
                    if d < bd:
                        bd = d
                        fl = q
                if fl >= 0:
                    out_team[1 - k, T_FOULS] += 1.0
                    r2 = np.random.random()
                    if r2 < 0.004:
                        active[fl] = 0
                        out_team[1 - k, T_RED] += 1.0
                    elif r2 < 0.109:
                        yel[fl] += 1
                        out_team[1 - k, T_YELLOW] += 1.0
                        if yel[fl] >= 2:
                            active[fl] = 0
                            out_team[1 - k, T_RED] += 1.0
                    inbox = ax_h > 88.5 and abs(ay_h - 34.0) < 20.2
                    S[S_RK] = k
                    S[S_RX] = hx
                    S[S_RY] = hy
                    S[S_MODE] = M_PENALTY if inbox else M_FREEKICK
                    ev_type = E_FOUL
                    ev_team = 1 - k
                    ev_pl = fl
                    ev_x = hx
                    ev_y = hy
                    dt = 6.0
                    kind = -1

            if kind == 0:
                j = c_j[pick]
                d = sqrt((tx - hx) ** 2 + (ty - hy) ** 2)
                flight = c_flight[pick]
                out_team[k, T_PASS] += 1.0
                out_pl[h, P_PASSES] += 1.0
                ev_type = E_PASS
                ev_team = k
                ev_pl = h
                ev_x = tx
                ev_y = ty
                dt = flight + 0.5
                if c_off[pick] == 1:
                    out_team[k, T_OFFSIDES] += 1.0
                    S[S_MODE] = M_FREEKICK
                    S[S_RK] = 1 - k
                    S[S_RX] = tx
                    S[S_RY] = ty
                    ev_type = E_OFFSIDE
                    dt = flight + 2.0
                elif np.random.random() > c_pe[pick]:
                    out_team[k, T_PMISS] += 1.0
                    sg = params[P_MISS_SIGMA] * (1.0 + 0.05 * d)
                    lx = tx + sg * np.random.randn()
                    ly = ty + sg * np.random.randn()
                    if lx < 0.0 or lx > 105.0 or ly < 0.0 or ly > 68.0:
                        out_of_play(lx, ly, k, S)
                    else:
                        give_ball(loose_ball(lx, ly, 1 - k, 0.45, pos, active, att, fat), lx, ly, pos, S)
                    dt = flight + 1.0
                else:
                    lane_probs(hx, hy, tx, ty, flight, pos, active, att, fat, opp, params[P_INT_K], params[P_REACT], pq, uq)
                    icp = -1
                    bu = 3.0
                    for n in range(11):
                        if pq[n] > 0.0 and uq[n] < bu and np.random.random() < pq[n]:
                            bu = uq[n]
                            icp = opp + n
                    if icp >= 0:
                        out_team[k, T_PINT] += 1.0
                        give_ball(icp, hx + bu * (tx - hx), hy + bu * (ty - hy), pos, S)
                        ev_type = E_INTERCEPT
                        dt = flight * bu + 0.8
                    elif np.random.random() > c_pctrl[pick]:
                        out_team[k, T_PCTRL] += 1.0
                        give_ball(loose_ball(tx, ty, k, 0.35, pos, active, att, fat), tx, ty, pos, S)
                        dt = flight + 0.9
                    else:
                        out_team[k, T_PASS_OK] += 1.0
                        out_pl[h, P_PASS_OK_] += 1.0
                        give_ball(j, tx, ty, pos, S)
                        lastp = h
                        lastpt = t
                        dt = flight + 0.55 + 0.5 * (1.0 - att[j, CTRL])
            elif kind == 1:
                out_team[k, T_PASS] += 1.0
                out_team[k, T_CROSS] += 1.0
                out_pl[h, P_PASSES] += 1.0
                ev_type = E_CROSS
                ev_team = k
                ev_pl = h
                ev_x = tx
                ev_y = ty
                dt = 2.4
                if np.random.random() < c_pe[pick]:
                    out_team[k, T_PASS_OK] += 1.0
                    out_pl[h, P_PASS_OK_] += 1.0
                    w, isatt = box_duel(k, pos, active, att, role)
                    if isatt == 1:
                        lastp = h
                        lastpt = t
                        bxx = 93.0 + 5.0 * np.random.random()
                        pos[w, 0] = bxx if k == 0 else 105.0 - bxx
                        pos[w, 1] = clampf(34.0 + 6.0 * np.random.randn(), 21.0, 47.0)
                        S[S_BX] = pos[w, 0]
                        S[S_BY] = pos[w, 1]
                        dt += do_shot(w, k, bxx, pos[w, 1], 1.0, 3, pos, active, att, fat, params, out_team, out_pl,
                                      goals, goal_log, S, t, T1, lastp, lastpt)
                    elif np.random.random() < 0.22:
                        S[S_MODE] = M_CORNER
                        S[S_RK] = k
                    else:
                        lx = 88.0 if k == 0 else 17.0
                        ly = clampf(34.0 + 12.0 * np.random.randn(), 3.0, 65.0)
                        give_ball(loose_ball(lx, ly, 1 - k, 0.35, pos, active, att, fat), lx, ly, pos, S)
                else:
                    rr = np.random.random()
                    if rr < 0.28:
                        S[S_MODE] = M_CORNER
                        S[S_RK] = k
                    elif rr < 0.50:
                        S[S_MODE] = M_GOALKICK
                        S[S_RK] = 1 - k
                    else:
                        lx = 90.0 if k == 0 else 15.0
                        ly = clampf(34.0 + 10.0 * np.random.randn(), 3.0, 65.0)
                        give_ball(loose_ball(lx, ly, 1 - k, 0.4, pos, active, att, fat), lx, ly, pos, S)
            elif kind == 2:
                out_team[k, T_PASS] += 1.0
                out_pl[h, P_PASSES] += 1.0
                ev_type = E_LONG
                ev_team = k
                ev_pl = h
                ev_x = tx
                ev_y = ty
                dt = 3.2
                if np.random.random() < c_pe[pick]:
                    w = loose_ball(tx, ty, k, 0.9, pos, active, att, fat)
                    if w // 11 == k:
                        out_team[k, T_PASS_OK] += 1.0
                        out_pl[h, P_PASS_OK_] += 1.0
                else:
                    w = loose_ball(tx, ty, 1 - k, 0.9, pos, active, att, fat)
                give_ball(w, tx, ty, pos, S)
            elif kind == 3:
                ev_type = E_SHOT
                ev_team = k
                ev_pl = h
                ev_x = tx
                ev_y = ty
                dt = 1.2 + do_shot(h, k, ax_h, ay_h, 0.0, 0, pos, active, att, fat, params, out_team, out_pl,
                                   goals, goal_log, S, t, T1, lastp, lastpt)
            elif kind == 4:
                takeon = c_aux[pick]
                pw = c_pe[pick]
                ev_type = E_TAKEON if takeon == 1 else E_CARRY
                ev_team = k
                ev_pl = h
                ev_x = tx
                ev_y = ty
                dt = sqrt((tx - hx) ** 2 + (ty - hy) ** 2) / 5.8 + 0.6
                if takeon == 1:
                    out_team[k, T_TAKEON] += 1.0
                    out_pl[h, P_TO] += 1.0
                if np.random.random() < pw:
                    if takeon == 1:
                        out_team[k, T_TAKEON_OK] += 1.0
                        out_pl[h, P_TO_OK] += 1.0
                        bq = c_j[pick]
                        pos[bq, 0] = clampf(tx - sgn * 2.5, 0.5, 104.5)
                        pos[bq, 1] = clampf(ty + 1.5 * np.random.randn(), 0.5, 67.5)
                    S[S_HOLD] = h
                    S[S_BX] = tx
                    S[S_BY] = ty
                    pos[h, 0] = tx
                    pos[h, 1] = ty
                elif takeon == 1:
                    bq = c_j[pick]
                    if np.random.random() < params[P_FOUL_TAKEON]:
                        out_team[1 - k, T_FOULS] += 1.0
                        if np.random.random() < 0.10:
                            yel[bq] += 1
                            out_team[1 - k, T_YELLOW] += 1.0
                            if yel[bq] >= 2:
                                active[bq] = 0
                                out_team[1 - k, T_RED] += 1.0
                        inbox = ax_h > 88.5 and abs(ay_h - 34.0) < 20.2
                        S[S_RK] = k
                        S[S_RX] = hx + sgn * 3.0
                        S[S_RY] = hy
                        S[S_MODE] = M_PENALTY if inbox else M_FREEKICK
                        ev_type = E_FOUL
                    else:
                        give_ball(bq, hx + sgn * 2.0, hy, pos, S)
                else:
                    give_ball(loose_ball(hx + sgn * 2.0, hy, 1 - k, 0.8, pos, active, att, fat), hx + sgn * 2.0, hy, pos, S)

        # --- advance the world
        dt = clampf(dt * params[P_TEMPO], 0.3, 60.0)
        pk = int(S[S_POSS])
        if mode == M_OPEN or mode == M_GOALKICK or mode == M_THROW:
            out_team[pk, T_POSS] += dt if dt < 12.0 else 12.0
        move_all(pos, anchor, role, att, fat, active, style, S[S_BX], S[S_BY], int(S[S_POSS]), int(S[S_HOLD]),
                 dt if dt < 6.0 else 6.0, push)
        if record == 1 and nrec < maxrec and ev_type >= 0:
            frames[nrec, 0] = t
            frames[nrec, 1] = S[S_BX]
            frames[nrec, 2] = S[S_BY]
            for i in range(22):
                frames[nrec, 3 + 2 * i] = pos[i, 0]
                frames[nrec, 4 + 2 * i] = pos[i, 1]
            events[nrec, 0] = t
            events[nrec, 1] = ev_type
            events[nrec, 2] = ev_team
            events[nrec, 3] = ev_pl
            events[nrec, 4] = ev_x
            events[nrec, 5] = ev_y
            events[nrec, 6] = goals[0]
            events[nrec, 7] = goals[1]
            nrec += 1
        t += dt
    return nrec


@njit(cache=True, nogil=True)
def run_many(att, role, anchor, style, params, n, seed):
    np.random.seed(seed)
    out_team = np.zeros((n, 2, NT))
    out_pl = np.zeros((n, 22, NP))
    goal_log = np.full((n, MAX_GOALS, 3), -1.0)
    fr = np.zeros((1, 47))
    ev = np.zeros((1, 8))
    for s in range(n):
        sim_match(att, role, anchor, style, params, out_team[s], out_pl[s], goal_log[s], fr, ev, 0)
    return out_team, out_pl, goal_log


@njit(cache=True, nogil=True)
def run_one_replay(att, role, anchor, style, params, seed, max_steps):
    np.random.seed(seed)
    out_team = np.zeros((2, NT))
    out_pl = np.zeros((22, NP))
    goal_log = np.full((MAX_GOALS, 3), -1.0)
    fr = np.zeros((max_steps, 47))
    ev = np.zeros((max_steps, 8))
    n = sim_match(att, role, anchor, style, params, out_team, out_pl, goal_log, fr, ev, 1)
    return out_team, out_pl, goal_log, fr, ev, n
