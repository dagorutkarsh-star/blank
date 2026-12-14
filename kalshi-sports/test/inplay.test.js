import test from "node:test";
import assert from "node:assert/strict";
import {
  eventSides, gameState, goalShare, goalsModel, inplayScan, marginModel, modelProbs, normCdf, normInv, recordPregame, runInplayLab, ensureInplaySchema
} from "../src/inplay.js";
import { runAutoTrading } from "../src/index.js";
import { configFromEnv } from "../src/config.js";
import { publicMarket } from "../src/kalshi.js";
import { fakeD1 } from "./helpers.js";
import { ensureSchema } from "../src/db.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} vs ${b}`);

test("maths: normal cdf / inverse", () => {
  close(normCdf(0), 0.5, 1e-7);
  close(normCdf(1.96), 0.975, 1e-4);
  close(normInv(0.8), 0.8416, 1e-3);
});

test("margin model (NFL/NBA): pregame line at kickoff, lead matters more as time runs out", () => {
  close(marginModel(0, 0.65, 1, 13.5), 0.65, 1e-6, "no score, full game = pregame line");
  const early = marginModel(7, 0.5, 0.75, 13.5), late = marginModel(7, 0.5, 0.1, 13.5);
  assert.ok(early > 0.6 && early < 0.8, `early ${early}`);
  assert.ok(late > 0.9, `late ${late}`);
  assert.equal(marginModel(3, 0.3, 0, 13.5), 1, "game over: leader wins");
  assert.ok(marginModel(-3, 0.9, 0.5, 12) < 0.9, "trailing favourite loses some");
});

test("goals model (NHL): fitted share reproduces the pregame line; a 2-goal lead late is near-certain", () => {
  const s = goalShare(0.6, 6.1);
  close(goalsModel(0, 6.1 * s, 6.1 * (1 - s), 1, 0.5 + (s - 0.5) * 0.6), 0.6, 1e-3);
  assert.ok(goalsModel(2, 3, 3, 5 / 60, 0.5) > 0.95);
  assert.ok(goalsModel(1, 3, 3, 0.5, 0.5) > 0.65 && goalsModel(1, 3, 3, 0.5, 0.5) < 0.85);
});

test("reads Kalshi's live feed: clock, period, phase, data-quality flags", () => {
  const now = 1796617499e3;
  const fb = gameState("football_game", { status: "inprogress", quarter: 3, clock: "07:30", home_points: 17, away_points: 10, last_updated_ts: now / 1e3 - 30 }, now);
  assert.equal(fb.phase, "live");
  assert.equal(fb.secsLeft, 900 + 450);
  assert.equal(fb.quality, null);
  assert.equal(gameState("football_game", { status: "inprogress", quarter: 3, clock: "07:30", home_points: 1, away_points: 0, is_under_review: true }, now).quality.startsWith("score may change"), true);
  assert.equal(gameState("football_game", { status: "closed", quarter: 4, clock: "00:00", widget_status: "finished" }, now).phase, "final");
  assert.equal(gameState("football_game", { status: "scheduled", quarter: 1, clock: "15:00" }, now).phase, "pre");
  const nba = gameState("basketball_game", { status: "inprogress", period: 5, period_remaining_time: "3:10", home_points: 100, away_points: 100 }, now);
  assert.equal(nba.ot, true);
  const nhl = gameState("hockey_match", { status: "inprogress", period: 2, period_remaining_time: "10:00", home_points: 1, away_points: 2 }, now);
  assert.equal(nhl.secsLeft, 1200 + 600);
  assert.equal(gameState("cricket_match", { status: "not_started", widget_status: "pre" }, now).phase, "pre");
});

test("home / away from the ticker (away team first), draw markets are 'others'", () => {
  assert.deepEqual(eventSides("KXNFLGAME-26DEC06HOUPIT", ["PIT", "HOU"]), { home: "PIT", away: "HOU", others: [] });
  assert.deepEqual(eventSides("KXTESTMATCH-26DEC030300WARKNI", ["KNI", "WAR", "TIE"]), { home: "KNI", away: "WAR", others: ["TIE"] });
  assert.equal(eventSides("KXNFLGAME-26DEC06HOUPIT", ["PIT", "DAL"]), null);
});

