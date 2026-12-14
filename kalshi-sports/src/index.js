// Kalshi sports auto-trader (Cloudflare Worker). Same strategy as btc-pulse-live-auto, with sportsbook consensus as fair value.
import { configFromEnv, liveOrdersAllowed } from "./config.js";
import { ORDERS, ensureSchema, loadState, saveState, updateOrder } from "./db.js";
import { eventPositions, executeSignal, processResting } from "./execute.js";
import { bookQuote, eventMilestone, publicMarket, seriesFees, seriesMarkets } from "./kalshi.js";
import { estimatedStart, marketLabel, matchEvents } from "./match.js";
import { consensus, creditBudget, hasDrawMarket, oddsForSport } from "./odds.js";
import { ensureInplaySchema, inplayScan, marketCode, recordPregame, runInplayLab } from "./inplay.js";
import { lossGuard, notify, settleOrders, sizeNextTrade } from "./settle.js";
import { exitLabReport, monitorPositions, runExitLab } from "./exits.js";
import { emptyRejections, eventsInWindow, pickTrades } from "./strategy.js";
import { clean, iso } from "./util.js";
import { dashboardHtml } from "./dashboard.js";
import { liveAccount, liveMarkets } from "./live.js";
import { historyReport } from "./history.js";
import { CLV_STATE_KEY } from "./clv.js";
import { cricketCompetition, isCricket } from "./cricket.js";

const MAX_BOOKS_PER_RUN = 40; // order-book fetches per minute, across sports

