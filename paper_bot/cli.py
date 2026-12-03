"""Command-line entry point. PAPER TRADING ONLY: no real orders are placed."""

from __future__ import annotations

import argparse
import json
import sys

from . import data
from .broker import PaperBroker
from .engine import PaperEngine, RiskConfig
from .strategy import STRATEGIES


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="paper_bot", description="Paper-trading bot (simulated money only).")
    p.add_argument("--source", choices=["synthetic", "csv", "coingecko"], default="synthetic")
    p.add_argument("--csv", help="CSV file path when --source csv")
    p.add_argument("--price-column", default="close")
    p.add_argument("--coin", default="bitcoin", help="CoinGecko coin id when --source coingecko")
    p.add_argument("--interval", type=float, default=60.0, help="seconds between live polls")
    p.add_argument("--max-ticks", type=int, default=None, help="stop live mode after N polls")
    p.add_argument("--symbol", default="ASSET")
    p.add_argument("--strategy", choices=sorted(STRATEGIES), default="sma_crossover")
    p.add_argument("--fast", type=int, default=10)
    p.add_argument("--slow", type=int, default=30)
    p.add_argument("--window", type=int, default=20, help="mean_reversion window")
    p.add_argument("--threshold", type=float, default=0.02, help="mean_reversion entry dip")
    p.add_argument("--cash", type=float, default=10_000.0)
    p.add_argument("--fee", type=float, default=0.001)
    p.add_argument("--slippage", type=float, default=0.0005)
    p.add_argument("--stop-loss", type=float, default=0.05)
    p.add_argument("--take-profit", type=float, default=None)
    p.add_argument("--position-fraction", type=float, default=0.95)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--n", type=int, default=2000, help="synthetic bars")
    p.add_argument("--out", default="paper_results", help="output directory")
    return p


def make_feed(args):
    if args.source == "csv":
        if not args.csv:
            raise SystemExit("--csv is required with --source csv")
        return data.csv_feed(args.csv, price_column=args.price_column)
    if args.source == "coingecko":
        return data.coingecko_live_feed(args.coin, interval=args.interval, max_ticks=args.max_ticks)
    return data.synthetic_feed(n=args.n, seed=args.seed)


def make_strategy(args):
    if args.strategy == "sma_crossover":
        return STRATEGIES["sma_crossover"](fast=args.fast, slow=args.slow)
    return STRATEGIES["mean_reversion"](window=args.window, threshold=args.threshold)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    engine = PaperEngine(
        symbol=args.symbol,
        strategy=make_strategy(args),
        broker=PaperBroker(starting_cash=args.cash, fee_rate=args.fee, slippage=args.slippage),
        risk=RiskConfig(
            position_fraction=args.position_fraction,
            stop_loss=args.stop_loss,
            take_profit=args.take_profit,
        ),
    )
    try:
        for ts, price in make_feed(args):
            engine.on_tick(ts, price)
            if args.source == "coingecko":
                print(f"[{ts}] price={price:.2f} equity={engine.broker.equity({args.symbol: price}):.2f}", flush=True)
    except KeyboardInterrupt:
        print("\nStopped by user.", file=sys.stderr)
    engine.save(args.out)
    print(json.dumps(engine.report(), indent=2))
    print(f"Results written to {args.out}/", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
