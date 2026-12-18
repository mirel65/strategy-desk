#!/usr/bin/env python3
"""Build data.json for the S&P 500 / Nasdaq trend dashboard.

Sources (all public, no key):
  - Yahoo Finance weekly bars: ^GSPC (1927+), ^IXIC (1971+), ^NDX (1985+), ^SP500TR (1988+)
  - Shiller monthly S&P data (github.com/datasets/s-and-p-500): pre-1928 prices, dividends, CPI
  - FRED: CPIAUCSL (CPI, 1947+), USREC (NBER recessions)

Usage:  python3 build_data.py [previous_data.json] > data.json
If a previous data.json is given, its "ideas" history is carried over.
"""
import csv, io, json, sys, datetime as dt, urllib.request

UA = {"User-Agent": "Mozilla/5.0"}


def get(url, tries=4):
    """Fetch with curl (respects the environment proxy / CA bundle); retries on failure."""
    import subprocess, time
    ua = ["-A", "Mozilla/5.0"] if "yahoo" in url else []
    err = None
    for i in range(tries):
        p = subprocess.run(["curl", "-sSfL", "--max-time", "60", *ua, url], capture_output=True)
        if p.returncode == 0 and p.stdout:
            return p.stdout.decode()
        err = p.stderr.decode()
        time.sleep(3 * (i + 1))
    raise RuntimeError(f"fetch failed for {url}: {err}")


def yahoo_weekly(sym):
    url = (f"https://query2.finance.yahoo.com/v8/finance/chart/{sym}"
           "?period1=-1500000000&period2=9999999999&interval=1wk")
    r = json.loads(get(url))["chart"]["result"][0]
    # Use each timestamp's own New York offset (EST/EDT); a single current
    # gmtoffset mislabels every bar from the other half of the DST year.
    from zoneinfo import ZoneInfo
    ny = ZoneInfo("America/New_York")
    last_mkt = dt.datetime.fromtimestamp(r["meta"]["regularMarketTime"], ny).date()
    out = []
    for ts, c in zip(r["timestamp"], r["indicators"]["quote"][0]["close"]):
        if c is None:
            continue
        wk = dt.datetime.fromtimestamp(ts, ny).date()
        wk = wk - dt.timedelta(days=wk.weekday())          # Monday of that week
        label = min(wk + dt.timedelta(days=4), last_mkt)   # week-ending Friday (or last trading day)
        out.append((label, float(c)))
    # de-dup (keep last value per label)
    d = {}
    for k, v in out:
        d[k] = v
    return sorted(d.items()), last_mkt


