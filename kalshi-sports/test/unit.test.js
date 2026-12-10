import test from "node:test";
import assert from "node:assert/strict";
import { configFromEnv, liveOrdersAllowed } from "../src/config.js";
import { consensus, devig } from "../src/odds.js";
import { eventDateUtc, labelMatchesTeam, matchEvents, outcomeForLabel } from "../src/match.js";
import { pickTradeForEvent } from "../src/strategy.js";
import { nextLadderStep } from "../src/settle.js";
import { parseBook, availableAtOrBelow } from "../src/kalshi.js";
import { oddsGame } from "./helpers.js";

const NOW = Date.parse("2026-12-07T15:00:00Z");
const START = "2026-12-07T18:00:00Z";
const config = configFromEnv({ SPORTS_TRADING_ENABLED: "true" });

test("config defaults to paper and refuses live without every switch", () => {
  assert.equal(config.paper, true);
  assert.equal(liveOrdersAllowed(config), false);
  const live = configFromEnv({ SPORTS_TRADING_ENABLED: "true", SPORTS_PAPER_MODE: "false", KALSHI_LIVE_KEY_ID: "k", KALSHI_LIVE_PRIVATE_KEY: "x" });
  assert.equal(liveOrdersAllowed(live), false, "no ACK -> no live orders");
  assert.equal(liveOrdersAllowed({ ...live, acknowledged: true }), true);
});

test("devig removes the margin", () => {
  const p = devig([{ name: "A", price: 1.5 }, { name: "B", price: 2.6 }]);
  assert.ok(Math.abs(p.A + p.B - 1) < 1e-12);
  assert.ok(p.A > 0.62 && p.A < 0.64);
  assert.equal(devig([{ name: "A", price: 1.01 }, { name: "B", price: 1.01 }]), null, "absurd overround rejected");
});

test("consensus weights sharp books and drops stale lines", () => {
  const g = oddsGame({ home: "Buffalo Bills", away: "Kansas City Chiefs", pHome: 0.7, start: START, updated: new Date(NOW - 60e3).toISOString() });
  g.bookmakers[0].markets[0].outcomes = [{ name: "Buffalo Bills", price: 1.35 }, { name: "Kansas City Chiefs", price: 3.6 }]; // pinnacle ~0.727
  g.bookmakers.push({ key: "stalebook", last_update: "2026-12-01T00:00:00Z", markets: [{ key: "h2h", last_update: "2026-12-01T00:00:00Z",
    outcomes: [{ name: "Buffalo Bills", price: 3 }, { name: "Kansas City Chiefs", price: 1.4 }] }] });
  const c = consensus(g, config, NOW);
  assert.equal(c.books, 4);
  assert.deepEqual(c.sharpBooks, ["pinnacle"]);
  assert.ok(c.probs["Buffalo Bills"] > 0.7 && c.probs["Buffalo Bills"] < 0.727);
});

test("team label matching", () => {
  assert.ok(labelMatchesTeam("Kansas City", "Kansas City Chiefs"));
  assert.ok(labelMatchesTeam("KC", "Kansas City Chiefs"));
  assert.ok(labelMatchesTeam("New York G", "New York Giants"));
  assert.ok(!labelMatchesTeam("New York G", "New York Jets"));
  assert.ok(labelMatchesTeam("LA Lakers", "Los Angeles Lakers"));
  assert.equal(outcomeForLabel("Los Angeles", ["Los Angeles Rams", "Los Angeles Chargers"]), null, "ambiguous -> no match");
  assert.equal(outcomeForLabel("Tie", ["Arsenal", "Chelsea", "Draw"]), "Draw");
  assert.equal(eventDateUtc("KXNFLGAME-26DEC07KCBUF"), Date.UTC(2026, 11, 7));
});

