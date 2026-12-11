import test from "node:test";
import assert from "node:assert/strict";
import { runAutoTrading } from "../src/index.js";
import { settleOrders } from "../src/settle.js";
import { exitLabReport, runExitLab } from "../src/exits.js";
import { configFromEnv } from "../src/config.js";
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
    const bookOverride = Object.entries(state.books || {}).find(([t]) => url.endsWith(`${t}/orderbook?depth=100`));
    if (bookOverride) return ok({ orderbook_fp: bookOverride[1] });
    if (url.endsWith("KXNFLGAME-26DEC07KCBUF-BUF/orderbook?depth=100")) return ok({ orderbook_fp: { yes_dollars: [["0.64", "400"]], no_dollars: [["0.34", "400"]] } });
    if (url.endsWith("KXNFLGAME-26DEC07KCBUF-KC/orderbook?depth=100")) return ok({ orderbook_fp: { yes_dollars: [["0.32", "400"]], no_dollars: [["0.66", "400"]] } });
    if (url.includes("/markets/KXNFLGAME-26DEC07KCBUF-")) return ok({ market: { status: state.result ? "finalized" : "active", result: state.result || "", close_time: "2026-12-08T04:00:00Z" } });
    if (/\/series\/[A-Z]+$/.test(url)) return ok({ series: { ticker: url.split("/").pop(), fee_type: state.feeType || "quadratic_with_maker_fees", fee_multiplier: 1 } });
    if (url.includes("/milestones?related_event_ticker=KXNFLGAME-26DEC07KCBUF")) return ok({ milestones: [{ id: "m1", type: "football_game",
      start_date: state.milestoneStart || START, primary_event_tickers: ["KXNFLGAME-26DEC07KCBUF"], title: "KC at BUF" }] });
    if (url.includes("/live_data/football_game/milestone/m1")) return ok({ live_data: { details: state.live || { status: "scheduled", home_points: 0, away_points: 0, period: 0 } } });
    if (url.includes("/portfolio/")) {
      if (!state.portfolio) throw new Error("paper mode must never touch the portfolio API");
      return state.portfolio(url, init);
    }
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
  assert.equal(rows[0].backs, "BUF");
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
  env.DB._db.prepare(`UPDATE sports_orders SET backs='KC'`).run();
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

const BUF = "KXNFLGAME-26DEC07KCBUF-BUF";

test("take profit: sells when the market pays more than fair value, books P/L, then records the hold result", async () => {
  const state = { calls: [], result: null };
  globalThis.fetch = mockFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_MAX_TRADES_PER_EVENT: "1" };
  const first = await runAutoTrading(env, NOW);
  const bought = first.orders[0];
  assert.equal(bought.status, "FILLED");
  // the Kalshi market jumps to 0.80 bid while the books still say ~0.715
  state.books = { [BUF]: { yes_dollars: [["0.80", "500"]], no_dollars: [["0.18", "500"]] } };
  const r = await runAutoTrading(env, NOW + 2 * 6e4);
  const x = r.exits.find((e) => e.captureId === bought.captureId);
  assert.equal(x.status, "EXITED", JSON.stringify(r.exits));
  assert.equal(x.reason, "value_3");
  assert.equal(x.kind, "take");
  const n = bought.filled, feeIn = Math.ceil(0.07 * n * 0.66 * 0.34 * 100 - 1e-9) / 100, feeOut = Math.ceil(0.07 * n * 0.8 * 0.2 * 100 - 1e-9) / 100;
  assert.ok(Math.abs(x.pnl - (n * (0.80 - 0.66) - feeIn - feeOut)) < 0.01, `pnl ${x.pnl}`);
  // the game cannot flip to Kansas City after selling Buffalo
  const row = env.DB._db.prepare(`SELECT status, backs FROM sports_orders WHERE capture_id=?`).get(bought.captureId);
  assert.equal(row.status, "EXITED");
  // still marked after the sale, for the lab
  state.books = { [BUF]: { yes_dollars: [["0.85", "500"]], no_dollars: [["0.13", "500"]] } };
  await runAutoTrading(env, NOW + 3 * 6e4);
  assert.equal(env.DB._db.prepare(`SELECT COUNT(*) AS n FROM sports_marks WHERE capture_id=?`).get(bought.captureId).n, 2, "marked every minute after the buy, including after the sale");
  state.result = "yes";
  const settled = await settleOrders(env, Date.parse(START) + 4 * 36e5);
  const s = settled.find((v) => v.exited);
  assert.ok(s.hold > s.pnl, "holding a winner would have made more");
  assert.equal(env.DB._db.prepare(`SELECT realized_pnl_dollars FROM sports_orders WHERE capture_id=?`).get(bought.captureId).realized_pnl_dollars, x.pnl);
});