def fred(series):
    rows = list(csv.reader(io.StringIO(get(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series}"))))[1:]
    out = []
    for d, v in rows:
        try:
            out.append((dt.date.fromisoformat(d), float(v)))
        except ValueError:
            pass
    return out


def shiller():
    rows = list(csv.DictReader(io.StringIO(get(
        "https://raw.githubusercontent.com/datasets/s-and-p-500/main/data/data.csv"))))
    out = []
    for r in rows:
        out.append(dict(d=dt.date.fromisoformat(r["Date"]), p=float(r["SP500"] or 0),
                        div=float(r["Dividend"] or 0), cpi=float(r["Consumer Price Index"] or 0)))
    return out


def mkey(d):
    return (d.year, d.month)


def rnd(x):
    if x is None:
        return None
    return round(x, 4 if abs(x) < 10 else 3 if abs(x) < 1000 else 2)


def main():
    prev_ideas = []
    if len(sys.argv) > 1:
        try:
            prev_ideas = json.load(open(sys.argv[1])).get("ideas", [])
        except Exception as e:  # noqa
            print("warn: could not read previous ideas:", e, file=sys.stderr)

    sh = shiller()
    # ---- CPI: FRED from 1947, Shiller before (spliced) ----
    cpi_f = {mkey(d): v for d, v in fred("CPIAUCSL")}
    sh_cpi = {mkey(r["d"]): r["cpi"] for r in sh if r["cpi"] > 0}
    scale = cpi_f[(1947, 1)] / sh_cpi[(1947, 1)]
    cpi = {k: v * scale for k, v in sh_cpi.items() if k < (1947, 1)}
    cpi.update(cpi_f)
    cpi_keys = sorted(cpi)
    cpi_last_key = cpi_keys[-1]
    cpi_last = cpi[cpi_last_key]

    def cpi_at(d):
        k = mkey(d)
        while k not in cpi and k > cpi_keys[0]:
            # fall back to the latest available month <= k
            if k > cpi_last_key:
                return cpi_last
            y, m = k
            k = (y, m - 1) if m > 1 else (y - 1, 12)
        return cpi.get(k, cpi[cpi_keys[0]])

    # dividend yield by month (Shiller, trailing-12m dividend / price)
    dy = {mkey(r["d"]): r["div"] / r["p"] for r in sh if r["div"] > 0 and r["p"] > 0}

    def build(sym, prefix_shiller=False, tr_sym=None):
        wk, last = yahoo_weekly(sym)
        pts = [(d, p, "w") for d, p in wk]
        if prefix_shiller:
            first_d, first_p = wk[0]
            anchor = next(r for r in sh if mkey(r["d"]) == mkey(first_d))
            k = first_p / anchor["p"]
            pre = [(r["d"], r["p"] * k, "m") for r in sh if r["d"] < dt.date(first_d.year, first_d.month, 1)]
            pts = pre + pts
        out = dict(d=[], p=[], r=[])
        # total return
        tr = None
        if tr_sym:
            trw, _ = yahoo_weekly(tr_sym)
            trmap = dict(trw)
            tr_start = trw[0][0]
            tr, trv, prev = [], None, None
            for d, p, f in pts:
                if trv is None:
                    trv = p
                elif d >= tr_start and d in trmap and prev_d in trmap:
                    trv *= trmap[d] / trmap[prev_d]
                else:
                    y = dy.get(mkey(d)) or dy.get(mkey(prev_d)) or 0.0
                    per = 12 if f == "m" else 52
                    trv *= (p / prev) * (1 + y / per)
                tr.append(trv)
                prev, prev_d = p, d
        for i, (d, p, f) in enumerate(pts):
            c = cpi_at(d)
            out["d"].append(d.isoformat())
            out["p"].append(rnd(p))
            out["r"].append(rnd(p * cpi_last / c))
        if tr:
            # rebase TR so it starts at the same level as price
            out["tr"] = [rnd(v) for v in tr]
            out["rtr"] = [rnd(v * cpi_last / cpi_at(dt.date.fromisoformat(d))) for v, d in zip(tr, out["d"])]
        out["monthlyUntil"] = pts[0][0].isoformat() if not prefix_shiller else next(
            d for d, p, f in pts if f == "w").isoformat()
        out["last"] = last.isoformat()
        return out

    data = dict(
        generated=dt.datetime.utcnow().replace(microsecond=0).isoformat() + "Z",
        cpiThrough=f"{cpi_last_key[0]}-{cpi_last_key[1]:02d}",
        series=dict(
            spx=dict(name="S&P 500", short="S&P", **build("%5EGSPC", prefix_shiller=True, tr_sym="%5ESP500TR")),
            ixic=dict(name="Nasdaq Composite", short="Nasdaq", **build("%5EIXIC")),
            ndx=dict(name="Nasdaq-100", short="NDX", **build("%5ENDX")),
        ),
    )
    # recessions
    rec, start = [], None
    for d, v in fred("USREC"):
        if v == 1 and start is None:
            start = d
        if v == 0 and start is not None:
            rec.append([start.isoformat(), (d - dt.timedelta(days=1)).isoformat()])
            start = None
    if start:
        rec.append([start.isoformat(), None])
    data["recessions"] = [r for r in rec if r[0] >= "1870-01-01"]
    data["ideas"] = prev_ideas
    json.dump(data, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