test("matchEvents pairs Kalshi markets with the right game only", () => {
  const games = [
    oddsGame({ home: "Buffalo Bills", away: "Kansas City Chiefs", pHome: 0.6, start: START, updated: START }),
    oddsGame({ home: "New York Jets", away: "Miami Dolphins", pHome: 0.5, start: START, updated: START })
  ];
  const markets = [
    { event_ticker: "KXNFLGAME-26DEC07KCBUF", ticker: "KXNFLGAME-26DEC07KCBUF-KC", yes_sub_title: "Kansas City", status: "active" },
    { event_ticker: "KXNFLGAME-26DEC07KCBUF", ticker: "KXNFLGAME-26DEC07KCBUF-BUF", yes_sub_title: "Buffalo", status: "active" },
    { event_ticker: "KXNFLGAME-26DEC14KCBUF", ticker: "KXNFLGAME-26DEC14KCBUF-KC", yes_sub_title: "Kansas City", status: "active" }, // wrong date
    { event_ticker: "KXNFLGAME-26DEC07NYGDAL", ticker: "KXNFLGAME-26DEC07NYGDAL-NYG", yes_sub_title: "New York G", status: "active" }
  ];
  const { matched, unmatched } = matchEvents(markets, games);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].game.home_team, "Buffalo Bills");
  assert.deepEqual(matched[0].markets.map((m) => m.outcomeName), ["Kansas City Chiefs", "Buffalo Bills"]);
  assert.equal(unmatched.length, 2);
});

function scenario(pHome, buffAsk, { books, updated = new Date(NOW - 60e3).toISOString() } = {}) {
  const game = oddsGame({ home: "Buffalo Bills", away: "Kansas City Chiefs", pHome, start: START, updated, ...(books ? { books } : {}) });
  const matched = { event: "KXNFLGAME-26DEC07KCBUF", game, markets: [
    { market: { ticker: "KXNFLGAME-26DEC07KCBUF-BUF" }, outcomeName: "Buffalo Bills" },
    { market: { ticker: "KXNFLGAME-26DEC07KCBUF-KC" }, outcomeName: "Kansas City Chiefs" }
  ] };
  const book = (yesAsk) => parseBook({ orderbook_fp: { yes_dollars: [[(yesAsk - 0.02).toFixed(2), "50"]], no_dollars: [[(1 - yesAsk).toFixed(2), "50"]] } });
  const quotes = { "KXNFLGAME-26DEC07KCBUF-BUF": book(buffAsk), "KXNFLGAME-26DEC07KCBUF-KC": book(+(1 - buffAsk + 0.02).toFixed(2)) };
  return { matched, quotes };
}

test("pickTrade takes the edge and respects every gate", () => {
  let { matched, quotes } = scenario(0.72, 0.66);
  let r = pickTradeForEvent(matched, quotes, config, NOW);
  assert.ok(r.best, JSON.stringify(r.rejected));
  assert.equal(r.best.ticker, "KXNFLGAME-26DEC07KCBUF-BUF");
  assert.equal(r.best.direction, "yes");
  assert.ok(r.best.edge >= config.minEdge);

  ({ matched, quotes } = scenario(0.72, 0.71)); // priced fairly -> no edge after fees
  assert.equal(pickTradeForEvent(matched, quotes, config, NOW).best, null);

  ({ matched, quotes } = scenario(0.80, 0.60)); // 20c "edge" is too good to be true
  r = pickTradeForEvent(matched, quotes, config, NOW);
  assert.equal(r.best, null);
  assert.ok(r.rejected.bigDisagreement > 0);

  ({ matched, quotes } = scenario(0.72, 0.66, { books: ["pinnacle", "draftkings"] })); // too few books
  assert.equal(pickTradeForEvent(matched, quotes, config, NOW).rejected.fewBooks, 1);

  ({ matched, quotes } = scenario(0.72, 0.66));
  assert.equal(pickTradeForEvent(matched, quotes, config, Date.parse(START) - 5 * 6e4).rejected.outsideWindow, 1, "too close to kickoff");
});

test("books disagreeing blocks the trade (volatility gate)", () => {
  const { matched, quotes } = scenario(0.72, 0.66);
  matched.game.bookmakers[1].markets[0].outcomes = [{ name: "Buffalo Bills", price: 1.95 }, { name: "Kansas City Chiefs", price: 1.95 }];
  const r = pickTradeForEvent(matched, quotes, config, NOW);
  assert.equal(r.best, null);
  assert.ok(r.rejected.booksDisagree > 0);
});