test("stop loss is learned: off until a stop beats holding over enough trades, then it sells", async () => {
  globalThis.fetch = mockFetch({ calls: [] });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_STOP_LEARN_MIN_TRADES: "10" };
  const config = configFromEnv(env);
  await runAutoTrading(env, NOW); // schema
  const db = env.DB._db;
  db.exec("DELETE FROM sports_orders; DELETE FROM sports_marks;");
  assert.deepEqual((await exitLabReport(env, config)).active.stop, [], "no stop before learning");
  // 30 settled trades bought at 0.60 whose price slid to 0.30 and then lost: a 40% stop would have saved ~0.30 each.
  // plus 10 winners that never dipped below 0.50.
  const ins = db.prepare(`INSERT INTO sports_orders (capture_id,paper,lane_id,event_ticker,ticker,outcome_side,book_side,signal_probability,signal_edge,
    signal_price_dollars,contracts,status,fill_count,average_fill_price_dollars,average_fee_paid_dollars,market_result,start_time,created_at,settled_at,updated_at)
    VALUES (?,1,'L','E',?,'yes','bid',0.7,0.03,0.6,10,'FILLED',10,0.6,0.02,?,?,?,?,?)`);
  const mark = db.prepare(`INSERT INTO sports_marks (capture_id,ts,bid,p) VALUES (?,?,?,NULL)`);
  for (let i = 0; i < 40; i += 1) {
    const id = `T${i}`, t0 = Date.parse("2026-11-01T00:00:00Z") + i * 864e5, lose = i < 30;
    ins.run(id, `X-${i}`, lose ? "no" : "yes", new Date(t0).toISOString(), new Date(t0 - 36e5).toISOString(), new Date(t0 + 1e7).toISOString(), new Date(t0).toISOString());
    const path = lose ? [0.58, 0.5, 0.42, 0.33, 0.3, 0.2, 0.05] : [0.62, 0.55, 0.7, 0.8, 0.9];
    path.forEach((b, k) => mark.run(id, new Date(t0 + k * 6e4).toISOString(), b));
  }
  const lab = await runExitLab(env, config, 100);
  assert.equal(lab.processed, 40);
  assert.ok(lab.activeStop && lab.activeStop.startsWith("loss_"), `learned ${lab.activeStop}`);
  const report = await exitLabReport(env, config);
  assert.equal(report.active.stop.length, 1);
  // a live position falling through the learned stop is now sold
  db.exec("DELETE FROM sports_orders;");
  const state = { calls: [] };
  globalThis.fetch = mockFetch(state);
  const r1 = await runAutoTrading(env, NOW);
  const bought = r1.orders[0];
  state.books = { [BUF]: { yes_dollars: [["0.30", "500"]], no_dollars: [["0.68", "500"]] } };
  const r2 = await runAutoTrading(env, NOW + 2 * 6e4);
  const x = r2.exits.find((e) => e.captureId === bought.captureId);
  assert.equal(x?.status, "EXITED", JSON.stringify(r2.exits));
  assert.equal(x.kind, "stop");
});

test("a game whose Kalshi start time disagrees with the sportsbook is skipped (likely a wrong match)", async () => {
  globalThis.fetch = mockFetch({ calls: [], milestoneStart: "2026-12-08T01:00:00Z" });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const r = await runAutoTrading(env, NOW);
  assert.equal(r.orders.length, 0);
  assert.equal(r.sports[0].startMismatch, 1);
});

