"""Trading strategies. Each strategy turns price history into a signal for one bar."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections import deque
from dataclasses import dataclass


BUY, SELL, HOLD = "BUY", "SELL", "HOLD"


class Strategy(ABC):
    name: str = "base"

    @abstractmethod
    def on_price(self, price: float) -> str:
        """Feed the next price; return BUY, SELL or HOLD."""


@dataclass
class SMACrossover(Strategy):
    """Go long when the fast simple moving average crosses above the slow one."""

    fast: int = 10
    slow: int = 30
    name: str = "sma_crossover"

    def __post_init__(self) -> None:
        if not 1 <= self.fast < self.slow:
            raise ValueError("need 1 <= fast < slow")
        self._prices: deque[float] = deque(maxlen=self.slow)
        self._prev_diff: float | None = None

    def _sma(self, n: int) -> float:
        window = list(self._prices)[-n:]
        return sum(window) / len(window)

    def on_price(self, price: float) -> str:
        self._prices.append(price)
        if len(self._prices) < self.slow:
            return HOLD
        diff = self._sma(self.fast) - self._sma(self.slow)
        prev, self._prev_diff = self._prev_diff, diff
        if prev is None:
            return HOLD
        if prev <= 0 < diff:
            return BUY
        if prev >= 0 > diff:
            return SELL
        return HOLD


@dataclass
class MeanReversion(Strategy):
    """Buy when price drops `threshold` below its rolling mean; sell when it recovers to the mean."""

    window: int = 20
    threshold: float = 0.02  # 2% below the mean
    name: str = "mean_reversion"

    def __post_init__(self) -> None:
        if self.window < 2 or self.threshold <= 0:
            raise ValueError("need window >= 2 and threshold > 0")
        self._prices: deque[float] = deque(maxlen=self.window)

    def on_price(self, price: float) -> str:
        self._prices.append(price)
        if len(self._prices) < self.window:
            return HOLD
        mean = sum(self._prices) / len(self._prices)
        if price <= mean * (1 - self.threshold):
            return BUY
        if price >= mean:
            return SELL
        return HOLD


STRATEGIES = {"sma_crossover": SMACrossover, "mean_reversion": MeanReversion}
