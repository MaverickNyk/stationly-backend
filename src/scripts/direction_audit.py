#!/usr/bin/env python3
"""
Direction-name audit: what is each direction of each rail line CALLED at each
station ("Westbound", "Northbound", ...), per TfL's own platform signs?

Builds the answer for every (line, station, direction) on all 20 rail lines from
three independent TfL sources, cross-checks them, and compares the result with
what our code says. This is the audit behind src/services/directionSignsSeed.ts
(2026-12-04). Full write-up: docs/DIRECTION_NAMES.md.

    python3 -I src/scripts/direction_audit.py fetch  WORKDIR
    python3 -I src/scripts/direction_audit.py build  WORKDIR          # writes WORKDIR/truth.csv
    python3 -I src/scripts/direction_audit.py check  WORKDIR          # truth vs src/services/directionSignsSeed.ts
    python3 -I src/scripts/direction_audit.py seed   WORKDIR          # regenerate the seed file
    STATIONLY_API_KEY=... python3 -I src/scripts/direction_audit.py sweep  WORKDIR https://staging-api.stationly.co.uk
    STATIONLY_API_KEY=... python3 -I src/scripts/direction_audit.py boards WORKDIR https://staging-api.stationly.co.uk

  fetch  downloads, into WORKDIR (keep it outside the repo):
         - arr_<line>.json   TfL /Line/{id}/Arrivals (live; RUN IN THE DAYTIME,
                             ideally a weekday peak: at night there are ~100
                             trains instead of ~4,400 and most stations go unseen)
         - seq/<line>_<dir>.json  TfL /Line/{id}/Route/Sequence/{inbound|outbound}
         - stationdata/x/*.csv    TfL station data (Platforms.csv: each platform's
                             CardinalDirection; PlatformServices.csv: lines and
                             DirectionTowards per platform)
  build  derives the answer. Sources, in order of trust:
         1. live sign      - compass word in live platform names
                             ("Westbound - Platform 1"); >= 90% of >= 2 trains
         2. live platform # - live platform NUMBER looked up in station data
                             (agreed with 1 on 548/548 in the 2026-12-04 run)
         3. opposite        - opposite of the other direction's word (1 or 2)
         4. station-data destinations - which platform's listed destinations
                             lie ahead on TfL's route sequence
         5. only platform word - every platform for the line there has one word
         6. neighbours agree - nearest decided stations either side on the branch
         plus the hand-checked OVERRIDES below.
         "offered" = directions the picker shows (station is not the last stop of
         that direction's sequence: at a terminus only the departing side).
  check  prints every offered entry where the seed disagrees. Must print 0.
  seed   rewrites src/services/directionSignsSeed.ts from truth (offered only).
  sweep  asks a running backend's picker (/lines/{id}/route) for every station
         and compares `directionName` with truth. Must print "wrong 0".
  boards asks a running backend for every station's live board and checks each
         train is on the board of the picker option that reaches its
         destination. Live data: a handful of TfL mislabels can remain.

No dependencies beyond the standard library. Run with -I (isolated) since it
reads downloaded data.
"""
import collections
import csv
import glob
import gzip
import io
import json
import os
import re
import sys
import time
import urllib.request
import zipfile

LINES = ("bakerloo central circle district hammersmith-city jubilee metropolitan northern piccadilly "
         "victoria waterloo-city tram dlr elizabeth liberty lioness mildmay suffragette weaver windrush").split()
WORDS = ("Northbound", "Southbound", "Eastbound", "Westbound")
OPP = {"Northbound": "Southbound", "Southbound": "Northbound", "Eastbound": "Westbound", "Westbound": "Eastbound"}
OTHER = {"inbound": "outbound", "outbound": "inbound"}
LEARN_SHARE = 0.9  # mirrors LEARN_SHARE in directionSignService.ts

