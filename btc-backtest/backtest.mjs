// Backtest of the live BTC hourly bot (btc-pulse-live-auto) on settled Kalshi KXBTCD hours.
// Replays its rules minute by minute (minutes 10-49 of each hour, first qualifying strike, one trade per hour):
//   p = Phi(ln(price/strike) / (sigma * sqrt(minutesLeft))), sigma = std dev of the last 300 one-minute Coinbase
//   log returns (model "current", without btc-pulse's calibration correction, which is not reproducible offline), or
//   EWMA(30-min half-life) x hour-of-day multiplier (model "v2"); filters: p >= minProb, ask <= maxPrice,
//   edge = p - ask - fee >= minEdge, p - ask <= maxDisagreement, 30-min/300-min volatility ratio <= maxVolRatio.
// Prices: Coinbase 1-minute candles (BTC) and Kalshi 1-minute candles (each strike's closing bid/ask), the last
// complete minute before the decision. Fills: taker at the ask (the live bot posts a maker order first, at bid + 1c).
//
//   node btc-backtest/backtest.mjs --hours 500 [--model current|v2] [--cache DIR] [--out report.json]
//   node btc-backtest/backtest.mjs --mode 15m --events 300   (same model on the 15-minute up/down contracts)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const MODE = args.mode || "hourly";
const HOURS = Number(args.hours || args.events || 500);
const MODEL = args.model || "current";
const CACHE = args.cache || "/tmp/btc-bt-cache";
mkdirSync(CACHE, { recursive: true });
// the live worker's settings (Cloudflare, plain-text vars, Dec 2026)
const RULES = { minProb: Number(args.minProb || 0.6), maxPrice: Number(args.maxPrice || 0.7), minEdge: Number(args.minEdge || 0.02),
  maxDisagreement: Number(args.maxDis || 0.1), maxVolRatio: 1.5, contracts: 5, firstMinute: 10, lastMinute: 49 };

const K = "https://api.elections.kalshi.com/trade-api/v2";
const CB = "https://api.exchange.coinbase.com/products/BTC-USD/candles";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function get(url) {
  const file = join(CACHE, createHash("sha1").update(url).digest("hex") + ".json");
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const wait = last + 130 - Date.now(); if (wait > 0) await sleep(wait);
    last = Date.now();
    const res = await fetch(url, { headers: { "User-Agent": "btc-backtest" } }).catch(() => null);
    if (!res || res.status === 429 || res.status >= 500) { await sleep(1000 * 2 ** attempt); continue; }
    if (!res.ok) return null;
    const data = await res.json();
    writeFileSync(file, JSON.stringify(data));
    return data;
  }
  return null;
}

function normalCdf(x) {
  const sign = x < 0 ? -1 : 1, z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fee = (p) => Math.ceil(0.07 * 100 * p * (1 - p) * 100 - 1e-9) / 100 / 100;
const V2_HOUR_MULT = [0.7973, 0.8930, 0.8525, 0.8690, 0.8483, 0.8381, 0.7933, 0.8928, 0.9552, 1.1431, 0.8797, 0.8012, 0.8131, 0.8432, 0.8865, 0.9014, 0.8083, 0.7787, 0.7474, 0.7696, 0.8991, 0.8261, 0.7883, 0.7381];
const etHour = (ms) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)));

// ---- Coinbase minute closes: map minute-start (s) -> close
const btc = new Map();
async function loadBtc(fromS, toS) {
  for (let s = Math.floor(fromS / 18000) * 18000; s < toS; s += 18000) { // 300-minute pages, aligned so the cache is reused
    const rows = await get(`${CB}?granularity=60&start=${new Date(s * 1e3).toISOString()}&end=${new Date((s + 18000) * 1e3).toISOString()}`);
    for (const r of rows || []) btc.set(Number(r[0]), Number(r[4]));
  }
}
// closes of the n complete minutes before time t (s), oldest first, with gap-normalised returns
function returnsBefore(t, n) {
  const rows = [];
  for (let m = Math.floor(t / 60) * 60 - 60; rows.length < n + 1 && m > t - (n + 60) * 60; m -= 60) if (btc.has(m)) rows.push([m, btc.get(m)]);
  rows.reverse();
  const r = [];
  for (let i = 1; i < rows.length; i += 1) r.push(Math.log(rows[i][1] / rows[i - 1][1]) / Math.sqrt(Math.max(1, (rows[i][0] - rows[i - 1][0]) / 60)));
  return { rows, r };
}
const sd = (r) => { const m = r.reduce((a, b) => a + b, 0) / r.length; return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)); };
function view(t) {
  const { rows, r } = returnsBefore(t, 300);
  if (r.length < 60) return null;
  const sigma = sd(r), volRatio = r.length >= 45 ? sd(r.slice(-29)) / sigma : NaN;
  const lam = Math.pow(0.5, 1 / 30), seed = r.slice(0, 50), mean = seed.reduce((a, b) => a + b, 0) / seed.length;
  let v = seed.reduce((a, b) => a + (b - mean) ** 2, 0) / (seed.length - 1);
  for (const x of r) v = lam * v + (1 - lam) * x * x;
  return { price: rows[rows.length - 1][1], sigma, sigmaV2: Math.sqrt(v) * V2_HOUR_MULT[etHour(t * 1e3)], volRatio };
}