test("cricket: provider win probability, with the draw for Tests; paused odds are not used", () => {
  const st = (h, a, status = "") => ({ type: "cricket_match", phase: "live", provider: { home: h, away: a, status } });
  const p = modelProbs(st(0.5, 0.3), { home: "NZ", away: "AUS", others: ["TIE"] });
  close(p.TIE, 0.2, 1e-9);
  assert.equal(modelProbs(st(0.802, 0.198), { home: "AUS", away: "NZ", others: ["TIE"] }), null, "feed ignoring the draw in a Test is not priced");
  const q = modelProbs(st(0.62, 0.4), { home: "IND", away: "SA", others: [] });
  close(q.IND + q.SA, 1, 1e-9);
  assert.equal(modelProbs(st(0.6, 0.4, "PAUSED"), { home: "IND", away: "SA", others: [] }), null);
});

// ---- end to end: a live NFL game in paper mode ----
const EVENT = "KXNFLGAME-26DEC07KCBUF";
const LIVE_NOW = Date.parse("2026-12-07T20:00:00Z"); // started 19:00 (expiry 22:00 - 3h)
const START = Date.parse("2026-12-07T19:00:00Z");

function liveFetch(state) {
  return async (input, init = {}) => {
    const url = String(input);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("the-odds-api.com")) return ok([]);
    const mk = (code, team, yb, ya) => ({ event_ticker: EVENT, ticker: `${EVENT}-${code}`, yes_sub_title: team, status: "active", expected_expiration_time: "2026-12-07T22:00:00Z",
      yes_bid_dollars: yb.toFixed(4), yes_ask_dollars: ya.toFixed(4), no_bid_dollars: (1 - ya).toFixed(4), no_ask_dollars: (1 - yb).toFixed(4), yes_ask_size_fp: "500" });
    const [bb, ba] = state.buf || [0.8, 0.82];
    if (url.includes("/markets?series_ticker=KXNFLGAME")) return ok({ markets: [mk("BUF", "Buffalo", bb, ba), mk("KC", "Kansas City", 1 - ba, 1 - bb)], cursor: "" });
    if (url.includes("/markets?series_ticker=")) return ok({ markets: [], cursor: "" });
    if (url.endsWith(`${EVENT}-BUF/orderbook?depth=100`)) return ok({ orderbook_fp: { yes_dollars: [[bb.toFixed(2), "500"]], no_dollars: [[(1 - ba).toFixed(2), "500"]] } });
    if (url.endsWith(`${EVENT}-KC/orderbook?depth=100`)) return ok({ orderbook_fp: { yes_dollars: [[(1 - ba).toFixed(2), "500"]], no_dollars: [[bb.toFixed(2), "500"]] } });
    if (url.includes(`/markets/${EVENT}-`)) {
      const won = state.result && (url.endsWith("-BUF") ? state.result : state.result === "yes" ? "no" : "yes"); // result = Buffalo's
      return ok({ market: { status: state.result ? "finalized" : "active", result: won || "", close_time: "2026-12-08T04:00:00Z" } });
    }
    if (/\/series\/[A-Z]+$/.test(url)) return ok({ series: { fee_type: "quadratic_with_maker_fees", fee_multiplier: 1 } });
    if (url.includes(`/milestones?related_event_ticker=${EVENT}`)) return ok({ milestones: [{ id: "m1", type: "football_game", start_date: new Date(START).toISOString(), primary_event_tickers: [EVENT] }] });
    if (url.includes("/live_data/football_game/milestone/m1")) return ok({ live_data: { details: state.live } });
    if (url.includes("/portfolio/")) throw new Error("paper mode must never touch the portfolio API");
    return new Response("{}", { status: 404 });
  };
}
const liveDetails = (home, away, quarter, clock) => ({ status: "inprogress", widget_status: "live", quarter, clock, home_points: home, away_points: away,
  last_updated_ts: Math.floor(LIVE_NOW / 1e3) - 20, is_under_review: false, pending_try: false, result_pending: false });

