// In-play (live match) trading with a score model.
//
// Fair value during a game comes from the live score and clock on Kalshi's own live feed, anchored to the pregame
// line (sportsbook consensus at the last pregame scan, or Kalshi's own pregame price when no odds were fetched):
//   NFL / NBA : final margin ~ Normal(lead + mu*t, sigma^2*t), t = share of the game left, mu from the pregame line
//               (Stern's random-walk model).
//   NHL       : goals left ~ Poisson for each team, team strengths fitted to the pregame line, ties go to OT/shootout.
//   Cricket   : Kalshi's cricket feed carries a live win probability from its data provider; that is used as is.
// A trade needs the model and the price to disagree by a lot (default 6c after fees), the same disagreement one minute
// earlier with the same score (so a score the feed has not caught up with is not mistaken for an edge), a steady
// market, a tight spread, and enough game left. Every live minute is recorded so the lab can measure the model
// against the market once games settle, and tune the model's one free parameter per sport.
// Real-money in-play trades stay off until the lab shows the model beat the market's own price.
import { eventMilestone, milestoneLive, seriesFees } from "./kalshi.js";
import { eventPositions } from "./execute.js";
import { cricketCompetition, isCricket } from "./cricket.js";
import { estimatedStart, labelMatchesTeam, marketLabel } from "./match.js";
import { clamp, clean, feePerContract, iso } from "./util.js";

const num = (v) => (v === undefined || v === null || v === "" ? NaN : Number(v));

export const SPORT_MODELS = {
  football_game: { kind: "margin", sigma: 13.5, periods: 4, periodSecs: 900 },
  basketball_game: { kind: "margin", sigma: 12, periods: 4, periodSecs: 720 },
  hockey_match: { kind: "goals", goals: 6.1, periods: 3, periodSecs: 1200 },
  cricket_match: { kind: "provider" }
};
export const SCALES = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4];

