// In-play backtest on settled Kalshi games: replays the live strategy (src/inplay.js model + the same entry rules)
// minute by minute, using Kalshi's own minute candles (bid/ask) for prices and ESPN play-by-play for score and clock.
//
//   node scripts/backtest.mjs --games 500 [--cache /tmp/bt-cache] [--mix NBA:250,NHL:200,NFL:50] [--delay 60] [--out report.json]
//   --delay N: use only plays at least N seconds old at each minute (tests for look-ahead from ESPN's timestamps)
//
// Limits, read before trusting the numbers:
//  - fills are assumed at the candle's closing ask (no queue, no slippage, full size available);
//  - the score at each minute is ESPN's last play at or before the candle's close (Kalshi's live feed can be a little
//    faster or slower, which the one-minute confirmation rule only partly covers);
//  - the pregame line is Kalshi's own mid just before the start (live trading prefers sportsbook odds when it has them);
//  - pregame (sportsbook-edge) bets cannot be replayed: there are no historical sportsbook odds on the free Odds API plan.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SPORT_MODELS, modelProbs, eventSides, marketCode } from "../src/inplay.js";
import { labelMatchesTeam } from "../src/match.js";
import { feePerContract } from "../src/util.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const GAMES = Number(args.games || 500);
const DELAY_MS = Number(args.delay || 0) * 1e3;
// NBA/NFL only (margin model): weight of the model vs the market mid (1 = model alone), and a lower price cap
const WEIGHT = Number(args.weight ?? 1), MARGIN_MAX_PRICE = Number(args.marginMaxPrice ?? 0.9); // look-ahead check: only use plays at least this many seconds old
const CACHE = args.cache || "/tmp/kalshi-bt-cache";
const MIX = Object.fromEntries(String(args.mix || "NBA:250,NHL:200,NFL:50").split(",").map((x) => x.split(":")).map(([k, v]) => [k, Number(v)]));
mkdirSync(CACHE, { recursive: true });

const K = "https://api.elections.kalshi.com/trade-api/v2";
const E = "https://site.api.espn.com/apis/site/v2/sports";
const SPORTS = {
  NBA: { series: "KXNBAGAME", espn: "basketball/nba", type: "basketball_game" },
  NHL: { series: "KXNHLGAME", espn: "hockey/nhl", type: "hockey_match" },
  NFL: { series: "KXNFLGAME", espn: "football/nfl", type: "football_game" }
};
// the live defaults (src/config.js)
const RULES = { minEdge: 0.06, maxDisagreement: 0.12, minProb: 0.55, minPrice: 0.55, maxPrice: 0.9, maxSpread: 0.04, maxMove: 0.06,
  minSecsLeft: 240, maxBets: 2, cooldownMs: 600e3, betDollars: 25, maxLoss: 200, feeRate: 0.07 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
async function get(url, { ttlForever = true } = {}) {
  const file = join(CACHE, createHash("sha1").update(url).digest("hex") + ".json");
  if (ttlForever && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const wait = lastCall + 120 - Date.now(); if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const res = await fetch(url).catch(() => null);
    if (res?.status === 429 || !res || res.status >= 500) { await sleep(1000 * 2 ** attempt); continue; }
    if (!res.ok) return null;
    const data = await res.json();
    writeFileSync(file, JSON.stringify(data));
    return data;
  }
  return null;
}
const num = (v) => (v === undefined || v === null || v === "" ? NaN : Number(v));

async function settledEvents(series, want) {
  const out = [];
  let cursor = "";
  while (out.length < want * 1.6) {
    const r = await get(`${K}/events?series_ticker=${series}&status=settled&limit=100&with_nested_markets=true${cursor ? `&cursor=${cursor}` : ""}`);
    if (!r?.events?.length) break;
    out.push(...r.events);
    cursor = r.cursor;
    if (!cursor) break;
  }
  return out;
}

// KXNBAGAME-26DEC06SACDEN -> 20261206
const MONTHS = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };
function eventDate(ticker) {
  const m = /-(\d{2})([A-Z]{3})(\d{2})/.exec(ticker);
  return m ? `20${m[1]}${MONTHS[m[2]]}${m[3]}` : null;
}