test("series with an unknown fee structure are not traded", async () => {
  globalThis.fetch = mockFetch({ calls: [], feeType: "flat" });
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const r = await runAutoTrading(env, NOW);
  assert.match(r.sports[0].error, /UNSUPPORTED_FEE_TYPE/);
});

test("marks carry Kalshi live game status and our team's lead", async () => {
  const state = { calls: [] };
  globalThis.fetch = mockFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const bought = (await runAutoTrading(env, NOW)).orders[0];
  state.live = { status: "inprogress", home_points: 14, away_points: 10, period: 2, period_type: "Q", period_remaining_time: "05:12" };
  await runAutoTrading(env, NOW + 6e4);
  const m = env.DB._db.prepare(`SELECT game_status, period, lead, p FROM sports_marks WHERE capture_id=?`).get(bought.captureId);
  assert.equal(m.game_status, "inprogress");
  assert.equal(m.lead, 4, "we back Buffalo, the home team, up 14-10");
  assert.equal(m.p, null, "no fair-value rules once Kalshi says the game is live");
});

test("live exit uses the documented sell order, capped at what Kalshi says we hold", async () => {
  const sent = [];
  const state = { calls: [] };
  globalThis.fetch = mockFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const bought = (await runAutoTrading(env, NOW)).orders[0]; // paper fill, then flip the row to live
  env.DB._db.prepare(`UPDATE sports_orders SET paper=0`).run();
  Object.assign(env, { SPORTS_PAPER_MODE: "false", SPORTS_LIVE_ACK: "I_UNDERSTAND_LIVE_KALSHI_ORDERS", KALSHI_LIVE_KEY_ID: "k" });
  const { generateKeyPairSync } = await import("node:crypto");
  env.KALSHI_LIVE_PRIVATE_KEY = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  state.books = { [BUF]: { yes_dollars: [["0.80", "500"]], no_dollars: [["0.18", "500"]] } };
  state.portfolio = async (url, init) => {
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/portfolio/orders/") || url.includes("/portfolio/events/orders")) return ok({});
    if (url.includes("/portfolio/positions")) return ok({ market_positions: [{ ticker: BUF, position: 30 }] });
    if (url.endsWith("/portfolio/orders") && init.method === "POST") { sent.push(JSON.parse(init.body)); return ok({ order: { order_id: "o1", fill_count: 30, taker_fees_dollars: "0.48" } }); }
    if (url.includes("/portfolio/fills?order_id=o1")) return ok({ fills: [{ count: 30, yes_price_fixed: "0.8000", side: "yes", action: "sell" }] });
    if (url.includes("/portfolio/balance")) return ok({ balance_dollars: "0" });
    return new Response("{}", { status: 404 });
  };
  const r = await runAutoTrading(env, NOW + 2 * 6e4);
  const x = r.exits.find((e) => e.captureId === bought.captureId);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "sell");
  assert.equal(sent[0].side, "yes");
  assert.equal(sent[0].reduce_only, true);
  assert.equal(sent[0].count, 30, "only the 30 Kalshi says we hold, not the 72 recorded");
  assert.equal(sent[0].yes_price_dollars, "0.7800", "IOC floor = best bid - 2c");
  assert.equal(x.status, "PARTIAL_EXIT");
  assert.equal(x.price, 0.8);
});

test("no Odds API credits are spent when no game is near its trading window", async () => {
  const state = { calls: [] };
  const base = mockFetch(state);
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/markets?series_ticker=KXNFLGAME")) return new Response(JSON.stringify({ markets: [
      { event_ticker: "KXNFLGAME-26DEC14KCBUF", ticker: "KXNFLGAME-26DEC14KCBUF-BUF", yes_sub_title: "Buffalo", status: "active", expected_expiration_time: "2026-12-14T21:00:00Z" }
    ], cursor: "" }), { status: 200 });
    return base(input, init);
  };
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const r = await runAutoTrading(env, NOW);
  assert.equal(state.calls.filter((u) => u.includes("the-odds-api")).length, 0, JSON.stringify(state.calls));
  assert.equal(r.sports[0].gamesNearWindow, 0);
});