// ---------- maths ----------
export function normCdf(x) {
  // Abramowitz-Stegun 7.1.26, |error| < 1.5e-7
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
export function normInv(p) {
  p = clamp(p, 1e-6, 1 - 1e-6);
  let lo = -8, hi = 8;
  for (let i = 0; i < 60; i += 1) { const mid = (lo + hi) / 2; if (normCdf(mid) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
function poisson(lambda, kMax) {
  const out = [Math.exp(-lambda)];
  for (let k = 1; k <= kMax; k += 1) out.push(out[k - 1] * lambda / k);
  return out;
}

// Win chance of a team leading by `lead` with share `tau` of the game left, whose pregame win chance was pPre:
// P(lead + mu*tau + sigma*sqrt(tau)*Z > 0) with mu = sigma*Phi^-1(pPre).
export function marginModel(lead, pPre, tau, sigma) {
  if (tau <= 1e-4) return lead > 0 ? 1 : lead < 0 ? 0 : 0.5 + (pPre - 0.5) * 0.5;
  return normCdf(lead / (sigma * Math.sqrt(tau)) + normInv(pPre) * Math.sqrt(tau));
}

// Goals model. lamFor / lamAgainst = goals per full game; tau = share left; pOt = chance of winning OT/shootout.
export function goalsModel(lead, lamFor, lamAgainst, tau, pOt) {
  const kMax = 15, a = poisson(lamFor * tau, kMax), b = poisson(lamAgainst * tau, kMax);
  let win = 0, tie = 0;
  for (let x = 0; x <= kMax; x += 1) for (let y = 0; y <= kMax; y += 1) {
    const d = lead + x - y, p = a[x] * b[y];
    if (d > 0) win += p; else if (d === 0) tie += p;
  }
  return win + tie * pOt;
}
const otChance = (share) => 0.5 + (share - 0.5) * 0.6; // OT/shootout is closer to a coin flip than regulation
// The share of the goals a team is expected to score so that its pregame win chance comes out at pPre.
export function goalShare(pPre, goals) {
  let lo = 0.15, hi = 0.85;
  for (let i = 0; i < 40; i += 1) {
    const s = (lo + hi) / 2;
    if (goalsModel(0, goals * s, goals * (1 - s), 1, otChance(s)) < pPre) lo = s; else hi = s;
  }
  return (lo + hi) / 2;
}

// ---------- reading Kalshi's live feed ----------
export function parseClock(text) {
  const m = /^(\d{1,2}):(\d{2})(?:\.\d+)?$/.exec(String(text ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}
const FINAL = new Set(["closed", "final", "complete", "completed", "ended", "finished", "settled"]);
const PRE = new Set(["scheduled", "not_started", "pre", "created", "upcoming"]);
const STOPPED = new Set(["postponed", "cancelled", "canceled", "suspended", "delayed", "abandoned", "interrupted", "rain_delay"]);

// -> { phase: pre|live|final|stopped, home, away, period, secsLeft, total, tau, ot, quality: null | reason, updatedAt, provider }
export function gameState(type, d, now = Date.now()) {
  if (!d) return null;
  const spec = SPORT_MODELS[type];
  const status = String(d.status || "").toLowerCase(), widget = String(d.widget_status || "").toLowerCase();
  const out = { type, status, home: num(d.home_points ?? d.home_total_runs), away: num(d.away_points ?? d.away_total_runs), quality: null };
  if (FINAL.has(status) || widget === "finished" || (d.winner && d.winner !== "")) out.phase = "final";
  else if (STOPPED.has(status)) out.phase = "stopped";
  else if (PRE.has(status)) out.phase = "pre";
  else out.phase = "live";
  if (!spec) { out.quality = "unknown sport"; return out; }
  const updated = num(d.last_updated_ts);
  if (Number.isFinite(updated)) {
    out.updatedAt = updated * 1e3;
    if (out.phase === "live" && now - out.updatedAt > 20 * 6e4) out.quality = "feed stale";
  }
  if (d.is_under_review || d.pending_try || d.result_pending) out.quality = "score may change (review / try / result pending)";
  if (d.live_data_delayed) out.quality = "feed delayed";
  if (spec.kind === "provider") {
    out.provider = { home: num(d.home_win_probability), away: num(d.away_win_probability), status: String(d.odds_status || "").toUpperCase() };
    out.homeName = d.cricket_result?.scoreboard?.home || null;
    out.awayName = d.cricket_result?.scoreboard?.away || null;
    out.period = d.current_inning ?? null;
    return out;
  }
  const period = num(type === "football_game" ? d.quarter : d.period);
  const clock = parseClock(type === "football_game" ? d.clock : d.period_remaining_time);
  out.period = Number.isFinite(period) ? period : null;
  out.clock = type === "football_game" ? d.clock : d.period_remaining_time;
  out.total = spec.periods * spec.periodSecs;
  if (!(period >= 1) || !Number.isFinite(clock)) { if (out.phase === "live") out.quality ||= "no clock"; return out; }
  out.ot = period > spec.periods;
  out.secsLeft = out.ot ? 0 : (spec.periods - period) * spec.periodSecs + Math.min(clock, spec.periodSecs);
  out.tau = out.secsLeft / out.total;
  if (!Number.isFinite(out.home) || !Number.isFinite(out.away)) out.quality ||= "no score";
  return out;
}

// Kalshi game tickers list the away team first: KXNFLGAME-26DEC06HOUPIT = Houston at Pittsburgh,
// markets ...-HOU and ...-PIT (a third market, e.g. -TIE, is the draw). -> { home, away, others } codes, or null.
export function eventSides(eventTicker, codes) {
  const suffix = String(eventTicker).split("-").slice(1).join("-").replace(/^\d{2}[A-Z]{3}\d{2}(\d{4})?/, "");
  for (const away of codes) for (const home of codes) {
    if (away !== home && away + home === suffix) return { home, away, others: codes.filter((c) => c !== home && c !== away) };
  }
  return null;
}
export const marketCode = (eventTicker, ticker) => String(ticker).slice(String(eventTicker).length + 1);

// The model's win chance for every market of the game: { code: p }, or null when it cannot price the game.
// prior = pregame win chance of the home team (margin/goals sports). scale = the lab's tuning (1 = textbook).
export function modelProbs(state, sides, prior, scale = 1) {
  if (!state || !sides) return null;
  const spec = SPORT_MODELS[state.type];
  if (!spec) return null;
  if (spec.kind === "provider") {
    const { home, away, status } = state.provider || {};
    if (!(home > 0 && home < 1 && away > 0 && away < 1) || ["PAUSED", "SUSPENDED", "CLOSED"].includes(status)) return null;
    // a game with a draw market (Tests): the feed must leave room for the draw. When its two win chances add up to
    // ~100% it is ignoring the draw, and "no draw" would look certain (it once did, at 30c on Kalshi): don't price it.
    if (sides.others.length === 1 && home + away > 0.97) return null;
    if (sides.others.length === 1) {
      const draw = Math.max(0, 1 - home - away), sum = home + away + draw;
      return { [sides.home]: home / sum, [sides.away]: away / sum, [sides.others[0]]: draw / sum };
    }
    if (sides.others.length || home + away < 0.9 || home + away > 1.1) return null;
    return { [sides.home]: home / (home + away), [sides.away]: away / (home + away) };
  }
  if (!(prior > 0 && prior < 1) || !Number.isFinite(state.tau) || state.ot || sides.others.length) return null;
  const lead = state.home - state.away;
  let pHome;
  if (spec.kind === "margin") pHome = marginModel(lead, prior, state.tau, spec.sigma * scale);
  else {
    const goals = spec.goals * scale, s = goalShare(prior, goals);
    pHome = goalsModel(lead, goals * s, goals * (1 - s), state.tau, otChance(s));
  }
  pHome = clamp(pHome, 0.001, 0.999);
  return { [sides.home]: pHome, [sides.away]: 1 - pHome };
}

// The same model for one side, from what an observation row stores (used by the lab to re-score other scales).
export function modelForObs(type, lead, prior, tau, scale) {
  const spec = SPORT_MODELS[type];
  if (!spec || spec.kind === "provider") return NaN;
  if (spec.kind === "margin") return clamp(marginModel(lead, prior, tau, spec.sigma * scale), 0.001, 0.999);
  const goals = spec.goals * scale, s = goalShare(prior, goals);
  return clamp(goalsModel(lead, goals * s, goals * (1 - s), tau, otChance(s)), 0.001, 0.999);
}

// ---------- storage ----------
export async function ensureInplaySchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_pregame (event_ticker TEXT PRIMARY KEY, start_time TEXT, names TEXT,
    odds TEXT, odds_at INTEGER, kalshi TEXT, kalshi_at INTEGER)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_inplay_obs (event_ticker TEXT NOT NULL, ts TEXT NOT NULL, code TEXT NOT NULL,
    type TEXT, model_p REAL, mid REAL, yes_bid REAL, yes_ask REAL, lead REAL, tau REAL, prior REAL, result REAL,
    PRIMARY KEY (event_ticker, ts, code))`).run();
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_inplay_obs_open ON sports_inplay_obs(result, event_ticker)`).run();
}

// Pregame line for a game, by Kalshi market code. source "odds" (sportsbook consensus) or "kalshi" (Kalshi mid prices).
export async function recordPregame(env, eventTicker, { start, names, odds, kalshi }, now = Date.now()) {
  await env.DB.prepare(`INSERT INTO sports_pregame (event_ticker,start_time,names,odds,odds_at,kalshi,kalshi_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(event_ticker) DO UPDATE SET start_time=COALESCE(excluded.start_time,start_time), names=COALESCE(excluded.names,names),
      odds=COALESCE(excluded.odds,odds), odds_at=COALESCE(excluded.odds_at,odds_at), kalshi=COALESCE(excluded.kalshi,kalshi), kalshi_at=COALESCE(excluded.kalshi_at,kalshi_at)`)
    .bind(eventTicker, start || null, names ? JSON.stringify(names) : null, odds ? JSON.stringify(odds) : null, odds ? now : null,
      kalshi ? JSON.stringify(kalshi) : null, kalshi ? now : null).run();
}
export async function loadPregame(env, eventTicker) {
  const row = await env.DB.prepare(`SELECT * FROM sports_pregame WHERE event_ticker=?`).bind(eventTicker).first().catch(() => null);
  if (!row) return null;
  const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return { start: row.start_time, names: parse(row.names), odds: parse(row.odds), oddsAt: Number(row.odds_at) || 0, kalshi: parse(row.kalshi), kalshiAt: Number(row.kalshi_at) || 0 };
}
// The pregame line the model is anchored to: sportsbooks if they were read in the 4 hours before the start, else
// Kalshi's own price in the 3 hours before. -> { p (home), source } or null
export function pregamePrior(pre, homeCode, startMs) {
  if (!pre || !homeCode) return null;
  const ok = (at, hours) => at > 0 && at >= startMs - hours * 36e5 && at <= startMs + 10 * 6e4;
  if (pre.odds && Number.isFinite(pre.odds[homeCode]) && ok(pre.oddsAt, 4)) return { p: pre.odds[homeCode], source: "sportsbooks" };
  if (pre.kalshi && Number.isFinite(pre.kalshi[homeCode]) && ok(pre.kalshiAt, 3)) return { p: pre.kalshi[homeCode], source: "kalshi" };
  return null;
}

const mid = (m) => {
  const b = num(m.yes_bid_dollars), a = num(m.yes_ask_dollars);
  return b > 0 && a > 0 && a < 1 ? (a + b) / 2 : NaN;
};
// Kalshi mid prices, normalised to add up to 1: the market's own pregame line.
export function kalshiLine(markets, eventTicker) {
  const out = {};
  let sum = 0;
  for (const m of markets) { const v = mid(m); if (!(v > 0)) return null; out[marketCode(eventTicker, m.ticker)] = v; sum += v; }
  if (!(sum > 0.8 && sum < 1.2)) return null;
  for (const k of Object.keys(out)) out[k] /= sum;
  return out;
}

// ---------- the scan ----------
export function emptyInplayRejections() {
  return { notLive: 0, badFeed: 0, noPrior: 0, noModel: 0, overtime: 0, lateGame: 0, wideSpread: 0, overPriceCap: 0, lowProbability: 0,
    lowEdge: 0, tooBig: 0, unconfirmed: 0, marketMoving: 0, eventMaxTrades: 0, eventCooldown: 0, eventLossCap: 0, conflictsWithPosition: 0,
    notProvenForLive: 0, inplayMaxTrades: 0, priceMovedAgainst: 0, smallCricket: 0, cricketOff: 0 };
}

// listings: [{ sport, markets }] (from scan). lab: loadState("inplay_lab").
// metaCache(key, maxAgeMs, loader) caches milestones and series fees. -> { signals, rejected, games }
export async function inplayScan(env, config, listings, lab, metaCache, now = Date.now()) {
  await ensureInplaySchema(env);
  const rejected = emptyInplayRejections();
  const signals = [], games = [];
  const ts = iso(Math.floor(now / 6e4) * 6e4), prevTs = iso(Math.floor(now / 6e4) * 6e4 - 6e4);
  // gather the games: live now (started up to 6h ago) first, then those starting in the next 2 hours (pregame line only)
  const live = [], soon = [];
  for (const { sport, markets } of listings) {
    const byEvent = new Map();
    for (const m of markets || []) if (["active", "open"].includes(m.status)) (byEvent.get(m.event_ticker) || byEvent.set(m.event_ticker, []).get(m.event_ticker)).push(m);
    for (const [event, ms] of byEvent) {
      const start = estimatedStart(event, ms[0]);
      if (!(start > 0)) continue;
      if (start <= now + 15 * 6e4 && now - start < 6 * 36e5) live.push({ sport, event, markets: ms, start });
      else if (start > now && start - now <= 2 * 36e5) soon.push({ sport, event, markets: ms, start });
    }
  }
  // Kalshi's pregame price for games about to start (free: the listing already has it), refreshed every 5 minutes
  for (const g of soon) {
    const pre = await loadPregame(env, g.event);
    if (pre?.kalshiAt && now - pre.kalshiAt < 5 * 6e4) continue;
    const line = kalshiLine(g.markets, g.event);
    if (line) await recordPregame(env, g.event, { start: new Date(g.start).toISOString(), kalshi: line }, now);
  }
  live.sort((a, b) => a.start - b.start);
  const existingByEvent = await eventPositions(env, config.paper, live.filter((g) => !isCricket(g.sport) || (config.inplayCricketEnabled && cricketCompetition(g.sport.series, g.markets.map(marketLabel)).ok))
    .slice(0, config.inplayMaxGames).map((g) => g.event));
  let calls = 0;
  for (const g of live) {
    if (isCricket(g.sport) && !config.inplayCricketEnabled) { rejected.cricketOff += 1; continue; } // in-play cricket off (no edge in paper)
    if (isCricket(g.sport) && !cricketCompetition(g.sport.series, g.markets.map(marketLabel)).ok) { rejected.smallCricket += 1; continue; }
    if (calls >= config.inplayMaxGames) break;
    const codes = g.markets.map((m) => marketCode(g.event, m.ticker));
    const sides = eventSides(g.event, codes);
    const view = { event: g.event, sport: g.sport.label, title: g.markets.map(marketLabel).sort((a, b) => /draw|tie/i.test(a) - /draw|tie/i.test(b)).join(" vs ") };
    let ms = null, d = null;
    try {
      ms = await metaCache(`ms:${g.event}`, 6 * 36e5, () => eventMilestone(g.event));
      if (!ms || !SPORT_MODELS[ms.type]) continue;
      calls += 1;
      d = await milestoneLive(ms.type, ms.id);
    } catch (error) {
      games.push({ ...view, error: clean(error.message) });
      continue;
    }
    const state = gameState(ms.type, d, now);
    if (!state || state.phase !== "live") {
      if (state?.phase === "pre" && now < g.start + 10 * 6e4) { // still pregame on Kalshi's feed (late start): keep the line fresh
        const line = kalshiLine(g.markets, g.event);
        if (line) await recordPregame(env, g.event, { start: new Date(g.start).toISOString(), kalshi: line }, now);
      }
      rejected.notLive += 1;
      continue;
    }
    Object.assign(view, { status: state.status, period: state.period, clock: state.clock ?? null, home: state.home, away: state.away, homeCode: sides?.home, awayCode: sides?.away });
    if (!sides) { games.push({ ...view, skip: "cannot tell home from away" }); rejected.noModel += 1; continue; }
    if (state.quality) { games.push({ ...view, skip: state.quality }); rejected.badFeed += 1; continue; }
    const spec = SPORT_MODELS[ms.type];
    // cricket: make sure the feed's home team is the market we think it is
    if (spec.kind === "provider" && state.homeName) {
      const homeMarket = g.markets.find((m) => marketCode(g.event, m.ticker) === sides.home);
      if (homeMarket && !labelMatchesTeam(marketLabel(homeMarket), state.homeName) && !labelMatchesTeam(state.homeName, marketLabel(homeMarket))) {
        games.push({ ...view, skip: `feed home ${state.homeName} != ${marketLabel(homeMarket)}` }); rejected.noModel += 1; continue;
      }
    }
    let prior = null;
    if (spec.kind !== "provider") {
      const pre = await loadPregame(env, g.event);
      prior = pregamePrior(pre, sides.home, g.start);
      if (!prior) { games.push({ ...view, skip: "no pregame line recorded" }); rejected.noPrior += 1; continue; }
    }
    if (state.ot) { games.push({ ...view, skip: "overtime" }); rejected.overtime += 1; continue; }
    const scale = lab?.types?.[ms.type]?.scale || 1;
    const probs = modelProbs(state, sides, prior?.p, scale);
    if (!probs) { games.push({ ...view, skip: "model cannot price this state" }); rejected.noModel += 1; continue; }
    view.model = Object.fromEntries(Object.entries(probs).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
    view.prior = prior ? { p: Math.round(prior.p * 1000) / 1000, source: prior.source } : { source: "provider" };
    view.secsLeft = state.secsLeft ?? null;
    view.market = Object.fromEntries(g.markets.map((m) => [marketCode(g.event, m.ticker), Number.isFinite(mid(m)) ? Math.round(mid(m) * 1000) / 1000 : null]));
    // record this minute for every market (the lab scores model vs market once the game settles)
    const prev = await env.DB.prepare(`SELECT code, model_p, mid, lead FROM sports_inplay_obs WHERE event_ticker=? AND ts=?`).bind(g.event, prevTs).all()
      .then((r) => Object.fromEntries((r.results || []).map((x) => [x.code, x])), () => ({}));
    for (const m of g.markets) {
      const code = marketCode(g.event, m.ticker);
      const lead = code === sides.home ? state.home - state.away : code === sides.away ? state.away - state.home : null;
      const homePrior = prior?.p;
      const sidePrior = homePrior === undefined ? null : code === sides.home ? homePrior : code === sides.away ? 1 - homePrior : null;
      await env.DB.prepare(`INSERT OR IGNORE INTO sports_inplay_obs (event_ticker,ts,code,type,model_p,mid,yes_bid,yes_ask,lead,tau,prior) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(g.event, ts, code, ms.type, probs[code] ?? null, Number.isFinite(mid(m)) ? mid(m) : null, num(m.yes_bid_dollars) || null, num(m.yes_ask_dollars) || null,
          lead, Number.isFinite(state.tau) ? state.tau : null, sidePrior).run();
    }
    games.push(view);
    // ---- entry rules ----
    if (Number.isFinite(state.secsLeft) && state.secsLeft < config.inplayMinSecondsLeft) { rejected.lateGame += 1; continue; }
    const existing = existingByEvent[g.event];
    if (existing) {
      if (existing.positions >= config.maxTradesPerEvent) { rejected.eventMaxTrades += 1; continue; }
      if (existing.lastAt && now - existing.lastAt < config.eventCooldownSeconds * 1e3) { rejected.eventCooldown += 1; continue; }
    }
    if (existing && existing.inplay >= config.inplayMaxTradesPerEvent) { rejected.inplayMaxTrades += 1; continue; }
    if (!config.paper && !lab?.types?.[ms.type]?.beatsMarket) { rejected.notProvenForLive += 1; continue; }
    const minEdge = spec.kind === "provider" ? config.inplayCricketMinEdge : config.inplayMinEdge;
    let feeRate = config.feeRate;
    try {
      const fees = await metaCache(`fees:${g.sport.series}`, 6 * 36e5, () => seriesFees(g.sport.series));
      if (!["quadratic", "quadratic_with_maker_fees"].includes(fees.feeType)) { rejected.noModel += 1; continue; }
      feeRate = config.feeRate * fees.multiplier;
    } catch { continue; }
    const room = config.maxLossPerEventDollars - (existing?.exposure || 0);
    let best = null;
    // NBA / NFL: the model was overconfident in paper trading, so it is pulled toward the market's own price
    const w = spec.kind === "margin" ? config.inplayMarginModelWeight : 1;
    const blend = (model, market) => (w === 1 || !(market > 0 && market < 1) ? model : w * model + (1 - w) * market);
    const maxPriceCents = spec.kind === "margin" ? Math.min(config.inplayMaxPriceCents, config.inplayMarginMaxPriceCents) : config.inplayMaxPriceCents;
    for (const m of g.markets) {
      const code = marketCode(g.event, m.ticker), q = blend(probs[code], mid(m));
      if (!Number.isFinite(q)) continue;
      const yb = num(m.yes_bid_dollars), ya = num(m.yes_ask_dollars), nb = num(m.no_bid_dollars), na = num(m.no_ask_dollars);
      if (!(ya > 0 && yb > 0) || ya - yb > config.inplayMaxSpreadCents / 100 + 1e-9) { rejected.wideSpread += 1; continue; }
      const p0 = prev[code];
      for (const direction of ["yes", "no"]) {
        const p = direction === "yes" ? q : 1 - q;
        const ask = direction === "yes" ? ya : na > 0 ? na : 1 - yb;
        if (p < config.inplayMinProbability) { rejected.lowProbability += 1; continue; }
        if (!(ask >= config.inplayMinPriceCents / 100 - 1e-9 && ask <= maxPriceCents / 100 + 1e-9)) { rejected.overPriceCap += 1; continue; }
        const gap = p - ask, edge = gap - feePerContract(ask, 100, feeRate);
        if (edge < minEdge) { rejected.lowEdge += 1; continue; }
        if (gap > config.inplayMaxDisagreement + 1e-9) { rejected.tooBig += 1; continue; }
        // confirmation: the same score a minute ago, the model already disagreeing the same way, and a market that is not mid-swing
        // cricket: runs change almost every ball, so "same score" would block every trade; the feed's own
        // probability already moves with the score, and the previous-minute gap + market-steadiness checks still apply
        const lead = spec.kind === "provider" ? null
          : code === sides.home ? state.home - state.away : code === sides.away ? state.away - state.home : null;
        if (!p0 || !(p0.mid > 0) || !Number.isFinite(p0.model_p) || (lead !== null && p0.lead !== lead)) { rejected.unconfirmed += 1; continue; }
        const prevModel = blend(p0.model_p, p0.mid); // the same blend a minute earlier
        const prevGap = direction === "yes" ? prevModel - p0.mid : p0.mid - prevModel;
        if (prevGap < minEdge / 2) { rejected.unconfirmed += 1; continue; }
        if (Math.abs(mid(m) - p0.mid) > config.inplayMaxMoveCents / 100 + 1e-9) { rejected.marketMoving += 1; continue; }
        const backs = direction === "yes" ? code : codes.filter((c) => c !== code).sort().join("|");
        if (existing?.backs?.length && existing.backs.some((b) => b !== backs)) { rejected.conflictsWithPosition += 1; continue; }
        if (room < ask + feePerContract(ask, 1, feeRate)) { rejected.eventLossCap += 1; continue; }
        // an add-on is allowed only if the market has moved our way since the first live bet (our side's price is
        // not lower): buying more as the price falls is doubling down on the model being wrong
        if (existing?.firstInplayPrice > 0 && ask < existing.firstInplayPrice - 1e-9) { rejected.priceMovedAgainst += 1; continue; }
        if (!best || edge > best.edge) {
          best = {
            min_edge: minEdge,
            max_price_cents: maxPriceCents,
            model_raw: Math.round((direction === "yes" ? probs[code] : 1 - probs[code]) * 1e4) / 1e4,
            fee_rate: feeRate,
            capture_id: `SPORTS:${g.event}:${(existing?.attempts || 0) + 1}`,
            backs, lane_id: m.ticker.split("-")[0], event_ticker: g.event, odds_game_id: null,
            backs_home: backs === sides.home ? 1 : backs === sides.away ? 0 : null,
            ticker: m.ticker, direction, team: marketLabel(m), probability: p, edge, ask,
            askSize: direction === "yes" ? num(m.yes_ask_size_fp) : NaN, bid: direction === "yes" ? yb : nb,
            start_time: new Date(g.start).toISOString(), game: view.title, books: null,
            sport_key: g.sport.oddsKey, milestone_id: ms.id, milestone_type: ms.type, entry_mode: "inplay",
            state: `${state.home}-${state.away} ${state.period ?? ""} ${state.clock ?? ""}`.trim(), prior: view.prior
          };
        }
      }
    }
    if (best) signals.push(best);
  }
  signals.sort((a, b) => b.edge - a.edge);
  return { signals, rejected, games, liveGames: live.length, feedCalls: calls };
}

// ---------- the lab: is the model better than the market, and which scale fits best ----------
const brier = (p, y) => (p - y) ** 2;
const logLoss = (p, y) => -(y * Math.log(clamp(p, 1e-4, 1 - 1e-4)) + (1 - y) * Math.log(clamp(1 - p, 1e-4, 1 - 1e-4)));

export async function runInplayLab(env, config, publicMarket, now = Date.now(), limit = 8) {
  await ensureInplaySchema(env);
  // 1. results for finished games (one market lookup per market, a few games per run)
  const { results: open = [] } = await env.DB.prepare(`SELECT event_ticker, code, MAX(ts) AS last FROM sports_inplay_obs WHERE result IS NULL
    GROUP BY event_ticker, code HAVING MAX(ts) < ? ORDER BY last ASC LIMIT ?`).bind(iso(now - 2 * 36e5), limit * 3).all();
  for (const r of open) {
    try {
      const market = await publicMarket(`${r.event_ticker}-${r.code}`);
      const res = String(market?.result || "").toLowerCase();
      let y = res === "yes" ? 1 : res === "no" ? 0 : NaN;
      const sv = num(market?.settlement_value_dollars);
      if (!Number.isFinite(y) && ["finalized", "settled", "determined"].includes(String(market?.status)) && Number.isFinite(sv)) y = sv;
      if (!Number.isFinite(y)) {
        if (Date.parse(r.last) < now - 4 * 864e5) y = -1; // never settled (void): drop from scoring
        else continue;
      }
      await env.DB.prepare(`UPDATE sports_inplay_obs SET result=? WHERE event_ticker=? AND code=?`).bind(y, r.event_ticker, r.code).run();
    } catch {}
  }
  // 2. score every sport type
  const { results: rows = [] } = await env.DB.prepare(`SELECT event_ticker,ts,type,model_p,mid,lead,tau,prior,result FROM sports_inplay_obs
    WHERE result IS NOT NULL AND result >= 0 AND model_p IS NOT NULL AND mid IS NOT NULL`).all();
  const types = {};
  for (const type of Object.keys(SPORT_MODELS)) {
    const obs = rows.filter((r) => r.type === type);
    const gamesN = new Set(obs.map((r) => r.event_ticker)).size;
    const t = { obs: obs.length, games: gamesN, scale: 1, modelBrier: null, marketBrier: null, beatsMarket: false };
    if (obs.length) {
      // recency: each minute's weight halves every inplayLabHalfLifeDays, so the fit follows recent games
      const halfMs = config.inplayLabHalfLifeDays * 864e5;
      const wt = (r) => { const age = now - Date.parse(r.ts); return Number.isFinite(age) ? Math.pow(0.5, Math.max(age, 0) / halfMs) : 1; };
      for (const r of obs) r.w = wt(r);
      const W = obs.reduce((a, r) => a + r.w, 0) || 1;
      let scale = 1;
      if (SPORT_MODELS[type].kind !== "provider" && gamesN >= config.inplayLabMinGames && obs.length >= config.inplayLabMinObs) {
        let bestLoss = Infinity;
        for (const s of SCALES) {
          let loss = 0, n = 0;
          for (const r of obs) {
            if (r.lead === null || r.tau === null || r.prior === null) continue;
            loss += r.w * logLoss(modelForObs(type, Number(r.lead), Number(r.prior), Number(r.tau), s), Number(r.result)); n += r.w;
          }
          if (n && loss / n < bestLoss) { bestLoss = loss / n; scale = s; }
        }
      }
      const modelP = (r) => (scale === 1 || r.lead === null || r.tau === null || r.prior === null ? Number(r.model_p)
        : modelForObs(type, Number(r.lead), Number(r.prior), Number(r.tau), scale));
      t.scale = scale;
      t.modelBrier = Math.round(obs.reduce((a, r) => a + r.w * brier(modelP(r), Number(r.result)), 0) / W * 1e4) / 1e4;
      t.marketBrier = Math.round(obs.reduce((a, r) => a + r.w * brier(Number(r.mid), Number(r.result)), 0) / W * 1e4) / 1e4;
      t.weighted = { halfLifeDays: config.inplayLabHalfLifeDays, effectiveObs: Math.round(W) };
      // proven only with enough games, and a model that scores better than Kalshi's own price on the same minutes
      t.beatsMarket = gamesN >= config.inplayLabMinGames && obs.length >= config.inplayLabMinObs && t.modelBrier < t.marketBrier;
    }
    types[type] = t;
  }
  const lab = { at: iso(now), types };
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`).run();
  await env.DB.prepare(`INSERT INTO sports_state (key,value,updated_at) VALUES ('inplay_lab',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(JSON.stringify(lab), iso()).run();
  return lab;
}