function clockSecs(text) {
  const s = String(text ?? "").trim();
  let m = /^(\d{1,2}):(\d{2})(?:\.\d+)?$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d{1,2})(?:\.\d+)?$/.exec(s);
  return m ? Number(m[1]) : NaN;
}

// ESPN plays -> [{ t, period, secsLeftInPeriod, home, away }] sorted by time
function timeline(sport, summary) {
  const spec = SPORT_MODELS[SPORTS[sport].type];
  let plays = summary?.plays || [];
  if (sport === "NFL") plays = (summary?.drives?.previous || []).flatMap((d) => d.plays || []);
  const raw = plays.map((p) => ({ t: Date.parse(p.wallclock), period: num(p.period?.number), clock: clockSecs(p.clock?.displayValue),
    home: num(p.homeScore), away: num(p.awayScore) })).filter((p) => Number.isFinite(p.t) && p.period >= 1 && Number.isFinite(p.clock) && Number.isFinite(p.home) && Number.isFinite(p.away));
  raw.sort((a, b) => a.t - b.t);
  // ESPN's NHL clock counts up (time elapsed in the period); detect it per game from the first period's plays
  const p1 = raw.filter((p) => p.period === 1);
  const countsUp = p1.length > 3 && p1[p1.length - 1].clock > p1[0].clock;
  for (const p of raw) p.left = countsUp ? Math.max(spec.periodSecs - p.clock, 0) : Math.min(p.clock, spec.periodSecs);
  return { plays: raw, countsUp };
}

function stateAt(sport, tl, t) {
  const spec = SPORT_MODELS[SPORTS[sport].type];
  let lo = 0, hi = tl.length - 1, idx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tl[mid].t <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (idx < 0 || idx === tl.length - 1) return null; // before the first play / after the last one (game over)
  const p = tl[idx];
  const ot = p.period > spec.periods;
  const secsLeft = ot ? 0 : (spec.periods - p.period) * spec.periodSecs + p.left;
  return { type: SPORTS[sport].type, phase: "live", home: p.home, away: p.away, period: p.period, clock: p.left, total: spec.periods * spec.periodSecs,
    ot, secsLeft, tau: secsLeft / (spec.periods * spec.periodSecs), quality: null };
}

const brier = (p, y) => (p - y) ** 2;