test("liquidity counts only levels at or below the approved price", () => {
  const q = parseBook({ orderbook_fp: { yes_dollars: [], no_dollars: [["0.30", "10"], ["0.34", "5"]] } });
  assert.equal(q.yesAsk, 0.66);
  assert.equal(availableAtOrBelow(q, "yes", 0.66), 5);
  assert.equal(availableAtOrBelow(q, "yes", 0.70), 15);
});

test("ladder steps like the BTC bot", () => {
  const L = [5, 10, 20];
  assert.equal(nextLadderStep(L, null).step, 0);
  assert.equal(nextLadderStep(L, { ladder_step: 0, outcome_side: "yes", market_result: "no", ticker: "t" }).step, 1);
  assert.equal(nextLadderStep(L, { ladder_step: 1, outcome_side: "yes", market_result: "yes", ticker: "t" }).step, 0);
  assert.equal(nextLadderStep(L, { ladder_step: 2, outcome_side: "yes", market_result: "no", ticker: "t" }).step, 0);
  assert.ok(nextLadderStep(L, { ladder_step: 0, outcome_side: "yes", market_result: null, ticker: "t" }).wait);
});

test("college names as Kalshi writes them", () => {
  assert.ok(labelMatchesTeam("Boise St.", "Boise State Broncos"));
  assert.ok(labelMatchesTeam("Miami (FL)", "Miami Hurricanes"));
  assert.ok(!labelMatchesTeam("Miami (FL)", "Miami (OH) RedHawks"));
  assert.ok(labelMatchesTeam("St. Louis", "St Louis Blues"));
  assert.equal(outcomeForLabel("Texas", ["Texas Longhorns", "Texas Tech Red Raiders"]), null, "ambiguous inside one game -> skip");
  assert.equal(outcomeForLabel("Texas", ["Texas Longhorns", "Boise State Broncos"]), "Texas Longhorns");
});

import { parseRules, ruleTriggered, replay, learnedStop } from "../src/exits.js";

test("exit rules", () => {
  const [value, gain, lock, loss, doubt, trail] = parseRules("value:0.03,gain:0.7,lock:0.96,loss:0.4,doubt:0.05,trail:0.15");
  const o = (bid, p = NaN, started = false) => ({ bid, p, entry: 0.6, started });
  assert.ok(ruleTriggered(value, o(0.76, 0.72), {}));
  assert.ok(!ruleTriggered(value, o(0.76, 0.72, true), {}), "fair-value rules are pregame only");
  assert.ok(ruleTriggered(gain, o(0.88), {}) && !ruleTriggered(gain, o(0.87), {}));
  assert.ok(ruleTriggered(lock, o(0.96), {}));
  assert.ok(ruleTriggered(loss, o(0.36), {}) && !ruleTriggered(loss, o(0.37), {}));
  assert.ok(ruleTriggered(doubt, o(0.5, 0.55), {}));
  const mem = {};
  assert.ok(!ruleTriggered(trail, o(0.8), mem));
  assert.ok(ruleTriggered(trail, o(0.65), mem), "15c off the 0.80 peak");
  assert.deepEqual(parseRules("bogus:1,loss:x"), []);
});

test("replay and stop learning need evidence", () => {
  const marks = [0.55, 0.4, 0.3].map((bid, i) => ({ ts: new Date(i * 6e4).toISOString(), bid, p: NaN }));
  const r = replay({ take: [], stop: parseRules("loss:0.4") }, marks, 0.6, 0.02, 0, 0);
  assert.equal(r.exitBid, 0.3);
  assert.equal(replay({ take: [], stop: [] }, marks, 0.6, 0.02, 0, 0).pc, -0.62);
  const cfg = { stopLearnMinTrades: 40, stopLearnConfidence: 1.5 };
  const c = (n, mean, sd) => ({ rule: { kind: "loss", x: 0.4 }, n, sumDiff: n * mean, sumDiff2: (n - 1) * sd * sd + n * mean * mean });
  assert.equal(learnedStop({ candidates: { a: c(20, 0.1, 0.1) } }, cfg), null, "too few trades");
  assert.equal(learnedStop({ candidates: { a: c(100, 0.01, 0.3) } }, cfg), null, "improvement within noise");
  assert.deepEqual(learnedStop({ candidates: { a: c(100, 0.08, 0.3) } }, cfg), { kind: "loss", x: 0.4 });
});