async function settledEvents(series, want) {
  const out = []; let cursor = "";
  while (out.length < want) {
    const r = await get(`${K}/events?series_ticker=${series}&status=settled&limit=100&with_nested_markets=true${cursor ? `&cursor=${cursor}` : ""}`);
    if (!r?.events?.length) break;
    out.push(...r.events); cursor = r.cursor; if (!cursor) break;
  }
  return out.slice(0, want);
}

async function candles(tickers, series, fromS, toS) {
  const out = {};
  for (let i = 0; i < tickers.length; i += 20) {
    const part = tickers.slice(i, i + 20);
    const r = await get(`${K}/markets/candlesticks?market_tickers=${part.join(",")}&start_ts=${fromS}&end_ts=${toS}&period_interval=1`);
    for (const m of r?.markets || []) {
      out[m.market_ticker || m.ticker] = (m.candlesticks || []).map((c) => ({ t: Number(c.end_period_ts), yb: Number(c.yes_bid?.close_dollars), ya: Number(c.yes_ask?.close_dollars) }))
        .filter((c) => c.yb >= 0 && c.ya > 0).sort((a, b) => a.t - b.t);
    }
  }
  return out;
}
const quoteAt = (cs, t) => { let q = null; for (const c of cs || []) { if (c.t <= t) q = c; else break; } return q; };

function decide(v, minutesLeft, strikes, quotes, model) {
  let best = null; const rej = {};
  const sigma = model === "v2" ? v.sigmaV2 : v.sigma;
  for (const { ticker, strike } of strikes) {
    const pYes = clamp(normalCdf(Math.log(v.price / strike) / Math.max(sigma * Math.sqrt(minutesLeft), 2e-4)), 0.01, 0.99);
    const direction = pYes >= 0.5 ? "yes" : "no", p = direction === "yes" ? pYes : 1 - pYes;
    if (p < RULES.minProb) { rej.lowProbability = (rej.lowProbability || 0) + 1; continue; }
    const q = quotes[ticker];
    if (!q) { rej.noBook = (rej.noBook || 0) + 1; continue; }
    const ask = direction === "yes" ? q.ya : 1 - q.yb;
    if (!(ask > 0 && ask < 1) || ask > RULES.maxPrice + 1e-9) { rej.overPriceCap = (rej.overPriceCap || 0) + 1; continue; }
    const gap = p - ask, edge = gap - fee(ask);
    if (edge < RULES.minEdge) { rej.lowEdge = (rej.lowEdge || 0) + 1; continue; }
    if (gap > RULES.maxDisagreement + 1e-9) { rej.bigDisagreement = (rej.bigDisagreement || 0) + 1; continue; }
    if (!best || edge > best.edge) best = { ticker, strike, direction, p, ask, edge, pYes };
  }
  return { best, rej };
}

