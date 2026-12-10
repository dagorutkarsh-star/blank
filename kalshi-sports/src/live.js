// Live Kalshi data for the dashboard: every open game in the configured series with live prices, sizes, volume,
// open interest, day change, sportsbook fair value (from cached odds: never spends Odds API credits), edge, live
// score/status from Kalshi milestones, and the bot's own bets on it. Plus the Kalshi account (read-only) when keys exist.
import { ORDERS } from "./db.js";
import { eventMilestone, kalshiRequest, milestoneLive, seriesMarkets } from "./kalshi.js";
import { estimatedStart, eventDateUtc, matchEvents, marketLabel } from "./match.js";
import { consensus, hasDrawMarket, oddsForSport } from "./odds.js";
import { clean, feePerContract } from "./util.js";
import { cricketCompetition, isCricket } from "./cricket.js";

const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
const LIVE_CACHE_MS = 5000;
let liveCache = { at: 0, key: "", value: null };

function sideQuote(m) {
  return {
    ticker: m.ticker,
    team: marketLabel(m),
    yesBid: num(m.yes_bid_dollars), yesAsk: num(m.yes_ask_dollars),
    yesBidSize: num(m.yes_bid_size_fp), yesAskSize: num(m.yes_ask_size_fp),
    noBid: num(m.no_bid_dollars), noAsk: num(m.no_ask_dollars),
    last: num(m.last_price_dollars), previous: num(m.previous_price_dollars),
    volume24h: num(m.volume_24h_fp ?? m.volume_24h), volume: num(m.volume_fp ?? m.volume), openInterest: num(m.open_interest_fp ?? m.open_interest)
  };
}

// metaCache(key, maxAgeMs, loader): the D1-backed cache from index.js (milestones change rarely)
export async function liveMarkets(env, config, metaCache, now = Date.now()) {
  const key = [...config.sports, ...(config.displayOnly || [])].map((s) => s.series).join(",") + (config.paper ? ":p" : ":l");
  if (liveCache.value && liveCache.key === key && now - liveCache.at < LIVE_CACHE_MS) return liveCache.value;
  const games = [];
  const errors = [];
  // the bot's bets per event, for this mode
  const { results: bets = [] } = await env.DB.prepare(`SELECT event_ticker, COUNT(*) AS n, ROUND(SUM(COALESCE(max_loss_dollars,0)),2) AS risk
    FROM ${ORDERS} WHERE paper=? AND status IN ('FILLED','PARTIAL_FILL','RESTING','SUBMITTING') AND market_result IS NULL GROUP BY event_ticker`)
    .bind(config.paper ? 1 : 0).all().catch(() => ({ results: [] }));
  const betsByEvent = Object.fromEntries(bets.map((b) => [b.event_ticker, b]));
  let liveCalls = 0;
  for (const sport of [...config.sports, ...(config.displayOnly || [])]) {
    try {
      const [markets, odds] = await Promise.all([
        seriesMarkets(sport.series),
        sport.oddsKey ? oddsForSport(env, config, sport.oddsKey, now, { cacheOnly: true }) : { games: [], fetchedAt: null } // cached odds only: no credits
      ]);
      const active = markets.filter((m) => ["active", "open"].includes(m.status));
      const { matched } = matchEvents(active, odds.games || []);
      const matchByEvent = Object.fromEntries(matched.map((x) => [x.event, x]));
      const byEvent = new Map();
      for (const m of active) {
        if (!byEvent.has(m.event_ticker)) byEvent.set(m.event_ticker, []);
        byEvent.get(m.event_ticker).push(m);
      }
      for (const [event, ms] of byEvent) {
        let start = estimatedStart(event, ms[0]);
        if (!(start > 0)) start = eventDateUtc(event);
        if (start - now > 8 * 864e5) continue; // next 8 days only
        if (now - start > 6 * 864e5) continue; // long-finished games still listed as open
        const sides = ms.map(sideQuote).sort((a, b) => /draw|tie/i.test(a.team) - /draw|tie/i.test(b.team)); // draw last
        // fair value from the cached sportsbook consensus (age shown; never refreshed from here)
        const match = matchByEvent[event];
        let fair = null, oddsAgeMin = null;
        if (match) {
          const c = consensus(match.game, { ...config, oddsMaxAgeSeconds: 7 * 86400 }, now, { draw: hasDrawMarket(match.markets.map((x) => x.outcomeName)) });
          if (c) {
            fair = {};
            for (const { market, outcomeName } of match.markets) fair[market.ticker] = c.probs[outcomeName];
            oddsAgeMin = odds.fetchedAt ? Math.round((now - Date.parse(odds.fetchedAt)) / 6e4) : null;
          }
          start = Date.parse(match.game.commence_time) || start;
        }
        // best edge on this game at the live asks (YES or NO of either team), after the taker fee
        let best = null;
        for (const s of sides) {
          const p = fair?.[s.ticker];
          if (!Number.isFinite(p)) continue;
          for (const [side, pSide, ask] of [["YES", p, s.yesAsk], ["NO", 1 - p, s.noAsk]]) {
            if (!(ask > 0 && ask < 1)) continue;
            const edge = pSide - ask - feePerContract(ask, 100, config.feeRate);
            if (!best || edge > best.edge) best = { side, team: s.team, ticker: s.ticker, p: pSide, ask, edge };
          }
          s.fair = p;
        }
        const comp = isCricket(sport) ? cricketCompetition(sport.series, sides.map((x) => x.team)) : null;
        games.push({ sport: sport.label || sport.oddsKey, series: sport.series, traded: Boolean(sport.oddsKey) && (!comp || comp.ok), competition: comp?.competition || null, event, title: sides.map((s) => s.team).join(" vs "), start: new Date(start).toISOString(),
          sides, best, oddsAgeMin, matched: Boolean(match), bets: betsByEvent[event] || null, live: null });
      }
    } catch (error) {
      errors.push({ sport: sport.oddsKey, error: clean(error.message) });
    }
  }
  games.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  // live score/status for games that are on, or about to be (Kalshi milestones; a handful of calls)
  for (const g of games) {
    const t = Date.parse(g.start);
    if (!(t - now < 30 * 6e4 && now - t < 5 * 36e5) || liveCalls >= 8) continue;
    try {
      const ms = await metaCache(`ms:${g.event}`, 6 * 36e5, () => eventMilestone(g.event));
      if (!ms) continue;
      liveCalls += 1;
      const d = await milestoneLive(ms.type, ms.id);
      if (d) g.live = { status: d.status, home: num(d.home_points), away: num(d.away_points), period: d.period ?? d.quarter, periodType: d.period_type || (d.quarter !== undefined ? "quarter" : null),
        clock: d.period_remaining_time ?? d.clock, possession: d.possession || null, title: ms.title };
    } catch {}
  }
  const value = { at: new Date(now).toISOString(), games, errors };
  liveCache = { at: now, key, value };
  return value;
}

