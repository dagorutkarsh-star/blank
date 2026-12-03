"""Price feeds. Every feed yields (timestamp, price) tuples."""

from __future__ import annotations

import csv
import json
import math
import random
import time
import urllib.parse
import urllib.request
from typing import Iterator


def csv_feed(path: str, price_column: str = "close", time_column: str = "timestamp") -> Iterator[tuple[int, float]]:
    """Replay prices from a CSV file that has a header row."""
    with open(path, newline="") as fh:
        for i, row in enumerate(csv.DictReader(fh)):
            ts = int(float(row[time_column])) if time_column in row else i
            yield ts, float(row[price_column])


def synthetic_feed(
    n: int = 2000,
    start_price: float = 100.0,
    drift: float = 0.0002,
    volatility: float = 0.01,
    seed: int | None = 42,
) -> Iterator[tuple[int, float]]:
    """Geometric random walk. Deterministic when a seed is given, so runs are reproducible."""
    rng = random.Random(seed)
    price = start_price
    for i in range(n):
        yield i, price
        shock = rng.gauss(drift, volatility)
        price *= math.exp(shock)


def coingecko_live_feed(
    coin_id: str = "bitcoin",
    vs_currency: str = "usd",
    interval: float = 60.0,
    max_ticks: int | None = None,
) -> Iterator[tuple[int, float]]:
    """Poll CoinGecko's public simple-price endpoint (no API key). Yields one price per poll."""
    query = urllib.parse.urlencode({"ids": coin_id, "vs_currencies": vs_currency})
    url = f"https://api.coingecko.com/api/v3/simple/price?{query}"
    ticks = 0
    while max_ticks is None or ticks < max_ticks:
        with urllib.request.urlopen(url, timeout=10) as resp:
            payload = json.loads(resp.read().decode())
        yield int(time.time()), float(payload[coin_id][vs_currency])
        ticks += 1
        if max_ticks is None or ticks < max_ticks:
            time.sleep(interval)