async function setup(extraEnv = {}) {
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_MAP: "americanfootball_nfl:KXNFLGAME", SPORTS_INPLAY_CRICKET: "true", SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL: "1", SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL: "90", ...extraEnv };
  await ensureInplaySchema(env);
  // pregame sportsbook line, recorded 30 minutes before kickoff: Buffalo (home) 60%
  await recordPregame(env, EVENT, { start: new Date(START).toISOString(), names: { BUF: "Buffalo Bills", KC: "Kansas City Chiefs" }, odds: { BUF: 0.6, KC: 0.4 } }, START - 30 * 6e4);
  return env;
}

test("in-play: buys when the score model and the price disagree two minutes running, ~$25, same-side rules", async () => {
  const state = { live: liveDetails(24, 17, 4, "10:00") }; // Buffalo up 7 with 10 minutes left: model ~0.91, Kalshi 0.80/0.82
  globalThis.fetch = liveFetch(state);
  const env = await setup();
  const first = await runAutoTrading(env, LIVE_NOW);
  assert.equal(first.orders.length, 0, "first sighting is never traded");
  assert.ok(first.inplay.rejected.unconfirmed >= 1, JSON.stringify(first.inplay));
  const g = first.inplay.games[0];
  assert.ok(g.model.BUF > 0.88 && g.model.BUF < 0.95, `model ${g.model.BUF}`);
  assert.equal(g.prior.source, "sportsbooks");

  const second = await runAutoTrading(env, LIVE_NOW + 6e4);
  const o = second.orders[0];
  assert.ok(o, JSON.stringify(second.inplay));
  assert.equal(o.inplay, true);
  assert.equal(o.status, "FILLED");
  assert.equal(o.ticker, `${EVENT}-BUF`);
  assert.equal(o.outcome, "yes");
  const row = env.DB._db.prepare(`SELECT entry_mode, backs, backs_home, max_loss_dollars FROM sports_orders`).get();
  assert.equal(row.entry_mode, "inplay");
  assert.equal(row.backs, "BUF");
  assert.equal(row.backs_home, 1);
  assert.ok(row.max_loss_dollars <= 25 + 1e-9 && row.max_loss_dollars > 20, `risk ${row.max_loss_dollars}`);
  // 10-minute cooldown, then a KC bet would conflict: Kansas City now looks cheap but the game already backs Buffalo
  state.buf = [0.97, 0.99];
  state.live = liveDetails(24, 17, 4, "08:00");
  await runAutoTrading(env, LIVE_NOW + 12 * 6e4);
  const r = await runAutoTrading(env, LIVE_NOW + 13 * 6e4);
  assert.ok(r.inplay.rejected.conflictsWithPosition >= 1 || r.inplay.rejected.lowProbability >= 1, JSON.stringify(r.inplay.rejected));
  assert.equal(env.DB._db.prepare(`SELECT COUNT(*) AS n FROM sports_orders WHERE backs!='BUF'`).get().n, 0);
});

test("in-play: a score change between minutes resets the confirmation; late game and review are skipped", async () => {
  const state = { live: liveDetails(24, 17, 4, "10:00") };
  globalThis.fetch = liveFetch(state);
  const env = await setup();
  await runAutoTrading(env, LIVE_NOW);
  state.live = liveDetails(27, 17, 4, "09:00"); // field goal: new score, no trade on the first minute of it
  const r = await runAutoTrading(env, LIVE_NOW + 6e4);
  assert.equal(r.orders.length, 0);
  state.live = liveDetails(24, 17, 4, "03:00");
  const late = await runAutoTrading(env, LIVE_NOW + 2 * 6e4);
  assert.ok(late.inplay.rejected.lateGame >= 1);
  state.live = { ...liveDetails(24, 17, 4, "09:00"), is_under_review: true };
  const rev = await runAutoTrading(env, LIVE_NOW + 3 * 6e4);
  assert.ok(rev.inplay.rejected.badFeed >= 1);
});

