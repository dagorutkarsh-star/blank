import test from "node:test";
import assert from "node:assert/strict";
import { historyReport } from "../src/history.js";
import { ensureSchema } from "../src/db.js";
import { configFromEnv } from "../src/config.js";
import { fakeD1 } from "./helpers.js";

test("bet history: every bet with its result, P/L, running total and summaries", async () => {
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true" };
  await ensureSchema(env);
  const ins = env.DB._db.prepare(`INSERT INTO sports_orders (capture_id,paper,lane_id,event_ticker,ticker,game,team,outcome_side,book_side,signal_probability,
    signal_edge,signal_price_dollars,contracts,status,fill_count,average_fill_price_dollars,average_fee_paid_dollars,market_result,realized_pnl_dollars,
    hold_pnl_dollars,exit_contracts,exit_price_dollars,exit_reason,entry_mode,error,created_at,settled_at,updated_at) VALUES (?,1,?,?,?,?,?,'yes','bid',0.7,0.03,0.6,?,?,?,?,0.02,?,?,?,?,?,?,?,?,?,?,?)`);
  //        id    lane         event ticker game team contracts status fill price result pnl hold exitC exitP reason mode err created settled
  ins.run("A", "KXNFLGAME", "E1", "E1-BUF", "KC @ BUF", "Buffalo", 70, "FILLED", 70, 0.66, "yes", 22.4, null, null, null, null, "pregame", null, "2026-12-07T15:00:00Z", "2026-12-08T03:00:00Z", "x");
  ins.run("B", "KXNBAGAME", "E2", "E2-DEN", "SAC @ DEN", "Denver", 40, "FILLED", 40, 0.6, "no", -24.8, null, null, null, null, "inplay", null, "2026-12-07T16:00:00Z", "2026-12-08T04:00:00Z", "x");
  ins.run("C", "KXNHLGAME", "E3", "E3-ANA", "WPG @ ANA", "Anaheim", 50, "EXITED", 50, 0.5, "no", 8.5, -26, 50, 0.7, "gain_70", "pregame", null, "2026-12-07T17:00:00Z", "2026-12-07T23:00:00Z", "x");
  ins.run("D", "KXNFLGAME", "E4", "E4-SEA", "DAL @ SEA", "Seattle", 60, "FILLED", 60, 0.7, null, null, null, null, null, null, "pregame", null, "2026-12-08T15:00:00Z", null, "x");
  ins.run("E", "KXNFLGAME", "E5", "E5-PIT", "HOU @ PIT", "Pittsburgh", 60, "NO_FILL", 0, null, null, null, null, null, null, null, "pregame", "LIVE_PRICE_EXCEEDS_LIMIT", "2026-12-08T16:00:00Z", null, "x");
  const h = await historyReport(env, configFromEnv(env));
  const by = Object.fromEntries(h.rows.map((r) => [r.id, r]));
  assert.equal(by.A.outcome, "WON");
  assert.equal(by.B.outcome, "LOST");
  assert.equal(by.C.outcome, "SOLD");
  assert.equal(by.C.holdPnl, -26);
  assert.equal(by.D.outcome, "OPEN");
  assert.equal(by.E.outcome, "NOT_FILLED");
  assert.equal(by.D.pnl, null);
  // running total in close-out order: C (23:00) 8.5 -> A 30.9 -> B 6.1
  assert.equal(by.C.cumulative, 8.5);
  assert.equal(by.A.cumulative, 30.9);
  assert.equal(by.B.cumulative, 6.1);
  assert.equal(h.summary.bets, 4);
  assert.equal(h.summary.won, 2);
  assert.equal(h.summary.lost, 1);
  assert.equal(h.summary.open, 1);
  assert.equal(h.summary.pnl, 6.1);
  assert.equal(h.summary.notFilled, 1);
  assert.equal(h.summary.maxDrawdown, 24.8);
  assert.equal(h.bySport.NFL.bets, 2);
  assert.equal(h.byMode.inplay.lost, 1);
  assert.equal(h.rows[0].id, "E", "newest first");
});