import { estimatedStart } from "../src/match.js";
import { creditBudget } from "../src/odds.js";
import { fakeD1 as d1 } from "./helpers.js";

test("start times: cricket tickers carry ET time; others use expiry - 3h", () => {
  assert.equal(new Date(estimatedStart("KXTESTMATCH-26DEC082120NZAUS", { expected_expiration_time: "2026-12-14T02:20:00Z" })).toISOString(), "2026-12-09T02:20:00.000Z");
  assert.equal(new Date(estimatedStart("KXWODIMATCH-26JUL192330AUSSRI")).toISOString(), "2026-07-20T03:30:00.000Z", "summer time: ET = UTC-4");
  assert.equal(new Date(estimatedStart("KXNFLGAME-26DEC07DALSEA", { expected_expiration_time: "2026-12-08T04:15:00Z" })).toISOString(), "2026-12-08T01:15:00.000Z");
});

test("cricket draw market maps to the books' Draw outcome", () => {
  assert.equal(outcomeForLabel("Draw/Tie", ["New Zealand", "Australia", "Draw"]), "Draw");
  assert.equal(outcomeForLabel("New Zealand", ["New Zealand", "Australia", "Draw"]), "New Zealand");
});

test("credit budget spreads what is left until the reset and funds sports in priority order", async () => {
  const env = { DB: d1() };
  const cfg = { ...configFromEnv({}), oddsRegions: "eu", oddsResetDay: 1, oddsCreditFloor: 15, oddsRefreshSeconds: 1800 };
  const now = Date.parse("2026-12-07T12:00:00Z"); // 588 h until Jan 1
  await creditBudget(env, cfg, now); // creates the table
  env.DB._db.prepare(`INSERT INTO sports_odds_cache (sport_key,fetched_at,body,credits_remaining) VALUES ('x',?,'[]','483')`).run(new Date(now).toISOString());
  const b = await creditBudget(env, cfg, now);
  assert.equal(b.summary.remaining, 483);
  // (483-15)/588 = 0.80 refreshes/hour -> at most 1 sport can be kept within 2h-fresh odds
  assert.equal(b.affordableSports(4), 1);
  assert.ok(b.refreshSeconds(1) >= 4400 && b.refreshSeconds(1) <= 4600, String(b.refreshSeconds(1)));
  env.DB._db.prepare(`UPDATE sports_odds_cache SET credits_remaining='19000'`).run();
  const rich = await creditBudget(env, cfg, now);
  assert.equal(rich.affordableSports(4), 4);
  assert.equal(rich.refreshSeconds(4), 1800, "plenty of credits: configured 30-min refresh");
});

test("hockey: regulation-time three-way lines are kept out of a two-way (incl. OT) market", async () => {
  const { consensus } = await import("../src/odds.js");
  const cfg = { oddsMaxAgeSeconds: 3600, sharpBooks: ["pinnacle"], sharpWeight: 3 };
  const now = Date.parse("2026-12-09T18:00:00Z"), up = new Date(now - 6e4).toISOString();
  const book = (key, outcomes) => ({ key, last_update: up, markets: [{ key: "h2h", last_update: up, outcomes }] });
  const game = { bookmakers: [
    book("eurobook", [{ name: "New Jersey Devils", price: 1.85 }, { name: "Detroit Red Wings", price: 3.6 }, { name: "Draw", price: 4.4 }]), // listed first
    book("pinnacle", [{ name: "New Jersey Devils", price: 1.55 }, { name: "Detroit Red Wings", price: 2.55 }]),
    book("fanduel", [{ name: "New Jersey Devils", price: 1.53 }, { name: "Detroit Red Wings", price: 2.6 }])
  ] };
  const two = consensus(game, cfg, now, { draw: false });
  assert.equal(two.books, 2);
  assert.ok(Math.abs(two.probs["New Jersey Devils"] + two.probs["Detroit Red Wings"] - 1) < 1e-9);
  assert.ok(two.probs["New Jersey Devils"] > 0.6);
  const three = consensus(game, cfg, now, { draw: true });
  assert.equal(three.books, 1);
  assert.ok("Draw" in three.probs);
  assert.equal(consensus(game, cfg, now).books, 2, "default: the kind most (sharp-weighted) books quote");
});

