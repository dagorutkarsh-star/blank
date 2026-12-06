import test from "node:test";
import assert from "node:assert/strict";
import { runAutoTrading } from "../src/index.js";
import { settleOrders } from "../src/settle.js";
import { fakeD1, oddsGame } from "./helpers.js";

const NOW = Date.parse("2026-12-07T15:00:00Z");
const START = "2026-12-07T18:00:00Z";

function mockFetch(state) {
  return async (input, init = {}) => {
    const url = String(input);
    state.calls.push(url.replace(/apiKey=[^&]+/, "apiKey=***"));
    const ok = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers });
    if (url.includes("the-odds-api.com")) {
      if (url.includes("americanfootball_nfl")) return ok([oddsGame({ home: "Buffalo Bills", away: "Kansas City Chiefs", pHome: 0.72, start: START, updated: new Date(NOW - 60e3).toISOString() })], { "x-requests-remaining": "480" });
      return ok([]);
    }
    if (url.includes("/markets?series_ticker=KXNFLGAME")) return ok({ markets: [
      { event_ticker: "KXNFLGAME-26DEC07KCBUF", ticker: "KXNFLGAME-26DEC07KCBUF-BUF", yes_sub_title: "Buffalo", status: "active" },
      { event_ticker: "KXNFLGAME-26DEC07KCBUF", ticker: "KXNFLGAME-26DEC07KCBUF-KC", yes_sub_title: "Kansas City", status: "active" }
    ], cursor: "" });
    if (url.includes("/markets?series_ticker=")) return ok({ markets: [], cursor: "" });
    if (url.endsWith("KXNFLGAME-26DEC07KCBUF-BUF/orderbook?depth=100")) return ok({ orderbook_fp: { yes_dollars: [["0.64", "400"]], no_dollars: [["0.34", "400"]] } });
    if (url.endsWith("KXNFLGAME-26DEC07KCBUF-KC/orderbook?depth=100")) return ok({ orderbook_fp: { yes_dollars: [["0.32", "400"]], no_dollars: [["0.66", "400"]] } });
    if (url.includes("/markets/KXNFLGAME-26DEC07KCBUF-")) return ok({ market: { status: state.result ? "finalized" : "active", result: state.result || "", close_time: "2026-12-08T04:00:00Z" } });
    if (url.includes("/portfolio/")) throw new Error("paper mode must never touch the portfolio API");
    return new Response("{}", { status: 404 });
  };
}

const FEE1 = (p) => Math.ceil(0.07 * p * (1 - p) * 100 - 1e-9) / 100;

test("paper run: $50 bet, cooldown, settles P/L, caches odds", async () => {
  const state = { calls: [], result: null };
  globalThis.fetch = mockFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };

  const first = await runAutoTrading(env, NOW);
  assert.equal(first.status, "READY");
  assert.equal(first.mode, "PAPER");
  assert.equal(first.orders.length, 1, JSON.stringify(first, null, 1));
  const o = first.orders[0];
  assert.equal(o.status, "FILLED");
  assert.equal(o.ticker, "KXNFLGAME-26DEC07KCBUF-BUF");
  assert.equal(o.outcome, "yes");
  assert.equal(o.price, 0.66);
  // capped at the worst-case price it is allowed to pay (ask + 1c slippage) plus fee, so it never exceeds $50
  assert.equal(o.filled, Math.floor(50 / (0.67 + FEE1(0.67))));
  assert.ok(o.filled * (0.66 + FEE1(0.66)) <= 50);

  const oddsCallsBefore = state.calls.filter((u) => u.includes("the-odds-api")).length;
  const second = await runAutoTrading(env, NOW + 60e3);
  assert.equal(second.orders.length, 0, "10-minute cooldown per game");
  assert.ok(second.rejected.eventCooldown >= 1);
  assert.equal(state.calls.filter((u) => u.includes("the-odds-api")).length, oddsCallsBefore, "odds served from cache");

  state.result = "yes";
  const settled = await settleOrders(env, Date.parse(START) + 4 * 36e5);
  const n = o.filled;
  const fee = Math.ceil(0.07 * n * 0.66 * 0.34 * 100 - 1e-9) / 100;
  assert.ok(Math.abs(settled[0].pnl - (n * (1 - 0.66) - fee)) < 1e-6);
});

test("several bets per game, all on the same outcome, never more than $200 at risk", async () => {
  globalThis.fetch = mockFetch({ calls: [] });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_MAX_TRADES_PER_EVENT: "10", ODDS_MAX_AGE_SECONDS: "86400" };
  for (let i = 0; i < 8; i += 1) await runAutoTrading(env, NOW + i * 11 * 6e4);
  const rows = env.DB._db.prepare(`SELECT backs, max_loss_dollars, contracts, average_fill_price_dollars, status FROM sports_orders WHERE status='FILLED'`).all();
  assert.ok(rows.length >= 4, `expected several bets, got ${rows.length}`);
  assert.equal(new Set(rows.map((r) => r.backs)).size, 1, "every bet backs the same outcome");
  assert.equal(rows[0].backs, "Buffalo Bills");
  for (const r of rows) assert.ok(r.max_loss_dollars <= 50 + 1e-9, `bet over $50: ${r.max_loss_dollars}`);
  const total = rows.reduce((a, r) => a + r.max_loss_dollars, 0);
  assert.ok(total <= 200 + 1e-9, `game risk ${total}`);
  assert.ok(total > 195, `should use most of the $200, used ${total}`);
});

test("an opposing bet on the same game is refused", async () => {
  globalThis.fetch = mockFetch({ calls: [] });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  await runAutoTrading(env, NOW); // creates the schema + a BUF bet
  // pretend the existing bet backs Kansas City instead: every new Buffalo bet now conflicts
  env.DB._db.prepare(`UPDATE sports_orders SET backs='Kansas City Chiefs'`).run();
  const r = await runAutoTrading(env, NOW + 11 * 6e4);
  assert.equal(r.orders.length, 0);
  assert.ok(r.rejected.conflictsWithPosition >= 1);
});

test("live mode stays locked without the acknowledgement", async () => {
  globalThis.fetch = mockFetch({ calls: [] });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", SPORTS_PAPER_MODE: "false", ODDS_API_KEY: "x", KALSHI_LIVE_KEY_ID: "k", KALSHI_LIVE_PRIVATE_KEY: "p" };
  assert.equal((await runAutoTrading(env, NOW)).status, "LOCKED");
});

test("daily loss limit halts trading", async () => {
  globalThis.fetch = mockFetch({ calls: [] });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "x" };
  await runAutoTrading(env, NOW);
  env.DB._db.prepare(`UPDATE sports_orders SET realized_pnl_dollars=-501, settled_at=?`).run(new Date(NOW).toISOString());
  assert.equal((await runAutoTrading(env, NOW + 60e3)).status, "HALTED");
});
