import csv
import os
import tempfile
import unittest

from paper_bot.broker import PaperBroker
from paper_bot.data import csv_feed, synthetic_feed
from paper_bot.engine import PaperEngine, RiskConfig
from paper_bot.strategy import BUY, HOLD, SELL, MeanReversion, SMACrossover


class BrokerTests(unittest.TestCase):
    def test_round_trip_charges_fee_on_each_side(self):
        # 1000 cash, 1% fee, no slippage: buy 10 @ 10 costs 100 + 1 fee; sell returns 100 - 1 fee.
        b = PaperBroker(starting_cash=1000, fee_rate=0.01, slippage=0.0)
        b.buy("X", 10, 10.0, ts=0)
        self.assertAlmostEqual(b.cash, 899.0)
        b.sell("X", 10, 10.0, ts=1)
        self.assertAlmostEqual(b.cash, 998.0)
        self.assertEqual(b.position_qty("X"), 0.0)

    def test_slippage_is_adverse_on_both_sides(self):
        b = PaperBroker(starting_cash=1000, fee_rate=0.0, slippage=0.01)
        buy = b.buy("X", 1, 100.0, ts=0)
        sell = b.sell("X", 1, 100.0, ts=1)
        self.assertAlmostEqual(buy.price, 101.0)
        self.assertAlmostEqual(sell.price, 99.0)

    def test_cannot_buy_more_than_cash(self):
        b = PaperBroker(starting_cash=100, fee_rate=0.0, slippage=0.0)
        self.assertIsNone(b.buy("X", 11, 10.0, ts=0))
        self.assertEqual(b.cash, 100)

    def test_cannot_sell_without_position(self):
        b = PaperBroker(starting_cash=100)
        self.assertIsNone(b.sell("X", 1, 10.0, ts=0))

    def test_equity_includes_open_positions(self):
        b = PaperBroker(starting_cash=1000, fee_rate=0.0, slippage=0.0)
        b.buy("X", 10, 10.0, ts=0)
        self.assertAlmostEqual(b.equity({"X": 12.0}), 1000 - 100 + 120)

    def test_average_price_on_add_to_position(self):
        b = PaperBroker(starting_cash=10_000, fee_rate=0.0, slippage=0.0)
        b.buy("X", 10, 10.0, ts=0)
        b.buy("X", 10, 20.0, ts=1)
        self.assertAlmostEqual(b.positions["X"].avg_price, 15.0)

    def test_invalid_config_rejected(self):
        with self.assertRaises(ValueError):
            PaperBroker(starting_cash=0)
        with self.assertRaises(ValueError):
            PaperBroker(fee_rate=1.5)


class StrategyTests(unittest.TestCase):
    def test_sma_crossover_emits_buy_on_upcross_and_sell_on_downcross(self):
        s = SMACrossover(fast=2, slow=4)
        prices = [10, 10, 10, 10, 5, 5, 5, 5, 20, 20, 20, 20]
        signals = [s.on_price(p) for p in prices]
        self.assertIn(BUY, signals)
        self.assertIn(SELL, signals)
        self.assertLess(signals.index(SELL), signals.index(BUY))

    def test_sma_holds_until_warm(self):
        s = SMACrossover(fast=2, slow=5)
        self.assertEqual([s.on_price(p) for p in [1, 2, 3, 4]], [HOLD] * 4)

    def test_mean_reversion_buys_dip_and_sells_recovery(self):
        s = MeanReversion(window=3, threshold=0.05)
        for p in [100, 100, 100]:
            s.on_price(p)
        self.assertEqual(s.on_price(90), BUY)  # 10% below mean of ~96.7
        self.assertEqual(s.on_price(101), SELL)

    def test_invalid_strategy_params(self):
        with self.assertRaises(ValueError):
            SMACrossover(fast=5, slow=5)
        with self.assertRaises(ValueError):
            MeanReversion(window=1)


class EngineTests(unittest.TestCase):
    def test_stop_loss_closes_position(self):
        class AlwaysBuy:
            name = "always_buy"

            def on_price(self, price):
                return BUY

        engine = PaperEngine(
            symbol="X",
            strategy=AlwaysBuy(),
            broker=PaperBroker(starting_cash=1000, fee_rate=0.0, slippage=0.0),
            risk=RiskConfig(position_fraction=1.0, stop_loss=0.05),
        )
        engine.on_tick(0, 100.0)  # buys
        engine.on_tick(1, 94.0)  # -6% -> stop-loss sells
        self.assertEqual(engine.broker.position_qty("X"), 0.0)
        self.assertLess(engine.broker.cash, 1000)

    def test_synthetic_feed_is_reproducible(self):
        a = list(synthetic_feed(n=50, seed=7))
        b = list(synthetic_feed(n=50, seed=7))
        self.assertEqual(a, b)

    def test_full_run_writes_outputs(self):
        engine = PaperEngine(
            symbol="X",
            strategy=SMACrossover(fast=5, slow=20),
            broker=PaperBroker(starting_cash=10_000),
        )
        report = engine.run(synthetic_feed(n=500, seed=1))
        self.assertIn("final_equity", report)
        with tempfile.TemporaryDirectory() as tmp:
            engine.save(tmp)
            for name in ("trades.csv", "equity.csv", "summary.json"):
                self.assertTrue(os.path.exists(os.path.join(tmp, name)))

    def test_csv_feed_reads_close_column(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "prices.csv")
            with open(path, "w", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["timestamp", "close"])
                w.writerows([[1, 10.5], [2, 11.0]])
            self.assertEqual(list(csv_feed(path)), [(1, 10.5), (2, 11.0)])


if __name__ == "__main__":
    unittest.main()