async function replayGame(sport, ev) {
  const markets = (ev.markets || []).filter((m) => ["yes", "no"].includes(String(m.result)));
  const codes = markets.map((m) => marketCode(ev.event_ticker, m.ticker));
  const sides = eventSides(ev.event_ticker, codes);
  if (!sides || sides.others.length) return { skip: "not a two-team game" };
  const homeM = markets.find((m) => marketCode(ev.event_ticker, m.ticker) === sides.home);
  const awayM = markets.find((m) => marketCode(ev.event_ticker, m.ticker) === sides.away);
  if (!homeM || !awayM) return { skip: "markets" };
  const date = eventDate(ev.event_ticker);
  const board = await get(`${E}/${SPORTS[sport].espn}/scoreboard?dates=${date}`);
  const espn = (board?.events || []).find((e) => {
    const cs = e.competitions?.[0]?.competitors || [];
    const h = cs.find((c) => c.homeAway === "home"), a = cs.find((c) => c.homeAway === "away");
    const lbl = (m) => m.yes_sub_title || m.subtitle || "";
    return h && a && labelMatchesTeam(lbl(homeM), h.team.displayName) && labelMatchesTeam(lbl(awayM), a.team.displayName);
  });
  if (!espn) return { skip: "no ESPN match" };
  const start = Date.parse(espn.date);
  const summary = await get(`${E}/${SPORTS[sport].espn}/summary?event=${espn.id}`);
  const { plays: tl, countsUp } = timeline(sport, summary);
  if (tl.length < 20) return { skip: "no play-by-play" };
  const from = Math.floor(start / 1e3) - 90 * 60, to = Math.floor(tl[tl.length - 1].t / 1e3) + 600;
  const cr = await get(`${K}/series/${SPORTS[sport].series}/markets/${homeM.ticker}/candlesticks?start_ts=${from}&end_ts=${to}&period_interval=1`);
  const candles = (cr?.candlesticks || []).map((c) => ({ t: Number(c.end_period_ts) * 1e3, yb: num(c.yes_bid?.close_dollars), ya: num(c.yes_ask?.close_dollars) }))
    .filter((c) => c.yb > 0 && c.ya > 0 && c.ya < 1 && c.ya >= c.yb).sort((a, b) => a.t - b.t);
  if (candles.length < 30) return { skip: "no candles" };
  const pre = candles.filter((c) => c.t <= start && c.t >= start - 60 * 6e4).at(-1);
  if (!pre) return { skip: "no pregame price" };
  const prior = (pre.yb + pre.ya) / 2;
  if (!(prior > 0.03 && prior < 0.97)) return { skip: "extreme prior" };
  const homeWon = homeM.result === "yes" ? 1 : 0;

  const obs = [], bets = [];
  let prev = null, backs = null, firstPrice = null, lastBet = -Infinity, exposure = 0;
  for (const c of candles) {
    if (c.t < start) continue;
    const state = stateAt(sport, tl, c.t - DELAY_MS);
    if (!state || state.ot) { prev = null; continue; }
    const probs = modelProbs(state, sides, prior, 1);
    if (!probs) { prev = null; continue; }
    const raw = probs[sides.home], mid = (c.yb + c.ya) / 2, lead = state.home - state.away;
    const margin = SPORT_MODELS[SPORTS[sport].type].kind === "margin";
    const q = margin ? WEIGHT * raw + (1 - WEIGHT) * mid : raw;
    const maxPrice = margin ? Math.min(RULES.maxPrice, MARGIN_MAX_PRICE) : RULES.maxPrice;
    obs.push({ model: raw, market: mid, y: homeWon });
    const cur = { model: q, mid, lead };
    if (state.secsLeft >= RULES.minSecsLeft && bets.length < RULES.maxBets && c.t - lastBet >= RULES.cooldownMs && c.ya - c.yb <= RULES.maxSpread + 1e-9) {
      let best = null;
      for (const direction of ["yes", "no"]) {
        const p = direction === "yes" ? q : 1 - q;
        const ask = direction === "yes" ? c.ya : 1 - c.yb;
        if (p < RULES.minProb || ask < RULES.minPrice - 1e-9 || ask > maxPrice + 1e-9) continue;
        const gap = p - ask, edge = gap - feePerContract(ask, 100, RULES.feeRate);
        if (edge < RULES.minEdge || gap > RULES.maxDisagreement + 1e-9) continue;
        const sideLead = direction === "yes" ? lead : -lead;
        const prevLead = prev ? (direction === "yes" ? prev.lead : -prev.lead) : null;
        if (!prev || prevLead !== sideLead) continue;
        const prevGap = direction === "yes" ? prev.model - prev.mid : prev.mid - prev.model;
        if (prevGap < RULES.minEdge / 2 || Math.abs(mid - prev.mid) > RULES.maxMove + 1e-9) continue;
        const team = direction === "yes" ? sides.home : sides.away;
        if (backs && backs !== team) continue;
        if (firstPrice && ask < firstPrice - 1e-9) continue;
        const contracts = Math.floor(RULES.betDollars / (ask + feePerContract(ask, 1, RULES.feeRate)) + 1e-9);
        const cost = contracts * ask + Math.ceil(RULES.feeRate * contracts * ask * (1 - ask) * 100 - 1e-9) / 100;
        if (exposure + cost > RULES.maxLoss) continue;
        if (!best || edge > best.edge) best = { direction, team, p, ask, edge, contracts, cost, t: c.t, state: `${state.home}-${state.away} P${state.period} ${Math.round(state.clock)}s` };
      }
      if (best) {
        const won = best.direction === "yes" ? homeWon : 1 - homeWon;
        best.won = won; best.pnl = Math.round((won * best.contracts - best.cost) * 100) / 100;
        bets.push(best); backs = best.team; firstPrice ??= best.ask; lastBet = c.t; exposure += best.cost;
      }
    }
    prev = cur;
  }
  return { event: ev.event_ticker, sport, start: espn.date, prior: Math.round(prior * 1000) / 1000, homeWon, countsUp, minutes: obs.length, obs, bets };
}

