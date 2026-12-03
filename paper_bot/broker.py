"""Simulated broker: tracks cash, positions and P&L. No real orders are ever sent."""

from __future__ import annotations

from dataclasses import dataclass, field, asdict


@dataclass
class Trade:
    timestamp: int
    symbol: str
    side: str  # "BUY" or "SELL"
    qty: float
    price: float  # fill price, after slippage
    fee: float


@dataclass
class Position:
    qty: float = 0.0
    avg_price: float = 0.0


@dataclass
class PaperBroker:
    starting_cash: float = 10_000.0
    fee_rate: float = 0.001  # 0.1% per fill
    slippage: float = 0.0005  # 0.05% adverse move per fill
    cash: float = field(init=False)
    positions: dict[str, Position] = field(default_factory=dict)
    trades: list[Trade] = field(default_factory=list)
    equity_curve: list[tuple[int, float]] = field(default_factory=list)

    def __post_init__(self) -> None:
        if self.starting_cash <= 0:
            raise ValueError("starting_cash must be positive")
        if not (0 <= self.fee_rate < 1 and 0 <= self.slippage < 1):
            raise ValueError("fee_rate and slippage must be in [0, 1)")
        self.cash = float(self.starting_cash)

    # -- order execution -------------------------------------------------
    def buy(self, symbol: str, qty: float, price: float, ts: int) -> Trade | None:
        """Buy `qty` units at market `price`. Returns the fill, or None if unaffordable."""
        if qty <= 0 or price <= 0:
            return None
        fill_price = price * (1 + self.slippage)
        cost = qty * fill_price
        fee = cost * self.fee_rate
        if cost + fee > self.cash + 1e-9:
            return None
        self.cash -= cost + fee
        pos = self.positions.setdefault(symbol, Position())
        new_qty = pos.qty + qty
        pos.avg_price = (pos.avg_price * pos.qty + fill_price * qty) / new_qty
        pos.qty = new_qty
        trade = Trade(ts, symbol, "BUY", qty, fill_price, fee)
        self.trades.append(trade)
        return trade

    def sell(self, symbol: str, qty: float, price: float, ts: int) -> Trade | None:
        """Sell up to `qty` units at market `price`. Returns the fill, or None if no position."""
        pos = self.positions.get(symbol)
        if pos is None or pos.qty <= 0 or qty <= 0 or price <= 0:
            return None
        qty = min(qty, pos.qty)
        fill_price = price * (1 - self.slippage)
        proceeds = qty * fill_price
        fee = proceeds * self.fee_rate
        self.cash += proceeds - fee
        pos.qty -= qty
        if pos.qty <= 1e-12:
            del self.positions[symbol]
        trade = Trade(ts, symbol, "SELL", qty, fill_price, fee)
        self.trades.append(trade)
        return trade

    # -- accounting --------------------------------------------------------
    def position_qty(self, symbol: str) -> float:
        pos = self.positions.get(symbol)
        return pos.qty if pos else 0.0

    def equity(self, prices: dict[str, float]) -> float:
        value = self.cash
        for symbol, pos in self.positions.items():
            value += pos.qty * prices.get(symbol, pos.avg_price)
        return value

    def mark(self, ts: int, prices: dict[str, float]) -> float:
        eq = self.equity(prices)
        self.equity_curve.append((ts, eq))
        return eq

    def realized_summary(self) -> dict:
        """Rough round-trip stats: pairs each SELL against average cost of the position."""
        cost_basis: dict[str, Position] = {}
        wins = losses = 0
        gross_pnl = 0.0
        fees = 0.0
        for t in self.trades:
            fees += t.fee
            if t.side == "BUY":
                pos = cost_basis.setdefault(t.symbol, Position())
                new_qty = pos.qty + t.qty
                pos.avg_price = (pos.avg_price * pos.qty + t.price * t.qty) / new_qty
                pos.qty = new_qty
            else:
                pos = cost_basis.get(t.symbol)
                if pos is None or pos.qty <= 0:
                    continue
                pnl = (t.price - pos.avg_price) * t.qty
                gross_pnl += pnl
                if pnl > 0:
                    wins += 1
                elif pnl < 0:
                    losses += 1
                pos.qty -= t.qty
        closed = wins + losses
        return {
            "closed_trades": closed,
            "wins": wins,
            "losses": losses,
            "win_rate": (wins / closed) if closed else 0.0,
            "realized_pnl_before_fees": gross_pnl,
            "total_fees": fees,
        }

    def snapshot(self) -> dict:
        return {
            "cash": self.cash,
            "positions": {s: asdict(p) for s, p in self.positions.items()},
            "trade_count": len(self.trades),
        }
