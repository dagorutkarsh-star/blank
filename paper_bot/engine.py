"""Runs a strategy against a price feed using the paper broker, with basic risk controls."""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass, field
from typing import Iterable

from .broker import PaperBroker
from .strategy import BUY, SELL, Strategy


@dataclass
class RiskConfig:
    position_fraction: float = 0.95  # share of cash to deploy on a BUY
    stop_loss: float = 0.05  # close the position if price falls 5% below entry
    take_profit: float | None = None  # optional: close at +X% gain

    def __post_init__(self) -> None:
        if not 0 < self.position_fraction <= 1:
            raise ValueError("position_fraction must be in (0, 1]")
        if not 0 < self.stop_loss < 1:
            raise ValueError("stop_loss must be in (0, 1)")


@dataclass
class PaperEngine:
    symbol: str
    strategy: Strategy
    broker: PaperBroker = field(default_factory=PaperBroker)
    risk: RiskConfig = field(default_factory=RiskConfig)
    _entry_price: float | None = None
    _last_price: float | None = None

    def on_tick(self, ts: int, price: float) -> None:
        self._last_price = price
        prices = {self.symbol: price}
        held = self.broker.position_qty(self.symbol)

        # Risk exits take priority over strategy signals.
        if held > 0 and self._entry_price:
            change = price / self._entry_price - 1
            if change <= -self.risk.stop_loss or (
                self.risk.take_profit is not None and change >= self.risk.take_profit
            ):
                self.broker.sell(self.symbol, held, price, ts)
                self._entry_price = None
                self.broker.mark(ts, prices)
                self.strategy.on_price(price)  # keep the strategy's history current
                return

        signal = self.strategy.on_price(price)
        if signal == BUY and held == 0:
            qty = (self.broker.cash * self.risk.position_fraction) / (price * (1 + self.broker.slippage))
            fill = self.broker.buy(self.symbol, qty, price, ts)
            if fill:
                self._entry_price = fill.price
        elif signal == SELL and held > 0:
            self.broker.sell(self.symbol, held, price, ts)
            self._entry_price = None

        self.broker.mark(ts, prices)

    def run(self, feed: Iterable[tuple[int, float]]) -> dict:
        for ts, price in feed:
            self.on_tick(ts, price)
        return self.report()

    def report(self) -> dict:
        start = self.broker.starting_cash
        last = self._last_price if self._last_price is not None else 0.0
        equity = self.broker.equity({self.symbol: last})
        curve = [eq for _, eq in self.broker.equity_curve]
        max_dd = 0.0
        peak = curve[0] if curve else start
        for eq in curve:
            peak = max(peak, eq)
            if peak > 0:
                max_dd = max(max_dd, (peak - eq) / peak)
        return {
            "strategy": self.strategy.name,
            "symbol": self.symbol,
            "starting_cash": start,
            "final_equity": round(equity, 2),
            "return_pct": round((equity / start - 1) * 100, 2),
            "max_drawdown_pct": round(max_dd * 100, 2),
            "trade_count": len(self.broker.trades),
            **{k: round(v, 4) if isinstance(v, float) else v for k, v in self.broker.realized_summary().items()},
        }

    def save(self, out_dir: str) -> None:
        """Write trade log, equity curve and summary to `out_dir`."""
        import os

        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "trades.csv"), "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["timestamp", "symbol", "side", "qty", "price", "fee"])
            for t in self.broker.trades:
                w.writerow([t.timestamp, t.symbol, t.side, round(t.qty, 8), round(t.price, 6), round(t.fee, 6)])
        with open(os.path.join(out_dir, "equity.csv"), "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["timestamp", "equity"])
            w.writerows((ts, round(eq, 2)) for ts, eq in self.broker.equity_curve)
        with open(os.path.join(out_dir, "summary.json"), "w") as fh:
            json.dump(self.report(), fh, indent=2)
