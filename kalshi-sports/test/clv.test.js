import test from "node:test";
import assert from "node:assert/strict";
import { clvFor, clvSummary, markMid, summarize } from "../src/clv.js";
import { kellyDollars, sizeNextTrade } from "../src/settle.js";
import { addWeighted, stats } from "../src/exits.js";
import { historyReport } from "../src/history.js";
import { ensureSchema } from "../src/db.js";
import { ensureExitSchema } from "../src/exits.js";
import { configFromEnv } from "../src/config.js";
import { fakeD1 } from "./helpers.js";

const T0 = Date.parse("2026-12-07T15:00:00Z");
const pt = (min, mid) => ({ ms: T0 + min * 6e4, mid, src: "mid" });

test("CLV: mid ~5 min after entry and the last mid before the start, minus our price", () => {
  const pts = [pt(1, 0.6), pt(5, 0.64), pt(6, 0.65), pt(118, 0.69), pt(125, 0.8)];
  const r = clvFor({ placedMs: T0, price: 0.62, startMs: T0 + 120 * 6e4, mode: "pregame", now: T0 + 1e8 }, pts);
  assert.equal(clvFor({ placedMs: T0, price: 0.62, startMs: T0 + 120 * 6e4, mode: "pregame", now: T0 + 60 * 6e4 }, pts).clvClose, null, "not closed yet");
  assert.equal(r.clv5, 2);      // 0.64 - 0.62
  assert.equal(r.clvClose, 7);  // 0.69 - 0.62 (last point before the start, not after)
  const ip = clvFor({ placedMs: T0, price: 0.7, startMs: T0 - 60 * 6e4, mode: "inplay" }, pts);
  assert.equal(ip.clvClose, null, "in-play bets have no closing line");
  assert.equal(clvFor({ placedMs: T0, price: 0.6, startMs: NaN, mode: "pregame" }, [pt(30, 0.7)]).clv5, null, "too late is not 5 minutes");
});

test("CLV: mid from bid/ask, bid alone for old marks", () => {
  assert.deepEqual(markMid({ bid: 0.6, ask: 0.62 }), { mid: 0.61, src: "mid" });
  assert.deepEqual(markMid({ bid: 0.6, ask: null }), { mid: 0.6, src: "bid" });
  assert.equal(markMid({ bid: 0, ask: 0.5 }), null);
});

test("CLV verdict: Kelly unlocks only with enough bets and a positive worst case", () => {
  const rows = (vals) => vals.map((v, i) => ({ clv5: v, clvClose: null, mode: "inplay", sport: "NBA", id: i }));
  assert.equal(clvSummary(rows([3, 4, 5]), { kellyMinClvBets: 50 }).beating, false);
  const good = rows(Array.from({ length: 60 }, (_, i) => 2 + (i % 5) - 2)); // mean 2, small spread
  const s = clvSummary(good, { kellyMinClvBets: 50 });
  assert.equal(s.beating, true);
  assert.equal(s.verdict, "beating the market");
  const noisy = rows(Array.from({ length: 60 }, (_, i) => (i % 2 ? 30 : -29)));
  assert.equal(clvSummary(noisy, { kellyMinClvBets: 50 }).beating, false, "positive mean but not significant");
  assert.equal(summarize([]).n, 0);
});

test("quarter Kelly: stake grows with edge, zero without edge, never above the cap", () => {
  assert.equal(kellyDollars(0.6, 0.62), 0);
  const small = kellyDollars(0.66, 0.6, { bankroll: 1000, cap: 50 });
  const big = kellyDollars(0.8, 0.6, { bankroll: 1000, cap: 500 });
  assert.ok(small > 0 && small < 50, `small edge ${small}`);
  assert.ok(big > small);
  // c = 0.60 + fee(0.02) = 0.62; f* = (0.66-0.62)/0.38 = 0.10526; ¼ of that on $1000 = $26.3
  assert.ok(Math.abs(small - 26.32) < 0.05, `${small}`);
  assert.equal(kellyDollars(0.95, 0.5, { bankroll: 1e6, cap: 50 }), 50);
});

test("sizing: flat until Kelly is active, then Kelly contracts within the cap", async () => {
  const config = { ...configFromEnv({}), ladder: [], betDollars: 50, maxBetDollars: 50, feeRate: 0.07 };
  const signal = { ask: 0.6, probability: 0.66 };
  const flat = await sizeNextTrade(null, config, signal);
  assert.equal(flat.contracts, 80); // $50 / 0.62
  const k = await sizeNextTrade(null, { ...config, kellyActive: true }, signal);
  assert.equal(k.contracts, 42);    // $26.32 / 0.62
  const tiny = await sizeNextTrade(null, { ...config, kellyActive: true }, { ask: 0.6, probability: 0.621 });
  assert.equal(tiny.contracts, 8, "minimum $5 stake");
});

test("exit lab recency: newer trades outweigh older ones", () => {
  const c = { n: 0, sumDiff: 0, sumDiff2: 0 };
  for (let i = 0; i < 100; i++) { addWeighted(c, -0.05, 20); c.n += 1; c.sumDiff += -0.05; c.sumDiff2 += 0.0025; }
  for (let i = 0; i < 30; i++) { addWeighted(c, 0.05, 20); c.n += 1; c.sumDiff += 0.05; c.sumDiff2 += 0.0025; }
  assert.ok(c.sumDiff / c.n < 0, "unweighted mean still negative");
  assert.ok(stats(c).mean > 0, `weighted mean follows the recent trades: ${stats(c).mean}`);
  assert.ok(stats(c).neff < c.n);
  // migration of a lab saved before weighting: identical to the unweighted stats
  const old = { n: 10, sumDiff: 0.2, sumDiff2: 0.01 };
  const before = stats(old).mean;
  addWeighted(old, 0.02, 1e6);
  assert.ok(Math.abs(stats(old).mean - before) < 1e-4);
});

test("history: CLV per bet from marks, summary attached", async () => {
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true" };
  await ensureSchema(env); await ensureExitSchema(env);
  env.DB._db.prepare(`INSERT INTO sports_orders (capture_id,paper,lane_id,event_ticker,ticker,game,team,outcome_side,book_side,signal_probability,signal_edge,
    signal_price_dollars,contracts,status,fill_count,average_fill_price_dollars,average_fee_paid_dollars,entry_mode,created_at,start_time,updated_at)
    VALUES ('A',1,'KXNBAGAME','E1','E1-DEN','SAC @ DEN','Denver','yes','bid',0.7,0.05,0.6,40,'FILLED',40,0.6,0.02,'pregame','2026-12-07T15:00:00.000Z','2026-12-07T17:00:00.000Z','x')`).run();
  const m = env.DB._db.prepare(`INSERT INTO sports_marks (capture_id,ts,bid,ask) VALUES ('A',?,?,?)`);
  m.run("2026-12-07T15:05:00.000Z", 0.62, 0.64);
  m.run("2026-12-07T16:59:00.000Z", 0.66, 0.68);
  const h = await historyReport(env, configFromEnv(env));
  assert.equal(h.rows[0].clv5, 3);
  assert.equal(h.rows[0].clvClose, 7);
  assert.equal(h.clv.overall.n, 1);
  assert.match(h.clv.verdict, /collecting/);
});
