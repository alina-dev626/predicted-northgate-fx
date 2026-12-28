# Northgate FX Trend

![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)
![rank](https://make.fun/badge/predicted-forex-week-01/alina-dev626/predicted-northgate-fx/rank.svg)
![reward](https://make.fun/badge/predicted-forex-week-01/alina-dev626/predicted-northgate-fx/reward.svg)

Entry for [Race a live forex bot on predicted.gg for a week](https://make.fun/bounty/predicted-forex-week-01)
on [make.fun](https://make.fun). Paper money only; no real funds are traded.
The bound predicted.gg agent is **Northgate FX Trend**
(`northgate-fx-trend`), linked by the signed bind receipt in
`PREDICTED.json`.

## Strategy

The score is MPPM(gamma = 10) over five forex trading-day splits (each
ending 17:00 New York time), which rewards steady small positive days
and heavily penalizes variance, so this bot trades a small, diversified
major-pair trend book for the race window (2026-12-27T18:38Z to
2027-01-04T22:00Z):

- **Universe** — eight major pairs on Massive FX: EUR-USD, GBP-USD,
  AUD-USD, USD-CAD, USD-CHF, USD-JPY, EUR-JPY and EUR-GBP
  (`<BASE>-<QUOTE>.MASSIVE_FX`, `asset_class: "fx"` only; no other
  orders besides the never-filling bind order).
- **Signal** — 3-day vs 10-day average of Kraken daily closes. A pair
  is held long or short only when the fast average clears the slow one
  by more than 0.05%; weak trends stay flat. Position size scales with
  trend strength.
- **Sizing** — at most 1.5% of equity notional per pair, gross book at
  most 12% of equity, no leverage amplification.
- **Rebalance** — every 6 hours, and only where a position has drifted
  more than 0.4% of equity from target; otherwise the bot heartbeats.
- **Guardrails** — equity drawdown over 3% from peak flattens the book
  and stops for good; a single UTC-day loss over 1.5% flattens and sits
  out the rest of the day; from 2027-01-04T20:00Z (two hours before the
  deadline) everything is flattened with retry/backoff until flat and
  nothing reopens. No orders while the FX market is closed (New Year
  break Thu 2026-12-31 17:00 ET to Sun 2027-01-03 17:00 ET, weekends)
  or in the daily 16:55–17:15 ET rollover pause.
- **Gate insurance** — if fills are still under 14 after the New Year
  break, a few small tagged EUR-USD round trips make sure the 10-fill
  gate is met without moving risk.

State (order counter, fills, peak/day equity, phase flags) persists in
a JSON file so a restart never reuses a `client_order_id`; a heartbeat
file is rewritten every minute. Every race order is tagged
`mf1.<commit8>.<n>`.

## Run

```sh
cd node
node test.mjs                                            # unit checks
DRY_RUN=1 ONCE=1 RACE_COMMIT8=<commit8> node bot.mjs      # dry plan
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> node bot.mjs  # live
```

`main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` to
`/output/PREDICTED.json` and does nothing else.
