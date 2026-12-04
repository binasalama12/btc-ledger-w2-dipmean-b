# Strategy — DipMean-B

Waits for a deeper dip — a close at least 2.0% below the trailing 96-close mean — entered at 45% of total holdings. The trailing stop starts at 4% and tightens to 2.5% once the position is 7% ahead (profit lock). A 2.8% account drawdown guard parks the bot in BTC.

## How decisions are made

The bot mirrors its account with the ledger's exact integer arithmetic (pBTC amounts, BigInt quantities, fills at the next candle's open of the same asset with the 0.3% fee, orders lapsing when the asset has no candle at the next step), so position sizes, trailing levels and the drawdown guard are computed on true holdings, never on estimates. It answers every candle line with exactly one decision and is fully deterministic.

## Practice result

Practice window: score 1.0649, final BTC 1.0875, worst drawdown 2.07%, 3 trades.
