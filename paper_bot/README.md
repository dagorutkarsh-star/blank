# Paper Trade Bot

A simulated trading bot. It uses **fake money only**: it never connects to a broker and never places real orders.

## What it does

- **Paper broker** with cash, positions, average cost, per-fill fees, and adverse slippage.
- **Strategies:** SMA crossover (trend following) and mean reversion (buy dips).
- **Risk controls:** position sizing as a share of cash, a stop-loss, and an optional take-profit.
- **Feeds:** a deterministic synthetic random walk, a CSV file, or live CoinGecko prices (no API key).
- **Outputs:** `trades.csv`, `equity.csv`, and `summary.json` (return, max drawdown, win rate, fees).

Standard library only. Python 3.10+.

## Quick start

```bash
# Backtest on a reproducible synthetic market
python -m paper_bot --strategy sma_crossover --fast 10 --slow 30

# Backtest on your own CSV (needs a header row and a close column)
python -m paper_bot --source csv --csv prices.csv --strategy mean_reversion --window 20 --threshold 0.02

# Paper-trade live BTC prices, polling every 60s for 60 polls
python -m paper_bot --source coingecko --coin bitcoin --interval 60 --max-ticks 60
```

Results go to `paper_results/` unless you pass `--out`.

## Tests

```bash
python -m unittest discover -s tests -v
```

## Design notes

- `broker.py` enforces the cash and position rules, so a strategy can't spend money it doesn't have.
- `strategy.py` only emits `BUY`, `SELL`, or `HOLD`. Strategies know nothing about money, which makes them easy to swap or test.
- `engine.py` applies risk exits before strategy signals. A stop-loss always wins.
- `data.py` feeds are generators, so backtests and live polling use the same code path.

## Limitations

- Results are simulated. Real fills, liquidity, latency, and taxes will differ.
- Synthetic and backtested returns do not predict live performance. Past results don't either.
- The bot is a learning and testing tool, not financial advice. Don't connect it to real money without your own review.