# Hand-checked cases the sources cannot settle. Each was reviewed on 2026-12-04.
OVERRIDES = {
    # One platform for both directions; use the line's travel direction, matching
    # Romford (Westbound towards Romford) and Upminster.
    ("liberty", "910GEMRSPKH", "inbound"): ("Westbound", "override: single platform, towards Romford"),
    ("liberty", "910GEMRSPKH", "outbound"): ("Eastbound", "override: single platform, towards Upminster"),
    # Shares platforms 1-4 with the Circle. The live vote was split 2-1 by trains
    # reversing in bay platforms 3-4 (signed Westbound); the through platform for
    # Edgware Road is 2 (Eastbound), as for the Circle.
    ("district", "940GZZLUHSK", "inbound"): ("Westbound", "override: Circle's words on shared platforms"),
    ("district", "940GZZLUHSK", "outbound"): ("Eastbound", "override: Circle's words on shared platforms"),
    # DLR junctions where ONE TfL direction leaves from two differently signed
    # platforms (one per branch). No single word is right for both branches; the
    # word is the sign of the platform serving the stop the picker's label names
    # ("<word> towards <stop>"), so the label is true as written. Each board row
    # still shows its own platform ("Platform 1 (Eastbound)").
    ("dlr", "940GZZDLPOP", "inbound"): ("Northbound", "override: junction, platform for Stratford (Bank/Tower Gateway: Westbound)"),
    ("dlr", "940GZZDLPOP", "outbound"): ("Eastbound", "override: junction, platform for Beckton (Canary Wharf: Southbound)"),
    ("dlr", "940GZZDLWIQ", "inbound"): ("Northbound", "override: junction, platform for Stratford (Bank: Westbound)"),
    ("dlr", "940GZZDLSTD", "outbound"): ("Southbound", "override: junction, platform for Woolwich Arsenal (Canary Wharf: Westbound)"),
    ("dlr", "940GZZDLCGT", "outbound"): ("Eastbound", "override: junction, platform for Beckton (some Woolwich trains: Southbound)"),
    # Station-data destinations (source 4) said Westbound; the 2026-12-04 daytime
    # survey read "Northbound" on live trains, as at Chorleywood and Rickmansworth.
    ("metropolitan", "940GZZLUCAL", "inbound"): ("Northbound", "override: live survey sign (station data misled)"),
    ("metropolitan", "940GZZLUCAL", "outbound"): ("Southbound", "override: opposite of live survey sign"),
    # Terminus: every train leaves towards Bank.
    ("waterloo-city", "940GZZLUWLO", "outbound"): ("Eastbound", "override: terminus, all trains leave towards Bank"),
    ("waterloo-city", "940GZZLUWLO", "inbound"): ("Westbound", "override: terminus arrival side"),
}
# District shares both platforms with the Circle here; take the Circle's word for
# the Circle direction with the same next stop.
SHARED_WITH_CIRCLE = ("940GZZLUBWT", "940GZZLUNHG")


def get(url, timeout=90):
    req = urllib.request.Request(url, headers={"User-Agent": "stationly-direction-audit", "Accept-Encoding": "gzip"})
    raw = urllib.request.urlopen(req, timeout=timeout).read()
    try:
        return gzip.decompress(raw)
    except OSError:
        return raw


def fetch(work):
    os.makedirs(f"{work}/seq", exist_ok=True)
    for line in LINES:
        open(f"{work}/arr_{line}.json", "wb").write(get(f"https://api.tfl.gov.uk/Line/{line}/Arrivals"))
        for d in ("inbound", "outbound"):
            open(f"{work}/seq/{line}_{d}.json", "wb").write(
                get(f"https://api.tfl.gov.uk/Line/{line}/Route/Sequence/{d}?excludeCrowding=true"))
            time.sleep(0.25)
    z = zipfile.ZipFile(io.BytesIO(get("https://api.tfl.gov.uk/stationdata/tfl-stationdata-detailed.zip")))
    for name in ("Platforms.csv", "PlatformServices.csv"):
        os.makedirs(f"{work}/stationdata/x", exist_ok=True)
        open(f"{work}/stationdata/x/{name}", "wb").write(z.read(name))
    n = sum(len(json.load(open(f))) for f in glob.glob(f"{work}/arr_*.json"))
    print(f"fetched: {n} live arrivals, {len(LINES) * 2} route sequences, station data")
    if n < 2000:
        print("WARNING: few trains running; run again in the daytime before trusting 'build'.")


def word_in(name):
    m = re.search(r"\b(north|south|east|west)bound\b", name or "", re.I)
    return m.group(1).capitalize() + "bound" if m else None


def norm(n):
    n = n.lower().replace("&", "and").replace("st.", "st").replace("'", "")
    n = re.sub(r"\(.*?\)", "", n)
    n = re.sub(r"\b(underground|rail|dlr|tram|elizabeth line|overground)?\s*(station|stop)\b", "", n)
    return re.sub(r"\s+", " ", n).strip()


