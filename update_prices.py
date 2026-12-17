#!/usr/bin/env python3
"""Strategy Desk Mobile: fetch daily closes (Yahoo Finance) and write data/prices.json.

Usage: python3 update_prices.py OUT.json            (live download)
       python3 update_prices.py OUT.json --raw DIR  (from saved Yahoo chart files d_<sym>.json)
Exits non-zero if anything looks wrong, so a failed run never replaces good data.
"""
import datetime as dt, json, os, sys, time, urllib.request
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
SYMS = {"QQQ": 6800, "^GSPC": 24000, "^IXIC": 13800, "TLT": 6000}  # minimum history lengths
EPOCH = dt.date(1970, 1, 1)


def fetch(sym):
    q, last = sym.replace("^", "%5E"), None
    for i in range(6):
        host = "query2" if i % 2 == 0 else "query1"
        url = f"https://{host}.finance.yahoo.com/v8/finance/chart/{q}?period1=-1500000000&period2=9999999999&interval=1d&includePrePost=false"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:  # retry with back-off, alternating hosts
            last = e
            time.sleep(3 * (i + 1))
    raise SystemExit(f"{sym}: download failed: {last}")


def bars(j):
    r = j["chart"]["result"][0]
    out = {}
    for t, c in zip(r["timestamp"], r["indicators"]["quote"][0]["close"]):
        if c is None or c <= 0:
            continue
        out[dt.datetime.fromtimestamp(t, NY).date()] = c
    now = dt.datetime.now(NY)
    if now.date() in out and (now.hour, now.minute) < (16, 30):
        del out[now.date()]  # today's bar is not a close yet
    return sorted(out.items())


def main():
    out_path = sys.argv[1]
    raw = sys.argv[sys.argv.index("--raw") + 1] if "--raw" in sys.argv else None
    lines, lasts = [], []
    for sym, need in SYMS.items():
        j = json.load(open(os.path.join(raw, f"d_{sym.replace('^', '%5E')}.json"))) if raw else fetch(sym)
        b = bars(j)
        if len(b) < need:
            raise SystemExit(f"{sym}: only {len(b)} days of history")
        days = [(d - EPOCH).days for d, _ in b]
        lines.append({"sym": sym, "t0": days[0], "dd": [b2 - b1 for b1, b2 in zip(days, days[1:])],
                      "c": [round(c, 4) for _, c in b]})
        lasts.append(b[-1][0])
        if not raw:
            time.sleep(1)
    if (max(lasts) - min(lasts)).days > 5:
        raise SystemExit(f"series end on different days: {lasts}")
    if not raw and (dt.date.today() - max(lasts)).days > 7:
        raise SystemExit(f"latest close {max(lasts)} is more than a week old")
    meta = {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "asof": max(lasts).isoformat(),
            "source": "Yahoo Finance daily closes"}
    tmp = out_path + ".tmp"
    with open(tmp, "w") as f:
        f.write("[\n" + json.dumps(meta, separators=(",", ":")))
        for rec in lines:
            f.write(",\n" + json.dumps(rec, separators=(",", ":")))
        f.write("\n]\n")
    os.replace(tmp, out_path)
    print("ok", meta["asof"], os.path.getsize(out_path), "bytes")


if __name__ == "__main__":
    main()