function report(games) {
  const sum = (bets) => {
    const n = bets.length, won = bets.filter((b) => b.won).length, staked = bets.reduce((a, b) => a + b.cost, 0), pnl = bets.reduce((a, b) => a + b.pnl, 0);
    const avgP = n ? bets.reduce((a, b) => a + b.p, 0) / n : null, avgAsk = n ? bets.reduce((a, b) => a + b.ask, 0) / n : null;
    // bootstrap-free standard error of P/L per bet
    const mean = n ? pnl / n : 0, sd = n > 1 ? Math.sqrt(bets.reduce((a, b) => a + (b.pnl - mean) ** 2, 0) / (n - 1)) : 0;
    return { bets: n, won, winRate: n ? +(won / n).toFixed(3) : null, staked: +staked.toFixed(2), pnl: +pnl.toFixed(2), roi: staked ? +(pnl / staked).toFixed(4) : null,
      avgModelP: avgP && +avgP.toFixed(3), avgPrice: avgAsk && +avgAsk.toFixed(3), pnlPerBet: n ? +mean.toFixed(2) : null, se: n > 1 ? +(sd / Math.sqrt(n)).toFixed(2) : null };
  };
  const all = games.flatMap((g) => g.bets.map((b) => ({ ...b, sport: g.sport })));
  const bySport = {}, byEdge = {}, byPrice = {};
  for (const s of new Set(games.map((g) => g.sport))) bySport[s] = { games: games.filter((g) => g.sport === s).length, ...sum(all.filter((b) => b.sport === s)) };
  for (const b of all) {
    const e = b.edge < 0.08 ? "6-8c" : b.edge < 0.1 ? "8-10c" : "10c+"; (byEdge[e] ||= []).push(b);
    const p = b.ask < 0.65 ? "55-65c" : b.ask < 0.75 ? "65-75c" : b.ask < 0.85 ? "75-85c" : "85-90c"; (byPrice[p] ||= []).push(b);
  }
  const cal = {};
  for (const s of new Set(games.map((g) => g.sport))) {
    const o = games.filter((g) => g.sport === s).flatMap((g) => g.obs);
    cal[s] = { minutes: o.length, modelBrier: +(o.reduce((a, x) => a + brier(x.model, x.y), 0) / o.length).toFixed(4),
      marketBrier: +(o.reduce((a, x) => a + brier(x.market, x.y), 0) / o.length).toFixed(4) };
  }
  // P/L curve and drawdown in time order
  let run = 0, peak = 0, dd = 0;
  for (const b of [...all].sort((a, b) => a.t - b.t)) { run += b.pnl; peak = Math.max(peak, run); dd = Math.max(dd, peak - run); }
  return { games: games.length, gamesWithBets: games.filter((g) => g.bets.length).length, total: { ...sum(all), maxDrawdown: +dd.toFixed(2) }, bySport,
    byEdge: Object.fromEntries(Object.entries(byEdge).map(([k, v]) => [k, sum(v)])), byPrice: Object.fromEntries(Object.entries(byPrice).map(([k, v]) => [k, sum(v)])),
    modelVsMarket: cal };
}

const games = [], skips = {};
for (const [sport, want] of Object.entries(MIX)) {
  if (!want || !SPORTS[sport]) continue;
  const events = await settledEvents(SPORTS[sport].series, want);
  let done = 0;
  for (const ev of events) {
    if (done >= want) break;
    try {
      const g = await replayGame(sport, ev);
      if (g.skip) { skips[`${sport}: ${g.skip}`] = (skips[`${sport}: ${g.skip}`] || 0) + 1; continue; }
      games.push(g); done += 1;
      if (done % 25 === 0) console.error(`${sport}: ${done}/${want} games`);
    } catch (e) { skips[`${sport}: error ${e.message.slice(0, 40)}`] = (skips[`${sport}: error ${e.message.slice(0, 40)}`] || 0) + 1; }
  }
  if (games.length >= GAMES) break;
}
const out = { rules: RULES, delaySeconds: DELAY_MS / 1e3, weightNbaNfl: WEIGHT, maxPriceNbaNfl: MARGIN_MAX_PRICE, ...report(games), skipped: skips,
  sampleBets: games.flatMap((g) => g.bets.map((b) => ({ event: g.event, ...b, t: new Date(b.t).toISOString() }))).slice(0, 40) };
if (args.out) writeFileSync(args.out, JSON.stringify({ ...out, games: games.map(({ obs, ...g }) => g) }, null, 1));
console.log(JSON.stringify(out, null, 1));
