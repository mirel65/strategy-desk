/* Strategy Desk rule engine (browser + Node). Port of the Windows app's engine.go/report.go.
   Bear Exit + Treasuries decides IN or OUT; while IN the money is split into a Steady half
   (S&P 500 vs its rolling 50-year line) and a Brake half (Nasdaq Composite vs its line since
   5 Feb 1971). At a Bear Exit sell signal the two-step sale sells half, and the rest five
   sessions later if still out. Signals use closes; a switch is traded at the next session. */
(function (root) {
  'use strict';
  // ---------- dates: whole days since 1970-01-01 ----------
  const DAY = 86400000;
  const ymd = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / DAY);
  const toDate = d => new Date(d * DAY);
  const iso = d => toDate(d).toISOString().slice(0, 10);
  const wd = d => toDate(d).getUTCDay();
  const ymOf = d => { const t = toDate(d); return t.getUTCFullYear() * 12 + t.getUTCMonth(); };
  const ymEnd = ym => Math.round(Date.UTC(Math.floor(ym / 12), ym % 12 + 1, 1) / DAY) - 1;
  const nextWeekday = d => { d++; while (wd(d) === 0 || wd(d) === 6) d++; return d; };
  const mondayOf = d => d - ((wd(d) + 6) % 7);
  const HOL = new Set(['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
    '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
    '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25']);
  const nextSession = d => { d = nextWeekday(d); while (HOL.has(iso(d))) d = nextWeekday(d); return d; };
  const addSessions = (d, n) => { for (let i = 0; i < n; i++) d = nextSession(d); return d; };
  const atOrBefore = (s, d) => { let lo = 0, hi = s.d.length; while (lo < hi) { const m = (lo + hi) >> 1; if (s.d[m] > d) hi = m; else lo = m + 1; } return lo - 1; };

  const steadyOrigin = ymd(1871, 1, 31), brakeOrigin = ymd(1971, 2, 5);
  const years = (d, o) => (d - o) / 365.25;

  function prefix(xs, ys) {
    const n = xs.length, p = { n: new Float64Array(n + 1), x: new Float64Array(n + 1), y: new Float64Array(n + 1), xx: new Float64Array(n + 1), xy: new Float64Array(n + 1) };
    for (let i = 0; i < n; i++) {
      p.n[i + 1] = p.n[i] + 1; p.x[i + 1] = p.x[i] + xs[i]; p.y[i + 1] = p.y[i] + ys[i];
      p.xx[i + 1] = p.xx[i] + xs[i] * xs[i]; p.xy[i + 1] = p.xy[i] + xs[i] * ys[i];
    }
    p.fit = (i0, i1) => {
      const n = p.n[i1] - p.n[i0], sx = p.x[i1] - p.x[i0], sy = p.y[i1] - p.y[i0], sxx = p.xx[i1] - p.xx[i0], sxy = p.xy[i1] - p.xy[i0];
      const mx = sx / n, my = sy / n, b = (sxy - n * mx * my) / (sxx - n * mx * mx);
      return [my - b * mx, b];
    };
    return p;
  }

  // Steady line: 600 month-end S&P closes ending with the month before the latest month-end on or before d.
  function steadyLines(spx) {
    const ym0 = ymOf(spx.d[0]), last = new Map(); let maxYM = ym0;
    spx.d.forEach((d, i) => { const ym = ymOf(d); last.set(ym, spx.c[i]); if (ym > maxYM) maxYM = ym; });
    const xs = [], ys = []; let prev = 0;
    for (let ym = ym0; ym <= maxYM; ym++) {
      const c = last.has(ym) ? last.get(ym) : prev; prev = c;
      xs.push(years(ymEnd(ym), steadyOrigin)); ys.push(Math.log(c));
    }
    const p = prefix(xs, ys), n = xs.length;
    return d => {
      const ym = ymOf(d); let ended = ym - 1;
      if (ymOf(nextWeekday(d)) !== ym) ended = ym;
      const j1 = ended - 1 - ym0 + 1, j0 = j1 - 600;
      if (j0 < 0 || j1 > n) return 0;
      const [a, b] = p.fit(j0, j1);
      return Math.exp(a + b * years(d, steadyOrigin));
    };
  }

  // Brake line: Composite weekly closes since 1971, cumulative fit through the week before the latest Friday.
  function brakeLines(ixic) {
    const fr = [], xs = [], ys = [];
    ixic.d.forEach((d, i) => {
      const f = mondayOf(d) + 4;
      if (fr.length && fr[fr.length - 1] === f) { ys[ys.length - 1] = Math.log(ixic.c[i]); return; }
      fr.push(f); xs.push(years(f, brakeOrigin)); ys.push(Math.log(ixic.c[i]));
    });
    const p = prefix(xs, ys);
    return d => {
      let lo = 0, hi = fr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (fr[m] > d) hi = m; else lo = m + 1; }
      const n = lo - 1;
      if (n < 260) return 0;
      const [a, b] = p.fit(0, n);
      return Math.exp(a + b * years(d, brakeOrigin));
    };
  }

  function runHalf(s, line, up, down) { // up: step-down threshold, down: back threshold
    const n = s.d.length, h = { line: new Float64Array(n), dev: new Float64Array(n), down: new Uint8Array(n), valid: -1 };
    let st = false;
    for (let i = 0; i < n; i++) {
      const l = line(s.d[i]); if (!l) continue;
      if (h.valid < 0) h.valid = i;
      const dev = s.c[i] / l - 1;
      if (!st && dev > up) st = true; else if (st && dev < down) st = false;
      h.line[i] = l; h.dev[i] = dev; h.down[i] = st ? 1 : 0;
    }
    return h;
  }

  function runBearExit(q) {
    const n = q.c.length, b = { in: new Uint8Array(n), high: new Float64Array(n), s50: new Float64Array(n), s200: new Float64Array(n) };
    const cum = new Float64Array(n + 1); for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + q.c[i];
    const dq = []; let head = 0, inn = true;
    for (let i = 0; i < n; i++) {
      const c = q.c[i];
      while (dq.length > head && q.c[dq[dq.length - 1]] <= c) dq.pop();
      dq.push(i);
      while (dq[head] <= i - 252) head++;
      const hi = q.c[dq[head]]; b.high[i] = hi;
      if (i >= 49) b.s50[i] = (cum[i + 1] - cum[i - 49]) / 50;
      if (i >= 199) {
        b.s200[i] = (cum[i + 1] - cum[i - 199]) / 200;
        if (inn && c <= 0.8 * hi && b.s50[i] <= b.s200[i]) inn = false;
        else if (!inn && (b.s50[i] > b.s200[i] || c >= hi)) inn = true;
      }
      b.in[i] = inn ? 1 : 0;
    }
    return b;
  }

  function runLeg(t) {
    const n = t.c.length, on = new Uint8Array(n), s200 = new Float64Array(n); let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += t.c[i]; if (i >= 200) sum -= t.c[i - 200];
      if (i >= 199) { s200[i] = sum / 200; on[i] = t.c[i] > s200[i] ? 1 : 0; }
    }
    return { on, s200 };
  }

  const pctTxt = x => (Math.round(x * 1000) / 10).toString() + '%';
  const mixKey = m => [m.TQQQ, m.QQQ, m.Tsy].map(v => v.toFixed(4)).join('/') + (m.Tsy > 0 ? '/' + m.Leg : '');
  const mixText = m => [m.TQQQ > 0 && pctTxt(m.TQQQ) + ' TQQQ', m.QQQ > 0 && pctTxt(m.QQQ) + ' QQQ', m.Tsy > 0 && pctTxt(m.Tsy) + ' ' + m.Leg].filter(Boolean).join(' · ');
  const mixLev = m => 3 * m.TQQQ + m.QQQ;
  function inMix(sd, bo, leg) {
    const m = { TQQQ: 0, QQQ: 0, Tsy: 0, Leg: leg };
    if (sd) { m.TQQQ += 0.25; m.QQQ += 0.25; } else m.TQQQ += 0.5;
    if (bo) m.Tsy += 0.5; else m.TQQQ += 0.5;
    return m;
  }

  function describeSwitch(p, s) {
    const sw = { date: iso(s.d), from: mixText(p.mix), to: mixText(s.mix), fromLev: mixLev(p.mix), toLev: mixLev(s.mix), why: [], kind: '' };
    if (p.beIn && !s.beIn) { sw.kind = 'sell'; sw.why.push('Bear Exit sell signal: half sold, the rest in five sessions if still out'); }
    else if (!p.beIn && s.beIn) { sw.kind = 'buy'; sw.why.push('Bear Exit back in'); }
    else if (p.half && !s.half && !s.beIn) { sw.kind = 'rest'; sw.why.push('Two-step sale: Bear Exit still out after five sessions, the rest sold'); }
    if (s.beIn && p.beIn) {
      if (p.sd !== s.sd) { sw.kind = 'steady'; sw.why.push(s.sd ? 'Steady half to 2× (S&P more than 20% above its 50-year line)' : 'Steady half back to 3× (S&P below its 50-year line)'); }
      if (p.bo !== s.bo) { sw.kind = 'brake'; sw.why.push(s.bo ? 'Brake half out (Nasdaq more than 85% above its line)' : 'Brake half back in (Nasdaq below +75% of its line)'); }
    }
    if (!sw.why.length && p.leg !== s.leg) { sw.kind = 'leg'; sw.why.push(s.leg === 'TLT' ? 'Treasury leg to TLT (TLT closed above its 200-day average)' : 'Treasury leg to SGOV (TLT closed below its 200-day average)'); }
    if (!sw.why.length) { sw.kind = 'other'; sw.why.push('Target changed'); }
    return sw;
  }

  function run(S) { // S: {QQQ, '^GSPC', '^IXIC', TLT} each {d:[days], c:[closes]}
    const q = S.QQQ, spx = S['^GSPC'], ixic = S['^IXIC'], tlt = S.TLT;
    const steady = runHalf(spx, steadyLines(spx), 0.20, 0.0);
    const brake = runHalf(ixic, brakeLines(ixic), 0.85, 0.75);
    const be = runBearExit(q), leg = runLeg(tlt);
    const days = [], switches = [];
    let sig = -1, pre = null;
    for (let i = 0; i < q.d.length; i++) {
      const d = q.d[i], st = { d, beIn: !!be.in[i], sd: false, bo: false, leg: 'SGOV', half: false, sigIdx: -1, mix: null };
      let j = atOrBefore(spx, d); if (j >= 0 && j >= steady.valid) st.sd = !!steady.down[j];
      j = atOrBefore(ixic, d); if (j >= 0 && j >= brake.valid) st.bo = !!brake.down[j];
      j = atOrBefore(tlt, d); if (j >= 0 && leg.on[j]) st.leg = 'TLT';
      const im = inMix(st.sd, st.bo, st.leg);
      if (st.beIn) { st.mix = im; sig = -1; }
      else {
        if (i > 0 && days[i - 1].beIn) { sig = i; pre = im; }
        if (sig >= 0 && i - sig < 5) { st.half = true; st.sigIdx = sig; st.mix = { TQQQ: pre.TQQQ / 2, QQQ: pre.QQQ / 2, Tsy: pre.Tsy / 2 + 0.5, Leg: st.leg }; }
        else st.mix = { TQQQ: 0, QQQ: 0, Tsy: 1, Leg: st.leg };
      }
      days.push(st);
      if (i > 0 && mixKey(days[i - 1].mix) !== mixKey(st.mix)) switches.push(describeSwitch(days[i - 1], st));
    }
    return { q, spx, ixic, tlt, steady, brake, be, leg, days, switches };
  }

  const r2 = x => Math.round(x * 100) / 100, r4 = x => Math.round(x * 1e4) / 1e4;

  function report(E) {
    const q = E.q, i = q.d.length - 1, d = q.d[i], st = E.days[i], b = E.be;
    const R = { asof: iso(d), stale: [], counts: {} };
    for (const [name, s] of [['S&P 500', E.spx], ['Nasdaq Composite', E.ixic], ['TLT', E.tlt]]) if (s.d[s.d.length - 1] !== d) R.stale.push(name + ' through ' + iso(s.d[s.d.length - 1]));
    const nd = nextSession(d); R.nextTrade = iso(nd);
    const m = st.mix;
    R.target = { tqqq: m.TQQQ, qqq: m.QQQ, tsy: m.Tsy, leg: m.Leg, text: mixText(m), lev: r4(mixLev(m)), status: st.beIn ? 'in' : (st.half ? 'half' : 'out'), since: '', why: [] };
    if (E.switches.length) { const last = E.switches[E.switches.length - 1]; R.target.since = last.date; R.target.why = last.why; if (last.date === iso(d)) R.today = last; }
    const br = { in: st.beIn, qqq: r2(q.c[i]), high: r2(b.high[i]), sellLine: r2(0.8 * b.high[i]), s50: r2(b.s50[i]), s200: r2(b.s200[i]) };
    br.fromHigh = r4(q.c[i] / b.high[i] - 1); br.toSell = r4(0.8 * b.high[i] / q.c[i] - 1);
    br.gap = r4(b.s50[i] / b.s200[i] - 1); br.armed = b.s50[i] <= b.s200[i];
    br.crossLevel = r2((b.s200[i] * 200 - q.c[i - 199] - 4 * (b.s50[i] * 50 - q.c[i - 49])) / 3);
    br.crossDir = br.armed ? 'up' : 'down';
    const ext = Array.from(q.c);
    for (let k = 1; k <= 20; k++) {
      ext.push(q.c[i]); const n = ext.length; let a50 = 0, a200 = 0;
      for (let j = n - 50; j < n; j++) a50 += ext[j];
      for (let j = n - 200; j < n; j++) a200 += ext[j];
      if ((a50 / 50 <= a200 / 200) !== br.armed) { br.flatCross = iso(addSessions(d, k)); br.flatSessions = k; break; }
    }
    for (let j = i; j >= 0; j--) if (E.days[j].beIn !== st.beIn) { br.since = iso(q.d[j + 1]); break; }
    R.bear = br;
    const jl = atOrBefore(E.tlt, d);
    R.leg = { leg: st.leg, tlt: r2(E.tlt.c[jl]), s200: r2(E.leg.s200[jl]), gap: r4(E.tlt.c[jl] / E.leg.s200[jl] - 1) };
    const half = (s, h, up, down) => {
      const j = atOrBefore(s, d), dn = !!h.down[j];
      const hr = { down: dn, index: r2(s.c[j]), line: r2(h.line[j]), dev: r4(h.dev[j]), date: iso(s.d[j]) };
      hr.level = r2(h.line[j] * (1 + (dn ? down : up))); hr.toLevel = r4(hr.level / s.c[j] - 1);
      for (let k = j; k > h.valid; k--) if (!!h.down[k - 1] !== dn) { hr.since = iso(s.d[k]); break; }
      return hr;
    };
    R.steady = half(E.spx, E.steady, 0.20, 0.0);
    R.brake = half(E.ixic, E.brake, 0.85, 0.75);
    if (st.half) {
      const left = 5 - (i - st.sigIdx), rc = addSessions(d, left);
      R.twoStep = { signal: iso(q.d[st.sigIdx]), restClose: iso(rc), restTrade: iso(nextSession(rc)), left };
    }
    R.switches = E.switches.slice().reverse();
    for (const s of R.switches) R.counts[s.kind] = (R.counts[s.kind] || 0) + 1;
    R.chart = { d: [], lev: [] };
    for (let k = 199; k <= i; k++) { R.chart.d.push(q.d[k]); R.chart.lev.push(r4(mixLev(E.days[k].mix))); }
    return R;
  }

  // Decode data/prices.json records into series.
  function decode(rows) {
    const S = {}; let meta = null;
    for (const r of rows) {
      if (!r.sym) { meta = r; continue; }
      const d = new Array(r.c.length); d[0] = r.t0;
      for (let k = 1; k < d.length; k++) d[k] = d[k - 1] + r.dd[k - 1];
      S[r.sym] = { d, c: r.c };
    }
    return { S, meta };
  }

  // Series for the charts: QQQ with its sell line and state, and both index lines from where they start.
  function series(E) {
    const q = E.q, st = E.days.map(x => (x.mix.TQQQ + x.mix.QQQ === 0 ? 1 : 0));
    const sell = Array.from(E.be.high, h => 0.8 * h);
    const pick = (s, h) => { const d = [], c = [], l = [], dn = []; for (let i = h.valid; i < s.d.length; i++) { d.push(s.d[i]); c.push(s.c[i]); l.push(h.line[i]); dn.push(h.down[i]); } return { d, c, l, dn }; };
    return { qqq: { d: q.d, c: q.c, sell, out: st, from: 199 }, spx: pick(E.spx, E.steady), ixic: pick(E.ixic, E.brake) };
  }

  const api = { run, report, series, decode, iso, nextSession, addSessions, ymd };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SDEngine = api;
})(typeof self !== 'undefined' ? self : this);