test("a take-profit never sells at a loss (bid after fee must beat price + fee paid)", async () => {
  const { exitDecision } = await import("../src/exits.js");
  const policy = { take: [{ kind: "value", x: 0.03 }], stop: [] };
  // fair value says 0.52 (wrong), bought at 0.65: selling at 0.64 'because it is above fair' would book a loss
  assert.equal(exitDecision(policy, { bid: 0.64, p: 0.52, entry: 0.65, entryFee: 0.02, started: false }, {}), null);
  assert.equal(exitDecision(policy, { bid: 0.72, p: 0.6, entry: 0.65, entryFee: 0.02, started: false }, {}).kind, "take");
});

test("take-profit learning: keeps the starting rule until enough trades, then retunes or drops each kind", async () => {
  const { learnedTake } = await import("../src/exits.js");
  const config = { takeRules: [{ kind: "value", x: 0.03 }, { kind: "gain", x: 0.85 }, { kind: "lock", x: 0.98 }], stopLearnMinTrades: 40 };
  const cand = (kind, x, n, mean) => ({ rule: { kind, x }, n, sumDiff: mean * n, sumDiff2: (mean * mean + 0.0001) * n });
  assert.deepEqual(learnedTake(null, config).rules, config.takeRules);
  const lab = { candidates: {
    a: cand("gain", 0.7, 50, -0.02), b: cand("gain", 0.95, 50, 0.004), c: cand("gain", 0.85, 50, 0.001),
    d: cand("lock", 0.97, 50, -0.01), e: cand("lock", 0.99, 50, -0.002),
    f: cand("value", 0.03, 10, 0.05) } };
  const r = learnedTake(lab, config);
  assert.deepEqual(r.decided, { value: "starting", gain: "retuned", lock: "dropped" });
  assert.deepEqual(r.rules, [{ kind: "value", x: 0.03 }, { kind: "gain", x: 0.95 }]);
});

test("cricket: only full-member internationals and big leagues are traded", async () => {
  const { cricketCompetition } = await import("../src/cricket.js");
  const ok = (series, labels) => cricketCompetition(series, labels);
  assert.deepEqual(ok("KXODIMATCH", ["South Africa", "Bangladesh"]), { ok: true, competition: "International" });
  assert.equal(ok("KXTESTMATCH", ["New Zealand", "Australia", "Draw/Tie"]).ok, true);
  assert.equal(ok("KXT20MATCH", ["West Indies", "Ireland"]).competition, "International");
  for (const labels of [["Uganda", "Jersey"], ["Kuwait", "Jersey"], ["Italy", "Canada"], ["South Africa A", "England Lions"], ["England", "CSA Invitation XI"],
    ["Gambia", "Mali"], ["Auckland Aces", "Wellington Firebirds", "Draw/Tie"], ["Nairobi Lions", "Eldoret Tigers"], ["Nepal", "Namibia"]]) {
    assert.equal(ok(labels.length === 3 ? "KXTESTMATCH" : "KXT20MATCH", labels).ok, false, labels.join(" v "));
  }
  assert.equal(ok("KXT20MATCH", ["Melbourne Renegades", "Perth Scorchers"]).competition, "BBL");
  assert.equal(ok("KXT20MATCH", ["Desert Vipers", "Abu Dhabi Knight Riders"]).competition, "ILT20");
  assert.equal(ok("KXT20MATCH", ["Mi Emirates", "Sharjah Warriorz"]).competition, "ILT20");
  assert.equal(ok("KXT20MATCH", ["Melbourne Renegades", "Desert Vipers"]).ok, false, "teams from different leagues");
  assert.equal(ok("KXIPLGAME", ["Mumbai Indians", "Chennai Super Kings"]).competition, "IPL");
  assert.equal(ok("KXCPLMATCH", ["Barbados Royals", "Jamaica Kingsmen"]).competition, "CPL");
});