test("an NFL tie settles at the market's settlement value ($0.50), not as a loss", async () => {
  const state = { calls: [] };
  const base = mockFetch(state);
  globalThis.fetch = base;
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test" };
  const bought = (await runAutoTrading(env, NOW)).orders[0];
  globalThis.fetch = async (input, init) => String(input).includes("/markets/KXNFLGAME-26DEC07KCBUF-BUF") && !String(input).includes("orderbook")
    ? new Response(JSON.stringify({ market: { status: "finalized", result: "", settlement_value_dollars: "0.5000", close_time: "2026-12-08T04:00:00Z" } }), { status: 200 })
    : base(input, init);
  const settled = await settleOrders(env, Date.parse(START) + 4 * 36e5);
  const n = bought.filled, feeIn = Math.ceil(0.07 * n * 0.66 * 0.34 * 100 - 1e-9) / 100;
  assert.equal(settled[0].result, "split_50");
  assert.ok(Math.abs(settled[0].pnl - (n * (0.5 - 0.66) - feeIn)) < 1e-6, `pnl ${settled[0].pnl}`);
});

test("live markets: prices, fair value from cache (no credits), edge, bot bets", async () => {
  const state = { calls: [] };
  const base = mockFetch(state);
  const mk = (t, team, yb, ya) => ({ event_ticker: "KXNFLGAME-26DEC07KCBUF", ticker: t, yes_sub_title: team, status: "active", expected_expiration_time: "2026-12-07T21:00:00Z",
    yes_bid_dollars: yb, yes_ask_dollars: ya, no_bid_dollars: (1 - Number(ya)).toFixed(4), no_ask_dollars: (1 - Number(yb)).toFixed(4), yes_bid_size_fp: "100", yes_ask_size_fp: "80",
    last_price_dollars: ya, previous_price_dollars: "0.6000", volume_24h_fp: "12000", open_interest_fp: "50000" });
  globalThis.fetch = async (input, init) => String(input).includes("/markets?series_ticker=KXNFLGAME")
    ? new Response(JSON.stringify({ markets: [mk("KXNFLGAME-26DEC07KCBUF-BUF", "Buffalo", "0.6400", "0.6600"), mk("KXNFLGAME-26DEC07KCBUF-KC", "Kansas City", "0.3400", "0.3600")], cursor: "" }), { status: 200 })
    : base(input, init);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_MAP: "americanfootball_nfl:KXNFLGAME" };
  await runAutoTrading(env, NOW); // fills the odds cache and places a paper bet
  const before = state.calls.filter((u) => u.includes("the-odds-api")).length;
  const { liveMarkets } = await import("../src/live.js");
  const r = await liveMarkets(env, configFromEnv(env), async (k, a, load) => load(), NOW + 60e3);
  assert.equal(state.calls.filter((u) => u.includes("the-odds-api")).length, before, "live view never spends odds credits");
  const g = r.games[0];
  assert.equal(g.sides.length, 2);
  const buf = g.sides.find((s) => s.team === "Buffalo");
  assert.equal(buf.yesAsk, 0.66);
  assert.ok(buf.fair > 0.71 && buf.fair < 0.73);
  assert.equal(g.best.side, "YES");
  assert.equal(g.best.team, "Buffalo");
  assert.ok(g.best.edge > 0.02);
  assert.equal(g.bets.n, 1);
});

test("in-play only: with pregame betting off, a qualifying pregame edge places no order", async () => {
  const state = { calls: [], result: null };
  globalThis.fetch = mockFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_PREGAME_ENABLED: "false" };
  const run = await runAutoTrading(env, NOW);
  assert.equal(run.orders.length, 0, JSON.stringify(run.orders));
  const n = env.DB._db.prepare(`SELECT COUNT(*) AS n FROM sports_orders`).get().n;
  assert.equal(n, 0);
  assert.ok(state.calls.some((u) => u.includes("the-odds-api")), "pregame scan still runs (lines for the in-play model)");
});