test("in-play: no pregame line recorded -> no trade; real money needs the lab's proof", async () => {
  const state = { live: liveDetails(24, 17, 4, "10:00") };
  globalThis.fetch = liveFetch(state);
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", ODDS_API_KEY: "test", SPORTS_MAP: "americanfootball_nfl:KXNFLGAME", SPORTS_INPLAY_CRICKET: "true", SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL: "1", SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL: "90" };
  const r = await runAutoTrading(env, LIVE_NOW);
  assert.ok(r.inplay.rejected.noPrior >= 1);

  const env2 = await setup();
  await ensureSchema(env2);
  const config = { ...configFromEnv(env2), paper: false };
  const listings = [{ sport: config.sports[0], markets: (await (await fetch("https://x/markets?series_ticker=KXNFLGAME")).json()).markets }];
  const cache = async (k, a, load) => load();
  await inplayScan(env2, config, listings, null, cache, LIVE_NOW);
  const s = await inplayScan(env2, config, listings, null, cache, LIVE_NOW + 6e4);
  assert.equal(s.signals.length, 0);
  assert.ok(s.rejected.notProvenForLive >= 1);
  const proven = { types: { football_game: { beatsMarket: true, scale: 1 } } };
  assert.equal((await inplayScan(env2, config, listings, proven, cache, LIVE_NOW + 6e4)).signals.length, 1);
});

test("in-play lab: fills results, scores model vs market, picks a scale only with enough games", async () => {
  const state = { live: liveDetails(24, 17, 4, "10:00") };
  globalThis.fetch = liveFetch(state);
  const env = await setup({ SPORTS_INPLAY_LAB_MIN_GAMES: "1", SPORTS_INPLAY_LAB_MIN_OBS: "2" });
  await runAutoTrading(env, LIVE_NOW);
  await runAutoTrading(env, LIVE_NOW + 6e4);
  state.result = "yes";
  const lab = await runInplayLab(env, configFromEnv(env), publicMarket, LIVE_NOW + 5 * 36e5);
  const fb = lab.types.football_game;
  assert.equal(fb.games, 1);
  assert.ok(fb.obs >= 4);
  assert.ok(fb.modelBrier < fb.marketBrier, "Buffalo won: the model (0.91) beat the market (0.81)");
  assert.equal(fb.beatsMarket, true, JSON.stringify(fb));
  const res = env.DB._db.prepare(`SELECT DISTINCT code, result FROM sports_inplay_obs ORDER BY code`).all();
  assert.equal(res.length, 2);
});

test("cricket in-play: runs ticking up between minutes do not block the confirmation", async () => {
  const CEV = "KXODIMATCH-26DEC070630BANSA";
  const NOWC = Date.parse("2026-12-07T16:00:00Z");
  const state = { runs: 140 };
  globalThis.fetch = async (input) => {
    const url = String(input);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    const mk = (code, team, yb, ya) => ({ event_ticker: CEV, ticker: `${CEV}-${code}`, yes_sub_title: team, status: "active",
      yes_bid_dollars: yb.toFixed(4), yes_ask_dollars: ya.toFixed(4), no_bid_dollars: (1 - ya).toFixed(4), no_ask_dollars: (1 - yb).toFixed(4) });
    if (url.includes("/markets?series_ticker=KXODIMATCH")) return ok({ markets: [mk("BAN", "Bangladesh", 0.55, 0.56), mk("SA", "South Africa", 0.44, 0.45)], cursor: "" });
    if (url.includes(`/milestones?related_event_ticker=${CEV}`)) return ok({ milestones: [{ id: "c1", type: "cricket_match", primary_event_tickers: [CEV] }] });
    if (url.includes("/live_data/cricket_match/milestone/c1")) return ok({ live_data: { details: { status: "live", widget_status: "live", home_total_runs: state.runs, away_total_runs: 250,
      home_win_probability: 0.34, away_win_probability: 0.66, odds_status: "OPEN", cricket_result: { scoreboard: { home: "South Africa", away: "Bangladesh" } } } } });
    if (/\/series\/[A-Z]+$/.test(url)) return ok({ series: { fee_type: "quadratic", fee_multiplier: 1 } });
    return new Response("{}", { status: 404 });
  };
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", SPORTS_MAP: "cricket_odi:KXODIMATCH", SPORTS_INPLAY_CRICKET: "true", SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL: "1", SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL: "90" };
  await ensureSchema(env);
  const config = configFromEnv(env);
  const listings = [{ sport: config.sports[0], markets: (await (await fetch("https://x/markets?series_ticker=KXODIMATCH")).json()).markets }];
  const cache = async (k, a, load) => load();
  await inplayScan(env, config, listings, null, cache, NOWC);
  state.runs = 143; // a few balls later
  const s = await inplayScan(env, config, listings, null, cache, NOWC + 6e4);
  assert.equal(s.signals.length, 1, JSON.stringify(s.rejected));
  assert.equal(s.signals[0].backs, "BAN"); // feed says Bangladesh 66%, Kalshi asks 56c: ~8.3c after fees, just over cricket's 8c bar
});