def platno(name):
    m = re.search(r"Platform\s+(\w+)", name or "")
    return (m.group(1) if m else (name or "").strip()).lstrip("0").upper()


def build(work):
    arrivals = [a for f in glob.glob(f"{work}/arr_*.json") for a in json.load(open(f))]
    # --- station data: (stop, line) -> {word: {destination tokens}}, (stop, line, platform no) -> word
    plat = {r["UniqueId"]: r for r in csv.DictReader(open(f"{work}/stationdata/x/Platforms.csv", encoding="utf-8-sig"))}
    words = collections.defaultdict(lambda: collections.defaultdict(set))
    by_number = {}
    for r in csv.DictReader(open(f"{work}/stationdata/x/PlatformServices.csv", encoding="utf-8-sig")):
        p = plat.get(r["PlatformUniqueId"])
        w = (p or {}).get("CardinalDirection", "").strip()
        if w not in WORDS:
            continue
        key = (r["StopAreaNaptanCode"], r["Line"])
        words[key].setdefault(w, set())
        for t in re.split(r",\s*|\s+and\s+|\s*/\s*|\s+or\s+", r["DirectionTowards"] or ""):
            if t.strip():
                words[key][w].add(norm(t))
        by_number[(r["StopAreaNaptanCode"], r["Line"], p["PlatformNumber"].strip().lstrip("0").upper())] = w
    # --- route sequences
    names, seqs, ahead, behind, offered = {}, collections.defaultdict(list), collections.defaultdict(set), collections.defaultdict(set), set()
    for line in LINES:
        for d in ("inbound", "outbound"):
            for seq in json.load(open(f"{work}/seq/{line}_{d}.json")).get("stopPointSequences", []):
                ids = [(s.get("stationId") or s["id"], s["name"]) for s in seq["stopPoint"]]
                seqs[(line, d)].append([i for i, _ in ids])
                for i, (sid, nm) in enumerate(ids):
                    names[sid] = nm
                    ahead[(sid, line, d)] |= {norm(n) for _, n in ids[i + 1:]}
                    behind[(sid, line, d)] |= {norm(n) for _, n in ids[:i]}
                    if i < len(ids) - 1:
                        offered.add((line, sid, d))
    keys = set(ahead)
    # --- 1. live signs and 2. live platform numbers (majority >= LEARN_SHARE of >= 2)
    def tally(fn):
        c = collections.defaultdict(collections.Counter)
        for a in arrivals:
            d = (a.get("direction") or "").lower()
            if d not in OTHER or a.get("destinationNaptanId") == a.get("naptanId"):
                continue
            w = fn(a)
            if w:
                c[(a["naptanId"], a["lineId"], d)][w] += 1
        out = {}
        for k, cnt in c.items():
            w, n = cnt.most_common(1)[0]
            if n >= 2 and n >= sum(cnt.values()) * LEARN_SHARE:
                out[k] = w
        # a station whose two directions came out the same word is contradictory
        same = [k for k in out if out.get((k[0], k[1], OTHER[k[2]])) == out[k]]
        for k in same:
            out.pop(k, None)
        return out
    live = tally(lambda a: word_in(a.get("platformName")))
    platnum = tally(lambda a: by_number.get((a["naptanId"], a["lineId"], platno(a.get("platformName")))))
    # --- 4. station-data destinations vs route
    def hit(tok, pool):
        return any(tok == n or tok in n or n in tok for n in pool if len(n) > 2)
    def by_destinations(k):
        ws = words.get((k[0], k[1]), {})
        sc = {w: sum(hit(t, ahead[k] - behind[k]) for t in toks) - sum(hit(t, behind[k] - ahead[k]) for t in toks)
              for w, toks in ws.items()}
        best = sorted(sc.items(), key=lambda x: -x[1])
        if best and best[0][1] > 0 and (len(best) == 1 or best[0][1] > best[1][1]):
            return best[0][0]
        return None
    ev = {}
    for k in keys:
        if k in live: ev[k] = (live[k], "live sign")
        elif k in platnum: ev[k] = (platnum[k], "live platform #")
    for k in keys:
        if k in ev: continue
        o = ev.get((k[0], k[1], OTHER[k[2]])); ws = set(words.get((k[0], k[1]), {}))
        if o and OPP[o[0]] in ws and len(ws) == 2: ev[k] = (OPP[o[0]], "opposite of " + o[1])
        else:
            w = by_destinations(k)
            if w: ev[k] = (w, "station-data destinations")
    final = dict(ev)
    for (line, d), branches in seqs.items():
        for ids in branches:
            for i, sid in enumerate(ids):
                k = (sid, line, d)
                if k in final: continue
                ws = set(words.get((sid, line), {}))
                if len(ws) == 1: final[k] = (next(iter(ws)), "only platform word"); continue
                prev = next((ev[(x, line, d)][0] for x in reversed(ids[:i]) if (x, line, d) in ev), None)
                nxt = next((ev[(x, line, d)][0] for x in ids[i + 1:] if (x, line, d) in ev), None)
                c = {w for w in (prev, nxt) if w}
                if ws: c &= ws
                if len(c) == 1: final[k] = (c.pop(), "neighbours agree")
    for k in keys:
        if k in final: continue
        o = final.get((k[0], k[1], OTHER[k[2]]))
        if o and OPP[o[0]] in set(words.get((k[0], k[1]), {})): final[k] = (OPP[o[0]], "opposite of " + o[1])
    # shared platforms, then hand-checked overrides
    nxt_stop = collections.defaultdict(set)
    for (line, d), branches in seqs.items():
        for ids in branches:
            for i, sid in enumerate(ids[:-1]): nxt_stop[(line, sid, d)].add(ids[i + 1])
    for stop in SHARED_WITH_CIRCLE:
        for d in OTHER:
            for cd in OTHER:
                if nxt_stop[("district", stop, d)] & nxt_stop[("circle", stop, cd)] and (stop, "circle", cd) in final:
                    final[(stop, "district", d)] = (final[(stop, "circle", cd)][0], f"shares Circle platform ({cd})")
    for (line, stop, d), v in OVERRIDES.items():
        final[(stop, line, d)] = v
    rows = []
    for (sid, line, d) in sorted(keys, key=lambda k: (k[1], names.get(k[0], ""), k[2])):
        w, src = final.get((sid, line, d), ("", "UNDECIDED"))
        rows.append({"line": line, "station_id": sid, "station": names.get(sid, sid), "direction": d,
                     "offered_in_picker": "yes" if (line, sid, d) in offered else "no (terminus arrival side)",
                     "sign": w, "source": src})
    with open(f"{work}/truth.csv", "w", newline="") as f:
        wr = csv.DictWriter(f, fieldnames=list(rows[0])); wr.writeheader(); wr.writerows(rows)
    src = collections.Counter(r["source"].split(" (")[0].split(":")[0] for r in rows if r["offered_in_picker"] == "yes")
    und = [r for r in rows if r["source"] == "UNDECIDED" and r["offered_in_picker"] == "yes"]
    print(f"{len(rows)} line-station-directions, {sum(r['offered_in_picker'] == 'yes' for r in rows)} offered; "
          f"undecided offered: {len(und)}")
    for s_, n in src.most_common(): print(f"  {n:5}  {s_}")
    for r in und: print("  UNDECIDED", r["line"], r["station"], r["direction"])