// Kalshi metadata that rarely changes (series fees, game milestones), cached in D1 for 6 hours.
async function cached(env, key, maxAgeMs, load) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_meta_cache (key TEXT PRIMARY KEY, value TEXT, fetched_at INTEGER NOT NULL)`).run();
  const row = await env.DB.prepare(`SELECT value, fetched_at FROM sports_meta_cache WHERE key=?`).bind(key).first();
  if (row && Date.now() - Number(row.fetched_at) < maxAgeMs) return JSON.parse(row.value);
  const value = await load();
  await env.DB.prepare(`INSERT INTO sports_meta_cache (key,value,fetched_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, fetched_at=excluded.fetched_at`).bind(key, JSON.stringify(value ?? null), Date.now()).run();
  return value;
}
const SIX_HOURS = 6 * 36e5;

// Kalshi game markets expire ~3h after the start (expected_expiration_time); count games starting inside
// [now + minMinutesToStart - 1h, now + maxHoursToStart + 1h] (1h slack each way, since the 3h is an estimate).
export function gamesNearWindow(markets, config, now = Date.now()) {
  const events = new Set();
  for (const m of markets) {
    const start = estimatedStart(m.event_ticker, m);
    if (!(start > 0)) { events.add(m.event_ticker); continue; } // unknown: assume it may be near
    if (start >= now + (config.minMinutesToStart - 60) * 6e4 && start <= now + (config.maxHoursToStart + 1) * 36e5) events.add(m.event_ticker);
  }
  return events.size;
}

// Scan every configured sport: odds -> Kalshi markets -> match -> order books -> qualifying trades.
export async function scan(env, config, now = Date.now()) {
  const signals = [], sports = [];
  const rejected = emptyRejections();
  let booksLeft = MAX_BOOKS_PER_RUN;
  await ensureInplaySchema(env);
  // Kalshi markets for every sport first (free), then decide which sports may spend Odds API credits this run
  const listings = await Promise.all(config.sports.map((sport) => seriesMarkets(sport.series).then((m) => ({ m }), (e) => ({ e }))));
  const near = listings.map((l) => (l.m ? gamesNearWindow(l.m, config, now) : 0));
  const budget = await creditBudget(env, config, now);
  // sports with games coming up, in SPORTS_MAP order (first = highest priority); the budget decides how many get fresh odds
  const activeKeys = [...new Set(config.sports.filter((s, i) => near[i] > 0).map((s) => s.oddsKey))];
  const fundedKeys = new Set(activeKeys.slice(0, budget.affordableSports(activeKeys.length)));
  const funded = new Set(config.sports.map((s, i) => i).filter((i) => fundedKeys.has(config.sports[i].oddsKey)));
  const refreshSeconds = budget.refreshSeconds(fundedKeys.size);
  for (const [i, sport] of config.sports.entries()) {
    const report = { sport: sport.oddsKey, series: sport.series };
    try {
      // a game near the window in ANY series sharing this odds feed keeps the feed fresh for all of them
      if (!funded.has(i) && fundedKeys.has(sport.oddsKey)) funded.add(i);
      if (listings[i].e) throw listings[i].e;
      const markets = listings[i].m;
      const fees = await cached(env, `fees:${sport.series}`, SIX_HOURS, () => seriesFees(sport.series));
      // Odds API credits are spent only when this sport has a game near its trading window AND the budget allows it
      const nearWindow = near[i];
      const { games, fetchedAt, cached: oddsCached } = await oddsForSport(env, { ...config, oddsRefreshSeconds: refreshSeconds }, sport.oddsKey, now,
        { cacheOnly: !funded.has(i) });
      report.label = sport.label;
      report.budget = nearWindow === 0 ? "no games near" : funded.has(i) ? `fresh odds every ${Math.round(refreshSeconds / 60)} min` : "unfunded: over the credit budget";
      // fees from the series itself (sports: quadratic_with_maker_fees x multiplier); unknown structures are not traded
      if (!["quadratic", "quadratic_with_maker_fees"].includes(fees.feeType)) throw new Error(`UNSUPPORTED_FEE_TYPE:${fees.feeType}`);
      const sportConfig = { ...config, feeRate: config.feeRate * fees.multiplier };
      const { matched: allMatched, unmatched } = matchEvents(markets.filter((m) => ["active", "open"].includes(m.status)), games);
      // cricket: international (full members) and big leagues only
      const matched = isCricket(sport) ? allMatched.filter((e) => cricketCompetition(sport.series, e.markets.map((x) => marketLabel(x.market))).ok) : allMatched;
      const smallCricket = allMatched.length - matched.length;
      rejected.smallCricket = (rejected.smallCricket || 0) + smallCricket;
      // cross-check every in-window match against Kalshi's own start time for that game: a mismatch means a wrong match
      const inWindow = [];
      let startMismatch = 0;
      for (const e of eventsInWindow(matched, config, now)) {
        let ms = null;
        try { ms = await cached(env, `ms:${e.event}`, SIX_HOURS, () => eventMilestone(e.event)); } catch {}
        if (ms?.start && Math.abs(Date.parse(ms.start) - Date.parse(e.game.commence_time)) > config.maxStartMismatchMinutes * 6e4) { startMismatch += 1; continue; }
        inWindow.push({ ...e, milestone: ms });
      }
      // keep the pregame line by Kalshi market code: the in-play model's anchor, and the code -> team name map for exits
      for (const e of inWindow) {
        const c = consensus(e.game, sportConfig, now, { draw: hasDrawMarket(e.markets.map((x) => x.outcomeName)) });
        const names = {}, odds = {};
        for (const { market, outcomeName } of e.markets) {
          const code = marketCode(e.event, market.ticker);
          names[code] = outcomeName;
          if (c && Number.isFinite(c.probs[outcomeName])) odds[code] = c.probs[outcomeName];
        }
        await recordPregame(env, e.event, { start: e.game.commence_time, names, odds: Object.keys(odds).length ? odds : null }, now);
      }
      const milestoneOf = Object.fromEntries(inWindow.map((e) => [e.event, e.milestone]));
      const tickers = inWindow.flatMap((e) => e.markets.map((x) => x.market.ticker)).slice(0, Math.max(0, booksLeft));
      booksLeft -= tickers.length;
      const books = await Promise.all(tickers.map((t) => bookQuote(t).catch(() => null)));
      const quotes = Object.fromEntries(tickers.map((t, i) => [t, books[i]]).filter(([, q]) => q));
      const held = await eventPositions(env, config.paper, inWindow.map((e) => e.event));
      const picked = pickTrades(inWindow, quotes, sportConfig, now, held);
      for (const [k, v] of Object.entries(picked.rejected)) rejected[k] += v;
      signals.push(...picked.signals.map((s) => ({ ...s, sport_key: sport.oddsKey, fee_rate: sportConfig.feeRate,
        milestone_id: milestoneOf[s.event_ticker]?.id || null, milestone_type: milestoneOf[s.event_ticker]?.type || null })));
      Object.assign(report, {
        oddsFetchedAt: fetchedAt, oddsCached, gamesNearWindow: nearWindow, fees, startMismatch, smallCricket, games: games.length, kalshiEvents: matched.length + unmatched.length,
        matched: matched.length, inWindow: inWindow.length, qualified: picked.signals.length,
        unmatched: unmatched.slice(0, 5)
      });
    } catch (error) {
      report.error = clean(error.message);
    }
    sports.push(report);
  }
  signals.sort((a, b) => b.edge - a.edge);
  return { signals, rejected, sports, credits: budget.summary,
    listings: config.sports.map((sport, i) => ({ sport, markets: listings[i].m || [] })) };
}

export async function runAutoTrading(env, now = Date.now()) {
  await ensureSchema(env);
  const config = configFromEnv(env);
  if (!config.enabled) return { status: "DISABLED" };
  if (!config.paper && !liveOrdersAllowed(config)) {
    return { status: "LOCKED", reason: "SPORTS_PAPER_MODE=false needs SPORTS_LIVE_ACK, KALSHI_LIVE_KEY_ID and KALSHI_LIVE_PRIVATE_KEY" };
  }
  const mode = config.paper ? "PAPER" : "LIVE";
  let resting = [];
  if (!config.paper) {
    try { resting = await processResting(env, config); } catch (error) { resting = [{ error: clean(error.message) }]; }
  }
  // exits run every minute, even when new trading is halted
  let exits = [];
  try { exits = await monitorPositions(env, config, now); } catch (error) { exits = [{ error: clean(error.message) }]; }
  for (const x of exits.filter((e) => e.status === "EXITED" || e.status === "PARTIAL_EXIT")) {
    await notify(env, `${mode} ${x.kind === "stop" ? "STOP LOSS" : "TAKE PROFIT"}: sold ${x.sold}`, `${x.game} at ${x.price} (${x.reason})${x.pnl !== undefined ? ` P/L ${x.pnl}` : ""}`);
  }
  const guard = await lossGuard(env, config, now);
  if (guard.halted) {
    const halted = { evaluatedAt: iso(now), mode, result: `HALTED_${guard.halted}`, reason: guard.reason };
    const prev = await loadState(env, "last_evaluation");
    if (prev?.result !== halted.result) await notify(env, `Sports bot HALTED (${mode})`, guard.reason, "urgent");
    await saveState(env, "last_evaluation", halted);
    return { status: "HALTED", ...guard, resting, exits };
  }
  // quarter-Kelly sizing only once closing-line value says we beat the market (summary refreshed every 30 min)
  const clvState = config.kellyMode === "auto" ? await loadState(env, CLV_STATE_KEY) : null;
  config.kellyActive = config.kellyMode === "on" || (config.kellyMode === "auto" && Boolean(clvState?.beating));
  const { signals, rejected, sports, listings } = await scan(env, config, now);
  const orders = [];
  let attempted = 0;
  for (const signal of config.pregameEnabled ? signals : []) {
    if (attempted >= config.maxOrdersPerRun) break;
    const size = await sizeNextTrade(env, config, signal);
    if (size.wait) { orders.push({ captureId: signal.capture_id, status: "WAITING_FOR_LAST_RESULT", reason: size.reason }); break; }
    const order = await executeSignal(env, { ...config, contracts: size.contracts, feeRate: signal.fee_rate ?? config.feeRate }, signal, now);
    if (["ALREADY_HANDLED", "CONFLICTS_WITH_POSITION", "EVENT_MAX_TRADES"].includes(order.status)) continue; // doesn't use up this run's slots
    attempted += 1;
    if (order.status !== "ALREADY_HANDLED" && size.step !== null) await updateOrder(env, signal.capture_id, { ladder_step: size.step });
    orders.push({ ...order, edge: Math.round(signal.edge * 1e4) / 1e4, p: Math.round(signal.probability * 1e4) / 1e4, game: signal.game });
    if (["FILLED", "PARTIAL_FILL", "RESTING"].includes(order.status) && size.contracts >= config.alertMinContracts) {
      await notify(env, `${mode} ${order.status}: ${signal.direction.toUpperCase()} ${signal.team}`,
        `${signal.game} | ${signal.ticker} ${signal.direction.toUpperCase()} x${size.contracts} ask ${signal.ask.toFixed(2)} fair ${signal.probability.toFixed(3)} edge ${signal.edge.toFixed(3)} (${signal.books} books)`);
    }
  }
  // in-play: live games priced by the score model (src/inplay.js), same $ / game / same-side rules, smaller bets
  let inplay = null;
  if (config.inplayEnabled) {
    try {
      const lab = await loadState(env, "inplay_lab");
      inplay = await inplayScan(env, config, listings, lab, (k, age, load) => cached(env, k, age, load), now);
      for (const signal of inplay.signals) {
        if (attempted >= config.maxOrdersPerRun) break;
        const ipConfig = { ...config, betDollars: Math.min(config.inplayBetDollars, config.maxBetDollars), minEdge: signal.min_edge ?? config.inplayMinEdge,
          maxPriceCents: signal.max_price_cents ?? config.inplayMaxPriceCents, makerFirst: false, feeRate: signal.fee_rate ?? config.feeRate };
        const size = await sizeNextTrade(env, ipConfig, signal);
        if (size.wait) { orders.push({ captureId: signal.capture_id, status: "WAITING_FOR_LAST_RESULT", reason: size.reason }); break; }
        const order = await executeSignal(env, { ...ipConfig, contracts: size.contracts }, signal, now);
        if (["ALREADY_HANDLED", "CONFLICTS_WITH_POSITION", "EVENT_MAX_TRADES"].includes(order.status)) continue;
        attempted += 1;
        orders.push({ ...order, inplay: true, edge: Math.round(signal.edge * 1e4) / 1e4, p: Math.round(signal.probability * 1e4) / 1e4, game: signal.game, state: signal.state });
        if (["FILLED", "PARTIAL_FILL"].includes(order.status) && size.contracts >= config.alertMinContracts) {
          await notify(env, `${mode} IN-PLAY ${order.status}: ${signal.direction.toUpperCase()} ${signal.team}`,
            `${signal.game} (${signal.state}) | ${signal.ticker} ${signal.direction.toUpperCase()} x${order.filled} at ${order.price} model ${signal.probability.toFixed(3)} edge ${signal.edge.toFixed(3)}`);
        }
      }
    } catch (error) {
      inplay = { error: clean(error.message) };
    }
  }
  const evaluation = {
    evaluatedAt: iso(now), mode, result: (config.pregameEnabled && signals.length) || inplay?.signals?.length ? "QUALIFIED" : "NO_QUALIFYING_MARKET", rejected, sports,
    pregameEnabled: config.pregameEnabled,
    inplay: inplay && (inplay.error ? inplay : { liveGames: inplay.liveGames, feedCalls: inplay.feedCalls, rejected: inplay.rejected, games: inplay.games.slice(0, 25),
      candidates: inplay.signals.slice(0, 5).map((s) => ({ game: s.game, state: s.state, ticker: s.ticker, side: s.direction, team: s.team, p: +s.probability.toFixed(4), ask: s.ask, edge: +s.edge.toFixed(4) })) }),
    candidates: signals.slice(0, 10).map((s) => ({ game: s.game, ticker: s.ticker, side: s.direction, team: s.team, p: +s.probability.toFixed(4), ask: s.ask, edge: +s.edge.toFixed(4), books: s.books })),
    orders, exits
  };
  await saveState(env, "last_evaluation", evaluation);
  return { status: "READY", ...evaluation, resting };
}

async function statusReport(env) {
  await ensureSchema(env);
  const config = configFromEnv(env);
  const summary = async (paper) => env.DB.prepare(`SELECT COUNT(*) AS trades,
      SUM(CASE WHEN realized_pnl_dollars IS NOT NULL THEN 1 ELSE 0 END) AS settled,
      SUM(CASE WHEN realized_pnl_dollars > 0 THEN 1 ELSE 0 END) AS wins,
      ROUND(COALESCE(SUM(realized_pnl_dollars),0),2) AS pnl,
      ROUND(COALESCE(SUM(would_pnl_dollars),0),2) AS skipped_would_pnl
      , SUM(CASE WHEN status='EXITED' THEN 1 ELSE 0 END) AS exited
      , ROUND(COALESCE(SUM(CASE WHEN status='EXITED' THEN realized_pnl_dollars - hold_pnl_dollars END),0),2) AS exits_vs_holding
    FROM ${ORDERS} WHERE paper=? AND status IN ('FILLED','PARTIAL_FILL','EXITED','SKIPPED','NO_FILL')`).bind(paper).first();
  const { results: recent = [] } = await env.DB.prepare(`SELECT capture_id,paper,game,team,ticker,outcome_side,contracts,fill_count,
      average_fill_price_dollars,signal_probability,signal_edge,status,error,exit_contracts,exit_price_dollars,exit_reason,market_result,
      realized_pnl_dollars,hold_pnl_dollars,would_pnl_dollars,entry_mode,created_at
    FROM ${ORDERS} ORDER BY created_at DESC LIMIT 25`).all();
  // open positions with the latest mark: unrealized P/L at the current bid (what selling now would book, before the sale fee)
  let open = [];
  try {
    ({ results: open = [] } = await env.DB.prepare(`SELECT o.capture_id,o.game,o.team,o.ticker,o.outcome_side,o.fill_count,o.exit_contracts,
        o.average_fill_price_dollars AS entry,o.average_fee_paid_dollars AS entry_fee,o.max_loss_dollars,o.start_time,o.status,o.entry_mode,
        m.bid,m.p,m.game_status,m.period,m.lead,m.ts AS marked_at
      FROM ${ORDERS} o LEFT JOIN sports_marks m ON m.capture_id=o.capture_id AND m.ts=(SELECT MAX(ts) FROM sports_marks WHERE capture_id=o.capture_id)
      WHERE o.paper=? AND o.market_result IS NULL AND o.status IN ('FILLED','PARTIAL_FILL') ORDER BY o.start_time ASC`).bind(config.paper ? 1 : 0).all());
    open = open.map((r) => {
      const held = Number(r.fill_count) - Number(r.exit_contracts || 0);
      return { ...r, held, unrealized: r.bid > 0 ? Math.round(held * (r.bid - r.entry - Number(r.entry_fee || 0)) * 100) / 100 : null };
    });
  } catch {}
  return {
    settings: { betDollars: config.betDollars, maxBetDollars: config.maxBetDollars, maxLossPerEventDollars: config.maxLossPerEventDollars,
      maxTradesPerEvent: config.maxTradesPerEvent, paperBankrollDollars: config.paperBankrollDollars, dailyLossLimitDollars: config.dailyLossLimitDollars,
      maxTotalLossDollars: config.maxTotalLossDollars, sports: config.sports.map((s) => s.oddsKey), oddsKeySet: Boolean(config.oddsApiKey) },
    open,
    mode: !config.enabled ? "DISABLED" : config.paper ? "PAPER" : liveOrdersAllowed(config) ? "LIVE" : "LOCKED",
    paper: await summary(1), live: await summary(0),
    guard: await lossGuard(env, config),
    lastEvaluation: await loadState(env, "last_evaluation"),
    exits: await exitLabReport(env, config),
    pregame: { enabled: config.pregameEnabled },
    inplay: { enabled: config.inplayEnabled, betDollars: Math.min(config.inplayBetDollars, config.maxBetDollars), minEdge: config.inplayMinEdge,
      labMinGames: config.inplayLabMinGames, labMinObs: config.inplayLabMinObs, lab: await loadState(env, "inplay_lab") },
    sizing: { kellyMode: config.kellyMode, fraction: config.kellyFraction, bankroll: config.kellyBankrollDollars, minClvBets: config.kellyMinClvBets,
      clv: await loadState(env, CLV_STATE_KEY) },
    recent
  };
}

async function authorized(request, env) {
  const expected = String(env.ADMIN_TOKEN || "");
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!expected || !supplied) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(expected)), crypto.subtle.digest("SHA-256", enc.encode(supplied))]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/dashboard" || url.pathname === "/") {
      // the page itself holds no data; it asks for the admin token and calls /status with it
      return new Response(dashboardHtml(), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer" } });
    }
    if (url.pathname === "/api") return json({ service: "kalshi-sports-auto", endpoints: ["GET /status", "GET /scan", "GET /exits", "GET /inplay", "GET /history", "GET /live", "POST /run"], auth: "Authorization: Bearer <ADMIN_TOKEN>" });
    if (!(await authorized(request, env))) return json({ error: "UNAUTHORIZED" }, 401);
    try {
      if (url.pathname === "/status" && request.method === "GET") return json(await statusReport(env));
      if (url.pathname === "/scan" && request.method === "GET") {
        // read-only: what would qualify right now (spends an Odds API call only when the cache is stale)
        await ensureSchema(env);
        return json(await scan(env, configFromEnv(env)));
      }
      if (url.pathname === "/run" && request.method === "POST") return json(await runAutoTrading(env));
      if (url.pathname === "/live" && request.method === "GET") {
        // live Kalshi markets + account (read-only); cached ~5s so several open dashboards don't multiply calls
        await ensureSchema(env);
        const config = configFromEnv(env);
        const [markets, account] = await Promise.all([
          liveMarkets(env, config, (k, age, load) => cached(env, k, age, load)),
          url.searchParams.get("account") === "0" ? null : liveAccount(config)
        ]);
        return json({ ...markets, account });
      }
      if (url.pathname === "/odds/sports" && request.method === "GET") {
        // Odds API sport keys (this endpoint costs no credits)
        const r = await fetch(`https://api.the-odds-api.com/v4/sports?all=true&apiKey=${encodeURIComponent(env.ODDS_API_KEY || "")}`);
        const list = await r.json();
        const q = (url.searchParams.get("q") || "").toLowerCase();
        return json(Array.isArray(list) ? list.filter((s) => !q || `${s.key} ${s.title} ${s.group}`.toLowerCase().includes(q)) : list);
      }
      if (url.pathname === "/history" && request.method === "GET") { await ensureSchema(env); return json(await historyReport(env, configFromEnv(env))); }
      if (url.pathname === "/marks" && request.method === "GET") {
        // read-only: an order's timeline and its per-minute marks (for checking closing-line value)
        await ensureSchema(env);
        const id = url.searchParams.get("id") || "";
        const order = await env.DB.prepare(`SELECT capture_id,status,entry_mode,created_at,submitted_at,updated_at,start_time,average_fill_price_dollars,outcome_side FROM ${ORDERS} WHERE capture_id=?`).bind(id).first().catch((e) => ({ error: e.message }));
        const { results: marks = [] } = await env.DB.prepare(`SELECT ts,bid,ask,game_status FROM sports_marks WHERE capture_id=? ORDER BY ts ASC LIMIT 400`).bind(id).all().catch(() => ({ results: [] }));
        return json({ order, marks: marks.length, first: marks.slice(0, 5), last: marks.slice(-3) });
      }
      if (url.pathname === "/inplay" && request.method === "GET") {
        // read-only: how the score model prices the games on right now (no orders)
        await ensureSchema(env);
        const config = configFromEnv(env);
        const listings = await Promise.all(config.sports.map(async (sport) => ({ sport, markets: await seriesMarkets(sport.series).catch(() => []) })));
        const r = await inplayScan(env, config, listings, await loadState(env, "inplay_lab"), (k, age, load) => cached(env, k, age, load));
        return json({ ...r, lab: await loadState(env, "inplay_lab") });
      }
      if (url.pathname === "/exits" && request.method === "GET") { await ensureSchema(env); return json(await exitLabReport(env, configFromEnv(env))); }
    } catch (error) {
      return json({ error: clean(error.message) }, 500);
    }
    return json({ error: "NOT_FOUND" }, 404);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const now = controller.scheduledTime;
      let summary, settled = [];
      try { summary = await runAutoTrading(env, now); } catch (error) { summary = { status: "ERROR", error: clean(error.message) }; }
      try { settled = await settleOrders(env, now); } catch (error) { settled = [{ error: clean(error.message) }]; }
      let lab = null;
      try { lab = await runExitLab(env, configFromEnv(env)); } catch (error) { lab = { error: clean(error.message) }; }
      try { await runInplayLab(env, configFromEnv(env), publicMarket, now); } catch (error) { lab = { ...lab, inplayError: clean(error.message) }; }
      if (Math.floor(now / 6e4) % 30 === 0) {
        try { const h = await historyReport(env, configFromEnv(env)); await saveState(env, CLV_STATE_KEY, { at: iso(now), ...h.clv, bySport: undefined }); } catch {}
      }
      console.log(JSON.stringify({ at: iso(now), status: summary.status, result: summary.result, orders: summary.orders, exits: summary.exits, settled, lab }));
    })());
  }
};