test("in-play limits: cricket needs 8c, at most 2 live bets per game, add-ons only while the price moves our way", async () => {
  const state = { live: liveDetails(24, 17, 4, "10:00") };
  globalThis.fetch = liveFetch(state);
  const env = await setup({ SPORTS_MAX_TRADES_PER_EVENT: "10", SPORTS_EVENT_COOLDOWN_SECONDS: "0" });
  await runAutoTrading(env, LIVE_NOW);
  const first = await runAutoTrading(env, LIVE_NOW + 6e4);
  assert.equal(first.orders[0]?.status, "FILLED", JSON.stringify(first.inplay?.rejected));
  // price drops (market moving against Buffalo) while the model still likes it: no add-on
  state.buf = [0.79, 0.81];
  await runAutoTrading(env, LIVE_NOW + 2 * 6e4);
  const down = await runAutoTrading(env, LIVE_NOW + 3 * 6e4);
  assert.equal(down.orders.length, 0);
  assert.ok(down.inplay.rejected.priceMovedAgainst >= 1, JSON.stringify(down.inplay.rejected));
  // price moves our way (and the model moves further): one add-on, then the 2-per-game limit
  state.buf = [0.84, 0.86];
  state.live = liveDetails(27, 17, 4, "10:00");
  await runAutoTrading(env, LIVE_NOW + 4 * 6e4);
  const up = await runAutoTrading(env, LIVE_NOW + 5 * 6e4);
  assert.equal(up.orders[0]?.status, "FILLED", JSON.stringify(up.inplay?.rejected));
  const third = await runAutoTrading(env, LIVE_NOW + 6 * 6e4);
  assert.equal(third.orders.length, 0);
  assert.ok(third.inplay.rejected.inplayMaxTrades >= 1);
});

test("in-play: small-league cricket is skipped without even reading its live feed", async () => {
  const CEV = "KXODIMATCH-26DEC082215UGAJER";
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input); calls.push(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    const mk = (code, team) => ({ event_ticker: CEV, ticker: `${CEV}-${code}`, yes_sub_title: team, status: "active", yes_bid_dollars: "0.5000", yes_ask_dollars: "0.5100" });
    if (url.includes("/markets?series_ticker=KXODIMATCH")) return ok({ markets: [mk("UGA", "Uganda"), mk("JER", "Jersey")], cursor: "" });
    return new Response("{}", { status: 404 });
  };
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", SPORTS_MAP: "cricket_odi:KXODIMATCH", SPORTS_INPLAY_CRICKET: "true", SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL: "1", SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL: "90" };
  await ensureSchema(env);
  const config = configFromEnv(env);
  const listings = [{ sport: config.sports[0], markets: (await (await fetch("https://x/markets?series_ticker=KXODIMATCH")).json()).markets }];
  const s = await inplayScan(env, config, listings, null, async (k, a, load) => load(), Date.parse("2026-12-09T08:00:00Z"));
  assert.equal(s.rejected.smallCricket, 1);
  assert.equal(calls.filter((u) => u.includes("milestone")).length, 0);
});

// ---- the Dec 2026 in-play changes (defaults) ----
const NEW_DEFAULTS = { SPORTS_INPLAY_CRICKET: "false", SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL: "0.5", SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL: "75" };