def load_truth(work):
    return list(csv.DictReader(open(f"{work}/truth.csv")))


def load_seed(path):
    s = open(path).read()
    return json.loads(s[s.index("= {") + 2:s.rindex(";")])


def check(work, seed_path="src/services/directionSignsSeed.ts"):
    seed = load_seed(seed_path); bad = 0; n = 0
    for r in load_truth(work):
        if r["offered_in_picker"] != "yes": continue
        n += 1
        got = seed.get(r["line"], {}).get(r["station_id"], {}).get(r["direction"])
        if got != r["sign"]:
            bad += 1; print(f"  {r['line']:16} {r['station'][:34]:34} {r['direction']:8} seed {got}  sign {r['sign']} [{r['source']}]")
    print(f"offered {n}; seed disagrees on {bad}")


def seed(work, seed_path="src/services/directionSignsSeed.ts"):
    out = collections.defaultdict(dict)
    for r in load_truth(work):
        if r["offered_in_picker"] == "yes" and r["sign"]:
            out[r["line"]].setdefault(r["station_id"], {})[r["direction"]] = r["sign"]
    out = {l: {s: dict(sorted(out[l][s].items())) for s in sorted(out[l])} for l in sorted(out)}
    s = open(seed_path).read()
    head = s[:s.index("export const SEED_SIGNS")]
    open(seed_path, "w").write(head + "export const SEED_SIGNS: SignMap = " + json.dumps(out, indent=4) + ";\n")
    print("seed rewritten:", sum(len(e) for st in out.values() for e in st.values()), "entries")


