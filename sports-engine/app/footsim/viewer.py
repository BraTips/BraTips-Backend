"""Self-contained HTML viewer for a footsim replay: animated pitch, 22 players, ball, event log, scrubber.

    python -m app.footsim.viewer out.html --home "FC Barcelona" --away "Arsenal" --seed 7
The page embeds the replay JSON, so it works offline and can be shared as a single file."""
from __future__ import annotations

import argparse
import json

TEMPLATE = r"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>footsim match viewer</title>
<style>
:root{--bg:#0b0f14;--panel:#121923;--line:#223042;--txt:#e7edf5;--mut:#8aa0b8;--home:#4da3ff;--away:#ff6b57;--grass:#1c5a3a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:16px;display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px}
@media(max-width:900px){.wrap{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px}
.score{display:flex;align-items:center;justify-content:space-between;padding:10px 16px;gap:12px}
.team{font-weight:650;font-size:17px;display:flex;align-items:center;gap:8px}.dot{width:12px;height:12px;border-radius:50%}
.big{font-size:30px;font-weight:750;letter-spacing:1px;font-variant-numeric:tabular-nums}.clock{color:var(--mut);font-variant-numeric:tabular-nums;font-size:13px;text-align:center}
canvas{width:100%;display:block;border-radius:10px;background:var(--grass)}
.ctl{display:flex;gap:10px;align-items:center;padding:10px 14px;flex-wrap:wrap}
button,select{background:#1a2535;color:var(--txt);border:1px solid var(--line);border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer}button:hover{background:#223148}
input[type=range]{flex:1;min-width:160px;accent-color:#4da3ff}
.now{padding:8px 14px;color:var(--mut);min-height:38px;border-top:1px solid var(--line)}.now b{color:var(--txt)}
.side h3{margin:0;padding:12px 14px;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);border-bottom:1px solid var(--line)}
.log{max-height:360px;overflow:auto;padding:6px 0}.row{padding:5px 14px;display:flex;gap:8px;cursor:pointer;font-size:13px}.row:hover{background:#182234}.row .m{color:var(--mut);width:40px;flex:none;font-variant-numeric:tabular-nums}.row.goal{color:#ffd24d;font-weight:650}
table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}td{padding:5px 14px;border-bottom:1px solid #182234}td:nth-child(1){text-align:right;width:70px}td:nth-child(3){text-align:left;width:70px}td:nth-child(2){text-align:center;color:var(--mut)}
.foot{color:var(--mut);font-size:12px;padding:6px 16px 14px}
</style></head><body><div class="wrap"><div>
<div class="card"><div class="score"><div class="team"><span class="dot" style="background:var(--home)"></span><span id="hn"></span></div>
<div><div class="big"><span id="sh">0</span> : <span id="sa">0</span></div><div class="clock" id="clk">0'</div></div>
<div class="team"><span id="an"></span><span class="dot" style="background:var(--away)"></span></div></div>
<canvas id="c" width="1050" height="680"></canvas>
<div class="now" id="now">&nbsp;</div>
<div class="ctl"><button id="play">Play</button><select id="spd"><option value="1">1x</option><option value="4">4x</option><option value="12" selected>12x</option><option value="40">40x</option><option value="120">120x</option></select>
<input type="range" id="scrub" min="0" value="0" step="0.05"><button id="prev">Prev goal</button><button id="next">Next goal</button></div></div>
<div class="foot" id="foot"></div></div>
<div class="side"><div class="card" style="margin-bottom:14px"><h3>Match events</h3><div class="log" id="log"></div></div>
<div class="card"><h3>Match stats</h3><table id="stats"></table></div></div></div>
<script>
const R=__REPLAY__;
const E=R.events,N=E.length,W=105,H=68,cv=document.getElementById('c'),cx=cv.getContext('2d');
const S=cv.width/W;document.getElementById('hn').textContent=R.home;document.getElementById('an').textContent=R.away;
const T0=E[0].t,T1=E[N-1].t+0.3;let T=T0,playing=false,last=0;
const sc=document.getElementById('scrub');sc.min=T0;sc.max=T1;
const LABEL={pass:'passes',carry:'carries the ball',takeOn:'takes on a defender',shot:'shoots',foul:'foul',corner:'takes a corner',throwIn:'throw-in',goalKick:'goal kick',offside:'flagged offside',interception:'wins the ball',cross:'crosses',longBall:'plays a long ball',kickOff:'kicks off'};
const goals=[];for(let i=1;i<N;i++){if(E[i].score[0]+E[i].score[1]>E[i-1].score[0]+E[i-1].score[1])goals.push(i)}
// half-time = the kick-off that does not follow a goal
let H1=1e9;for(let i=2;i<N;i++){if(E[i].type==='kickOff'&&E[i].t>30&&!(E[i-1].score[0]+E[i-1].score[1]>E[i-2].score[0]+E[i-2].score[1])){H1=E[i].t;break}}
function mm(t){if(t<H1){return t>=45?'45+'+Math.floor(t-45)+"'":Math.floor(t)+"'"}const m=45+(t-H1);return m>=90?'90+'+Math.floor(m-90)+"'":Math.floor(m)+"'"}
const log=document.getElementById('log');
goals.forEach((i,k)=>{const g=R.goals[k]||{},who=g.player||E[i].player,team=(g.team===1)?R.away:R.home;const d=document.createElement('div');d.className='row goal';
 d.innerHTML='<span class="m">'+mm(E[i].t)+'</span><span>GOAL '+who+' ('+team+') '+E[i].score[0]+'-'+E[i].score[1]+'</span>';d.onclick=()=>{T=Math.max(T0,E[i].t-0.3);draw()};log.appendChild(d)});
if(!goals.length){log.innerHTML='<div class="row"><span>No goals in this match</span></div>'}
const rows=[['Goals','goals'],['Shots','shots'],['On target','shotsOnTarget'],['xG','xG'],['Passes','passes'],['Pass completion',null],['Take-ons','takeOns'],['Corners','corners'],['Fouls','fouls'],['Yellow cards','yellowCards'],['Offsides','offsides']];
const st=document.getElementById('stats');rows.forEach(([n,k])=>{const h=R.stats.home,a=R.stats.away;let x,y;
 if(k===null){x=Math.round(100*h.passesCompleted/Math.max(1,h.passes))+'%';y=Math.round(100*a.passesCompleted/Math.max(1,a.passes))+'%'}
 else if(k==='xG'){x=h.xG.toFixed(2);y=a.xG.toFixed(2)}else{x=h[k];y=a[k]}
 st.insertAdjacentHTML('beforeend','<tr><td>'+x+'</td><td>'+n+'</td><td>'+y+'</td></tr>')});
function idx(t){let lo=0,hi=N-1;while(lo<hi){const m=(lo+hi+1)>>1;if(E[m].t<=t)lo=m;else hi=m-1}return lo}
function pitch(){cx.fillStyle='#1c5a3a';cx.fillRect(0,0,cv.width,cv.height);for(let i=0;i<10;i++){if(i%2==0){cx.fillStyle='rgba(255,255,255,.025)';cx.fillRect(i*W/10*S,0,W/10*S,H*S)}}
 cx.strokeStyle='rgba(255,255,255,.55)';cx.lineWidth=2;const r=(x,y,w,h)=>cx.strokeRect(x*S,y*S,w*S,h*S);r(0,0,W,H);cx.beginPath();cx.moveTo(W/2*S,0);cx.lineTo(W/2*S,H*S);cx.stroke();
 cx.beginPath();cx.arc(W/2*S,H/2*S,9.15*S,0,7);cx.stroke();r(0,H/2-20.16,16.5,40.32);r(W-16.5,H/2-20.16,16.5,40.32);r(0,H/2-9.16,5.5,18.32);r(W-5.5,H/2-9.16,5.5,18.32);r(-1.5,H/2-3.66,1.5,7.32);r(W,H/2-3.66,1.5,7.32)}
function draw(){const i=idx(T),j=Math.min(N-1,i+1),a=i===j?0:Math.min(1,Math.max(0,(T-E[i].t)/Math.max(.001,E[j].t-E[i].t))),ei=E[i],ej=E[j];
 pitch();const lerp=(p,q)=>p+(q-p)*a;
 for(let k=0;k<22;k++){const x=lerp(ei.pos[2*k],ej.pos[2*k]),y=lerp(ei.pos[2*k+1],ej.pos[2*k+1]);cx.beginPath();cx.arc(x*S,y*S,k%11===0?8:7,0,7);cx.fillStyle=k<11?(k===0?'#2d6fb3':'#4da3ff'):(k===11?'#b04535':'#ff6b57');cx.fill();cx.strokeStyle='rgba(0,0,0,.45)';cx.lineWidth=1.5;cx.stroke();
  cx.fillStyle='#fff';cx.font='10px system-ui';cx.textAlign='center';cx.fillText(String(k%11+1),x*S,y*S+3.5)}
 const bx=lerp(ei.ball[0],ej.ball[0]),by=lerp(ei.ball[1],ej.ball[1]);cx.beginPath();cx.arc(bx*S,by*S,5,0,7);cx.fillStyle='#fff';cx.fill();cx.strokeStyle='#000';cx.lineWidth=1.2;cx.stroke();
 document.getElementById('sh').textContent=ei.score[0];document.getElementById('sa').textContent=ei.score[1];document.getElementById('clk').textContent=mm(T);
 const team=ei.team===0?R.home:R.away;document.getElementById('now').innerHTML='<b>'+(ei.player||'')+'</b> ('+team+') '+(LABEL[ei.type]||ei.type);sc.value=T;
 if(goals.some(g=>T>=E[g].t&&T<E[g].t+0.6)){cx.fillStyle='rgba(255,210,77,.9)';cx.font='bold 60px system-ui';cx.textAlign='center';cx.fillText('GOAL',cv.width/2,cv.height/2)}}
function loop(ts){if(playing){const dt=(ts-last)/1000;T+=dt*parseFloat(document.getElementById('spd').value)/60;if(T>=T1){T=T1;playing=false;document.getElementById('play').textContent='Replay'}draw()}last=ts;requestAnimationFrame(loop)}
document.getElementById('play').onclick=()=>{if(T>=T1)T=T0;playing=!playing;document.getElementById('play').textContent=playing?'Pause':'Play'};
sc.oninput=()=>{T=parseFloat(sc.value);draw()};
document.getElementById('next').onclick=()=>{const g=goals.find(g=>E[g].t-0.3>T+.05);if(g)T=Math.max(T0,E[g].t-.3);draw()};
document.getElementById('prev').onclick=()=>{const c=goals.filter(g=>E[g].t-0.3<T-.3);if(c.length)T=Math.max(T0,E[c[c.length-1]].t-.3);draw()};
document.getElementById('foot').textContent='Simulated by footsim (seed '+R.seed+'): every pass, take-on and shot is resolved from player attributes, pitch geometry and defender positions. This is one possible match, not a forecast.';
requestAnimationFrame(loop);draw();
</script></body></html>"""


def render_html(replay: dict) -> str:
    return TEMPLATE.replace("__REPLAY__", json.dumps(replay, separators=(",", ":")))


if __name__ == "__main__":
    from . import simulate as SIM

    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--home", default="Home")
    ap.add_argument("--away", default="Away")
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()
    rp = SIM.replay({"name": a.home}, {"name": a.away}, seed=a.seed)
    open(a.out, "w", encoding="utf-8").write(render_html(rp))
    print(f"wrote {a.out} ({len(rp['events'])} events, final {rp['final']})")