// Read-only Kalshi account snapshot (needs KALSHI_LIVE_KEY_ID + KALSHI_LIVE_PRIVATE_KEY secrets).
export async function liveAccount(config) {
  if (!config.keyId || !config.privateKey) return { connected: false };
  try {
    const [bal, pos, ord] = await Promise.all([
      kalshiRequest(config, "GET", "/portfolio/balance"),
      kalshiRequest(config, "GET", "/portfolio/positions?count_filter=position&limit=100"),
      kalshiRequest(config, "GET", "/portfolio/orders?status=resting&limit=100")
    ]);
    const dollars = (d, c) => (d !== undefined && d !== null ? Number(d) : c !== undefined && c !== null ? Number(c) / 100 : null);
    return {
      connected: true,
      balance: dollars(bal.balance_dollars, bal.balance),
      portfolioValue: dollars(bal.portfolio_value_dollars, bal.portfolio_value),
      positions: (pos.market_positions || []).map((p) => ({ ticker: p.ticker, position: Number(p.position_fp ?? p.position ?? 0),
        exposure: dollars(p.market_exposure_dollars, p.market_exposure), realizedPnl: dollars(p.realized_pnl_dollars, p.realized_pnl),
        fees: dollars(p.fees_paid_dollars, p.fees_paid) })),
      resting: (ord.orders || []).map((o) => ({ ticker: o.ticker, side: o.side, action: o.action, remaining: Number(o.remaining_count_fp ?? o.remaining_count ?? 0),
        price: o.side === "yes" ? num(o.yes_price_dollars) : num(o.no_price_dollars), created: o.created_time }))
    };
  } catch (error) {
    return { connected: true, error: clean(error.message) };
  }
}