test("NBA/NFL in-play: model pulled halfway to the market, and nothing above 75c", async () => {
  // model ~0.91 vs Kalshi 0.80/0.82: blended 0.86 is only ~3c over the ask, and 82c is above the cap
  const state = { live: liveDetails(24, 17, 4, "10:00") };
  globalThis.fetch = liveFetch(state);
  const env = await setup(NEW_DEFAULTS);
  await runAutoTrading(env, LIVE_NOW);
  const r = await runAutoTrading(env, LIVE_NOW + 6e4);
  assert.equal(r.orders.length, 0, JSON.stringify(r.orders));
  assert.ok(r.inplay.rejected.overPriceCap >= 1, JSON.stringify(r.inplay.rejected));
  // same game, Kalshi at 0.70/0.72: blended 0.81 -> 9c over the ask, under the cap -> buys
  const s2 = { live: liveDetails(24, 17, 4, "10:00"), buf: [0.7, 0.72] };
  globalThis.fetch = liveFetch(s2);
  const env2 = await setup(NEW_DEFAULTS);
  await runAutoTrading(env2, LIVE_NOW);
  const r2 = await runAutoTrading(env2, LIVE_NOW + 6e4);
  assert.equal(r2.orders.length, 1, JSON.stringify(r2.inplay.rejected));
  const row = env2.DB._db.prepare(`SELECT signal_probability, average_fill_price_dollars FROM sports_orders`).get();
  assert.ok(row.signal_probability > 0.79 && row.signal_probability < 0.83, `blended p ${row.signal_probability}`);
  assert.ok(row.average_fill_price_dollars <= 0.75);
});

test("in-play bets are held to settlement: no take-profit sale even at 99c", async () => {
  const s = { live: liveDetails(24, 17, 4, "10:00"), buf: [0.7, 0.72] };
  globalThis.fetch = liveFetch(s);
  const env = await setup({ ...NEW_DEFAULTS, SPORTS_TAKE_PROFIT: "value:0.03,gain:0.85,lock:0.98" });
  await runAutoTrading(env, LIVE_NOW);
  await runAutoTrading(env, LIVE_NOW + 6e4);
  assert.equal(env.DB._db.prepare(`SELECT status FROM sports_orders`).get().status, "FILLED");
  s.buf = [0.99, 1];
  await runAutoTrading(env, LIVE_NOW + 2 * 6e4);
  assert.equal(env.DB._db.prepare(`SELECT status FROM sports_orders`).get().status, "FILLED", "held, not sold");
  // with in-play exits switched back on, the same 99c bid is sold
  const s3 = { live: liveDetails(24, 17, 4, "10:00"), buf: [0.7, 0.72] };
  globalThis.fetch = liveFetch(s3);
  const env3 = await setup({ ...NEW_DEFAULTS, SPORTS_TAKE_PROFIT: "value:0.03,gain:0.85,lock:0.98", SPORTS_INPLAY_EXITS: "true" });
  await runAutoTrading(env3, LIVE_NOW);
  await runAutoTrading(env3, LIVE_NOW + 6e4);
  s3.buf = [0.99, 1];
  await runAutoTrading(env3, LIVE_NOW + 2 * 6e4);
  assert.equal(env3.DB._db.prepare(`SELECT status FROM sports_orders`).get().status, "EXITED");
});

test("in-play cricket is off by default: skipped without reading its live feed", async () => {
  const CEV = "KXODIMATCH-26DEC090300INDAUS", calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input); calls.push(url);
    const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
    const mk = (code, team) => ({ event_ticker: CEV, ticker: `${CEV}-${code}`, yes_sub_title: team, status: "active", yes_bid_dollars: "0.5000", yes_ask_dollars: "0.5100" });
    if (url.includes("/markets?series_ticker=KXODIMATCH")) return ok({ markets: [mk("IND", "India"), mk("AUS", "Australia")], cursor: "" });
    return new Response("{}", { status: 404 });
  };
  const env = { DB: fakeD1(), SPORTS_TRADING_ENABLED: "true", SPORTS_MAP: "cricket_odi:KXODIMATCH" };
  await ensureSchema(env);
  const config = configFromEnv(env);
  const listings = [{ sport: config.sports[0], markets: (await (await fetch("https://x/markets?series_ticker=KXODIMATCH")).json()).markets }];
  const s = await inplayScan(env, config, listings, null, async (k, a, load) => load(), Date.parse("2026-12-09T08:00:00Z"));
  assert.equal(s.rejected.cricketOff, 1);
  assert.equal(calls.filter((u) => u.includes("milestone")).length, 0);
});