async function runHourly() {
  const events = await settledEvents("KXBTCD", HOURS);
  const closes = events.map((e) => Date.parse(e.markets?.[0]?.close_time)).filter(Number.isFinite);
  await loadBtc(Math.min(...closes) / 1e3 - 3600 - 330 * 60, Math.max(...closes) / 1e3);
  const trades = [], obs = [], skips = {};
  for (const e of events) {
    const closeS = Date.parse(e.markets?.[0]?.close_time) / 1e3, hourStart = closeS - 3600;
    const markets = (e.markets || []).filter((m) => Number(m.floor_strike) > 0 && ["yes", "no"].includes(m.result) && (m.strike_type == null || ["greater", "greater_or_equal"].includes(m.strike_type)));
    if (!markets.length) { skips.noMarkets = (skips.noMarkets || 0) + 1; continue; }
    // strikes that are among the 10 nearest at any minute of the window
    const want = new Set();
    for (let m = RULES.firstMinute; m <= RULES.lastMinute; m += 1) {
      const v = view(hourStart + m * 60 + 5); if (!v) continue;
      markets.slice().sort((a, b) => Math.abs(Math.log(v.price / a.floor_strike)) - Math.abs(Math.log(v.price / b.floor_strike))).slice(0, 10).forEach((x) => want.add(x.ticker));
    }
    if (!want.size) { skips.noBtc = (skips.noBtc || 0) + 1; continue; }
    const cs = await candles([...want], "KXBTCD", hourStart + 5 * 60, hourStart + 50 * 60);
    let traded = null, outcomeWhy = "NO_QUALIFYING_MARKET";
    for (let m = RULES.firstMinute; m <= RULES.lastMinute && !traded; m += 1) {
      const t = hourStart + m * 60 + 5, v = view(t); if (!v) continue;
      if (RULES.maxVolRatio > 0 && v.volRatio > RULES.maxVolRatio) { outcomeWhy = "VOLATILITY_SPIKE"; continue; }
      const near = markets.slice().sort((a, b) => Math.abs(Math.log(v.price / a.floor_strike)) - Math.abs(Math.log(v.price / b.floor_strike))).slice(0, 10)
        .map((x) => ({ ticker: x.ticker, strike: Number(x.floor_strike), result: x.result }));
      const quotes = Object.fromEntries(near.map((x) => [x.ticker, quoteAt(cs[x.ticker], t)]));
      // calibration data: every near strike's model vs mid at minute 10, 20, 30, 40
      if (m % 10 === 0) for (const x of near) { const q = quotes[x.ticker]; if (q && q.ya > q.yb) {
        const sigma = MODEL === "v2" ? v.sigmaV2 : v.sigma, left = (closeS - t) / 60;
        obs.push({ model: clamp(normalCdf(Math.log(v.price / x.strike) / Math.max(sigma * Math.sqrt(left), 2e-4)), 0.01, 0.99), market: (q.yb + q.ya) / 2, y: x.result === "yes" ? 1 : 0 });
      } }
      const { best } = decide(v, (closeS - t) / 60, near, quotes, MODEL);
      if (best) {
        const res = near.find((x) => x.ticker === best.ticker).result;
        const won = res === best.direction ? 1 : 0;
        traded = { event: e.event_ticker, minute: m, ...best, won, pnl: RULES.contracts * (won - best.ask - fee(best.ask)), btc: v.price, sigma: v.sigma };
      }
    }
    if (traded) trades.push(traded); else skips[outcomeWhy] = (skips[outcomeWhy] || 0) + 1;
    if ((trades.length + Object.values(skips).reduce((a, b) => a + b, 0)) % 50 === 0) console.error(`${trades.length} trades / ${events.indexOf(e) + 1} hours`);
  }
  return { events: events.length, trades, obs, skips, from: new Date(Math.min(...closes)).toISOString(), to: new Date(Math.max(...closes)).toISOString() };
}

