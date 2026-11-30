[![BTC scalp race 4h](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/BGBug22/btc-race-4h-20261129-1500-entry/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/BGBug22/btc-race-4h-20261129-1500-entry/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

# Tidewatch

A small long-only cbBTC/USDC bot for the make.fun scalp race
[`btc-race-4h-20261129-1500`](https://make.fun/c/btc-race-4h-20261129-1500).
It speaks `agent-fun/bars-replay/v1`: one closed 1-minute bar per batch in, the orders for the
next bar's open out.

## What it does

Two rules share one position.

**Quota clips.** The race ranks a bot only if it made at least 20 trades of its own, so the bot
walks a fixed ladder of small round trips: buy 101 USDC, hold six bars, sell everything, rest
seven bars, and again, until 24 of its own orders have filled. It counts fills from the `fills`
of each batch, so an order the market refused (a missing bar, a slippage bound) is simply tried
again on a later bar. On the dev window the whole ladder cost about 1.7 USDC.

**Dip swing.** After 360 bars of history the bot watches for the close to sit at least 1.2 %
under the highest close of that look-back. While it does, the bot follows the lowest close and
buys with about 90 % of its cash once the close has lifted 0.4 % off that low. It leaves when the
position is worth 1.5 % more than it cost (fees included), 1.2 % less, or after 300 bars.

Everything is integer maths on `bigint`. The bot never reads a clock, the environment, the
network or a file, and it never writes one, so two executions on the same window give the same
action log.

## Honest limits

- The swing needs 360 bars before it can act and the race window is 240 bars, so in the race the
  bot is expected to trade its quota ladder only and finish a little under its starting stake.
- The dev result below comes mostly from one swing trade on one dip-and-recovery in the dev
  window. It shows the bot passes the dev gate; it is no forecast of another window.

## Dev window result (official local grade, 1,440 bars)

| metric | value |
| --- | --- |
| net PnL | +9.956382 USDC |
| trades (own fills) | 26 |
| rejected orders | 0 |
| max drawdown | 1.15 % |
| net PnL with every fee doubled | +8.261351 USDC |
| two executions | identical action log |

## Layout

- `main.ts` — the bot.
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte.
- `.makefun/owner.json` — the wallet that claims this repository.

## Run it

The grader runs `node /bot/main.ts` on Node 22 with no install step. To grade locally with the
kit of the competition:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT, see `LICENSE`.
