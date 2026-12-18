# Strategy Desk

A phone-friendly page that shows what the rule holds after the latest US close and what to do by hand.
Open it at **https://mirel65.github.io/strategy-desk/**. It works on any phone or computer, no account needed.

- `index.html` – the page; `engine.js` – the rule (Bear Exit + Treasuries, Brake + Steady halves, two-step sale), computed in the browser from `data/prices.json`.
- `update_prices.py` – downloads daily closes of QQQ, ^GSPC, ^IXIC and TLT from Yahoo Finance.
- `lab/` – the Trend Lab (S&P 500, Nasdaq, Nasdaq-100 vs their trend lines), data rebuilt by `build_data.py`.
- `.github/workflows/update.yml` – runs it every US trading evening (22:41 UTC), saves the new prices and republishes the page. If a run fails, GitHub emails the owner; the page keeps the last good prices.

Not investment advice. The page never trades.