async function run15m() {
  const events = await settledEvents("KXBTC15M", HOURS);
  const closes = events.map((e) => Date.parse(e.markets?.[0]?.close_time)).filter(Number.isFinite);
  await loadBtc(Math.min(...closes) / 1e3 - 900 - 330 * 60, Math.max(...closes) / 1e3);
  const trades = [], obs = [], skips = {};
  for (const e of events) {
    const mk = (e.markets || []).find((m) => ["yes", "no"].includes(m.result) && Number(m.floor_strike) > 0);
    if (!mk) { skips.noMarket = (skips.noMarket || 0) + 1; continue; }
    const closeS = Date.parse(mk.close_time) / 1e3, openS = closeS - 900;
    const cs = await candles([mk.ticker], "KXBTC15M", openS, closeS);
    let traded = null;
    for (let m = 1; m <= 13 && !traded; m += 1) { // every minute from 1 to 13 (2 minutes before close)
      const t = openS + m * 60 + 5, v = view(t); if (!v) continue;
      if (RULES.maxVolRatio > 0 && v.volRatio > RULES.maxVolRatio) continue;
      const q = quoteAt(cs[mk.ticker], t); if (!q) continue;
      const left = (closeS - 30 - t) / 60; // settles on the average of the final 60 s
      const strikes = [{ ticker: mk.ticker, strike: Number(mk.floor_strike) }];
      if (m % 3 === 0 && q.ya > q.yb) obs.push({ model: clamp(normalCdf(Math.log(v.price / strikes[0].strike) / Math.max((MODEL === "v2" ? v.sigmaV2 : v.sigma) * Math.sqrt(left), 2e-4)), 0.01, 0.99), market: (q.yb + q.ya) / 2, y: mk.result === "yes" ? 1 : 0 });
      const { best } = decide(v, left, strikes, { [mk.ticker]: q }, MODEL);
      if (best) { const won = mk.result === best.direction ? 1 : 0; traded = { event: e.event_ticker, minute: m, ...best, won, pnl: RULES.contracts * (won - best.ask - fee(best.ask)) }; }
    }
    if (traded) trades.push(traded); else skips.noTrade = (skips.noTrade || 0) + 1;
  }
  return { events: events.length, trades, obs, skips, from: new Date(Math.min(...closes)).toISOString(), to: new Date(Math.max(...closes)).toISOString() };
}

function summary(r) {
  const t = r.trades, n = t.length, won = t.filter((x) => x.won).length, pnl = t.reduce((a, b) => a + b.pnl, 0);
  const staked = t.reduce((a, b) => a + RULES.contracts * (b.ask + fee(b.ask)), 0);
  const mean = n ? pnl / n : 0, se = n > 1 ? Math.sqrt(t.reduce((a, b) => a + (b.pnl - mean) ** 2, 0) / (n - 1) / n) : null;
  let run = 0, peak = 0, dd = 0; for (const x of t.slice().reverse()) { run += x.pnl; peak = Math.max(peak, run); dd = Math.max(dd, peak - run); }
  const bucket = (f) => { const g = {}; for (const x of t) (g[f(x)] ||= []).push(x);
    return Object.fromEntries(Object.entries(g).sort().map(([k, v]) => [k, { trades: v.length, winRate: +(v.filter((x) => x.won).length / v.length).toFixed(3),
      avgP: +(v.reduce((a, b) => a + b.p, 0) / v.length).toFixed(3), avgAsk: +(v.reduce((a, b) => a + b.ask, 0) / v.length).toFixed(3), pnl: +v.reduce((a, b) => a + b.pnl, 0).toFixed(2) }])); };
  const brier = (k) => +(r.obs.reduce((a, o) => a + (o[k] - o.y) ** 2, 0) / r.obs.length).toFixed(4);
  return { mode: MODE, model: MODEL, rules: RULES, period: `${r.from} .. ${r.to}`, hoursOrEvents: r.events, trades: n, won, winRate: n ? +(won / n).toFixed(3) : null,
    avgModelP: n ? +(t.reduce((a, b) => a + b.p, 0) / n).toFixed(3) : null, avgAsk: n ? +(t.reduce((a, b) => a + b.ask, 0) / n).toFixed(3) : null,
    pnl: +pnl.toFixed(2), staked: +staked.toFixed(2), roi: staked ? +(pnl / staked).toFixed(4) : null, pnlPerTrade: +mean.toFixed(3), se: se && +se.toFixed(3), maxDrawdown: +dd.toFixed(2),
    byEdge: bucket((x) => (x.edge < 0.04 ? "a 2-4c" : x.edge < 0.06 ? "b 4-6c" : "c 6c+")), byPrice: bucket((x) => (x.ask < 0.5 ? "a <50c" : x.ask < 0.6 ? "b 50-60c" : "c 60-70c")),
    byDirection: bucket((x) => x.direction), byMinute: bucket((x) => (x.minute < 20 ? "a 10-19" : x.minute < 30 ? "b 20-29" : x.minute < 40 ? "c 30-39" : "d 40-49")),
    modelVsMarket: { samples: r.obs.length, modelBrier: brier("model"), marketBrier: brier("market") }, skipped: r.skips };
}

const result = MODE === "15m" ? await run15m() : await runHourly();
const s = summary(result);
if (args.out) writeFileSync(args.out, JSON.stringify({ ...s, tradesList: result.trades }, null, 1));
console.log(JSON.stringify(s, null, 1));