def api(base, path):
    req = urllib.request.Request(f"{base}/api/v1{path}", headers={
        "X-Stationly-Key": os.environ.get("STATIONLY_API_KEY", ""),
        "User-Agent": "stationly-direction-audit", "Accept-Encoding": "gzip"})
    raw = urllib.request.urlopen(req, timeout=60).read()
    try: raw = gzip.decompress(raw)
    except OSError: pass
    return json.loads(raw)


def picker_mode(line):
    over = {"liberty", "lioness", "mildmay", "suffragette", "weaver", "windrush"}
    return {"tram": "tram", "dlr": "dlr", "elizabeth": "elizabeth-line"}.get(line, "overground" if line in over else "tube")


def boards(work, base):
    """Is every live train on the board of the picker option that goes there?

    For each (line, station) the picker's options list the stops each direction
    reaches (destination chips + every stop of every pattern). A train with a
    destination reached by only ONE option must be on that option's board.
    "WRONG board" = it is on the other one. Trains with no destination
    ("Check Front of Train") and destinations reached both ways (loops) or by
    neither (off the picker's route) are counted but not judged.
    """
    pairs = sorted({(r["line"], r["station_id"], r["station"]) for r in load_truth(work)})
    preds, res, wrong = {}, collections.Counter(), collections.Counter()
    for line, sid, name in pairs:
        try:
            if sid not in preds: preds[sid] = api(base, f"/stations/predictions/{sid}")
            opts = api(base, f"/lines/{line}/route?station={sid}&mode={picker_mode(line)}")
        except Exception as e:
            res["errors"] += 1; continue
        reach = {}
        for o in opts if isinstance(opts, list) else []:
            ids = {x.get("id") for x in o.get("destinations", [])}
            for p in o.get("patterns", []):
                ids.add(p.get("terminusId")); ids |= {x.get("id") for x in p.get("stops", [])}
            reach[o["id"]] = ids
        dirs = ((preds[sid].get("lines") or {}).get(line) or {}).get("dirs") or {}
        for d, dd in dirs.items():
            other = "outbound" if d == "inbound" else "inbound"
            for p in dd.get("preds", []):
                dest = p.get("destId")
                if not dest or dest == "unknown": res["no destination"] += 1; continue
                here, there = dest in reach.get(d, set()), dest in reach.get(other, set())
                if here and not there: res["right board"] += 1
                elif there and not here: res["WRONG board"] += 1; wrong[(line, name[:34], d)] += 1
                elif here and there: res["reached both ways"] += 1
                else: res["destination not on picker"] += 1
        time.sleep(0.05)
    for k, n in wrong.most_common(): print(f"  {n:4} WRONG {k[0]} {k[1]} on {k[2]}")
    print(dict(res))
    print(f"{len(wrong)} line-station-directions with trains on the wrong board")


def sweep(work, base):
    truth = {(r["line"], r["station_id"], r["direction"]): r for r in load_truth(work)}
    ok = bad = err = 0
    for line, sid in sorted({(k[0], k[1]) for k in truth}):
        try:
            opts = api(base, f"/lines/{line}/route?station={sid}&mode={picker_mode(line)}")
        except Exception as e:
            err += 1; print("  ERROR", line, sid, e); continue
        for o in opts if isinstance(opts, list) else []:
            t = truth.get((line, sid, o.get("id")))
            if not t or not t["sign"]: continue
            if o.get("directionName") == t["sign"]: ok += 1
            else: bad += 1; print(f"  WRONG {line} {t['station']} {o.get('id')}: shows {o.get('directionName')}, sign {t['sign']}")
        time.sleep(0.1)
    print(f"picker options checked {ok + bad}: correct {ok}, wrong {bad}, errors {err}")


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] not in ("fetch", "build", "check", "seed", "sweep", "boards"):
        print(__doc__); sys.exit(2)
    cmd, work = sys.argv[1], sys.argv[2]
    {"fetch": lambda: fetch(work), "build": lambda: build(work), "check": lambda: check(work),
     "seed": lambda: seed(work), "sweep": lambda: sweep(work, sys.argv[3]),
     "boards": lambda: boards(work, sys.argv[3])}[cmd]()
