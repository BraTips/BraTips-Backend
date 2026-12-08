"""Download StatsBomb open-data events and reduce them to the fields footsim needs (about 0.6 MB per match).

Run inside an empty folder:  python fetch_statsbomb.py   (needs outbound access to raw.githubusercontent.com)
Output: <tag>_<match_id>.json files + meta.json, consumed by statsbomb.py and the calibration targets.
StatsBomb open data licence: attribution required, see github.com/statsbomb/open-data.
"""
import json, urllib.request, os, time
from concurrent.futures import ThreadPoolExecutor
B="https://raw.githubusercontent.com/statsbomb/open-data/master/data/"
def get(p):
    for i in range(3):
        try: return json.load(urllib.request.urlopen(B+p, timeout=60))
        except Exception as e: err=e; time.sleep(1)
    raise err
def reduce(ev):
    out=[]
    for e in ev:
        t=e["type"]["name"]
        r={"t":t,"team":e.get("team",{}).get("name"),"p":e.get("player",{}).get("name"),"pos":e.get("position",{}).get("name"),
           "loc":e.get("location"),"m":e.get("minute"),"per":e.get("period"),"press":e.get("under_pressure",False)}
        if t=="Pass":
            x=e.get("pass",{}); r.update(end=x.get("end_location"),o=x.get("outcome",{}).get("name"),len=x.get("length"),cross=x.get("cross",False),thr=x.get("through_ball",False),pt=x.get("type",{}).get("name"))
        elif t=="Shot":
            x=e.get("shot",{}); r.update(xg=x.get("statsbomb_xg"),o=x.get("outcome",{}).get("name"),bp=x.get("body_part",{}).get("name"),st=x.get("type",{}).get("name"))
        elif t=="Dribble": r.update(o=e.get("dribble",{}).get("outcome",{}).get("name"))
        elif t=="Carry": r.update(end=e.get("carry",{}).get("end_location"))
        elif t=="Duel": r.update(o=e.get("duel",{}).get("outcome",{}).get("name"),dt=e.get("duel",{}).get("type",{}).get("name"))
        elif t=="Foul Committed": r.update(card=e.get("foul_committed",{}).get("card",{}).get("name"))
        elif t=="Starting XI": r.update(lineup=[(p["player"]["name"],p["position"]["name"]) for p in e["tactics"]["lineup"]],form=e["tactics"].get("formation"))
        if t in ("Pass","Shot","Dribble","Carry","Duel","Foul Committed","Starting XI","Interception","Clearance","Ball Recovery","Block","Miscontrol","Dispossessed","Foul Won","Offside"):
            out.append(r)
    return out
def job(a):
    tag,mid=a; fn=f"{tag}_{mid}.json"
    if os.path.exists(fn): return 1
    json.dump(reduce(get(f"events/{mid}.json")),open(fn,"w")); return 1
pl=get("matches/2/27.json"); pl.sort(key=lambda m:m["match_date"]); step=max(1,len(pl)//45)
jobs=[("pl",m["match_id"]) for m in pl[::step][:45]]
bar=get("matches/11/4.json"); jobs+=[("bar",m["match_id"]) for m in bar]
meta={"pl":{m["match_id"]:(m["home_team"]["home_team_name"],m["away_team"]["away_team_name"],m["home_score"],m["away_score"]) for m in pl},
      "bar":{m["match_id"]:(m["home_team"]["home_team_name"],m["away_team"]["away_team_name"],m["home_score"],m["away_score"]) for m in bar}}
json.dump(meta,open("meta.json","w"))
with ThreadPoolExecutor(8) as ex: print("done",sum(ex.map(job,jobs)))
