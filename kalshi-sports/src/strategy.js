// The BTC live selection rules, applied to sports:
//   p >= min probability, ask <= price cap, edge after fee >= min edge, (p - ask) <= max disagreement; best edge wins.
// BTC's volatility-spike filter becomes a sportsbook-dispersion filter, and its :10-:49 window becomes a pregame window.
import { feePerContract } from "./util.js";
import { consensus, hasDrawMarket } from "./odds.js";
import { eventSides, marketCode } from "./inplay.js";

export function emptyRejections() {
  return { outsideWindow: 0, fewBooks: 0, booksDisagree: 0, lowProbability: 0, noBook: 0, overPriceCap: 0, lowEdge: 0, bigDisagreement: 0,
    eventMaxTrades: 0, eventCooldown: 0, eventLossCap: 0, conflictsWithPosition: 0, smallCricket: 0 };
}

// The outcomes a bet wins on, as a stable key of Kalshi market codes (KXNFLGAME-26DEC07KCBUF-BUF -> "BUF").
// In a two-team game YES on A and NO on B back the same thing ("A wins"), so they are compatible; YES on A and
// YES on B are not. Pregame and in-play bets use the same codes, so the rule holds across both.
export function backsKey(direction, code, codes) {
  const wins = direction === "yes" ? [code] : codes.filter((n) => n !== code);
  return [...wins].sort().join("|");
}

// matchedEvent: { event, game, markets: [{ market, outcomeName }] }; quotes: { ticker: parseBook(...) }
// existing: what this game already holds { backs: [keys of open bets], positions, attempts, exposure, lastAt } or undefined
// -> { best, rejected, fair } with best = the single best trade for this game (or null)
export function pickTradeForEvent(matchedEvent, quotes, config, now = Date.now(), rejected = emptyRejections(), existing = undefined) {
  const { event, game, markets } = matchedEvent;
  if (existing) {
    if (existing.positions >= config.maxTradesPerEvent) { rejected.eventMaxTrades += 1; return { best: null, rejected, fair: null }; }
    if (existing.lastAt && now - existing.lastAt < config.eventCooldownSeconds * 1e3) { rejected.eventCooldown += 1; return { best: null, rejected, fair: null }; }
  }
  const room = config.maxLossPerEventDollars - (existing?.exposure || 0);
  const start = Date.parse(game.commence_time);
  const minutesToStart = (start - now) / 6e4;
  if (!(minutesToStart >= config.minMinutesToStart && minutesToStart <= config.maxHoursToStart * 60)) {
    rejected.outsideWindow += 1;
    return { best: null, rejected, fair: null };
  }
  const fair = consensus(game, config, now, { draw: hasDrawMarket(markets.map((x) => x.outcomeName)) });
  if (!fair || fair.books < config.minBooks) {
    rejected.fewBooks += 1;
    return { best: null, rejected, fair };
  }
  const maxAsk = config.maxPriceCents / 100;
  const codes = markets.map(({ market }) => marketCode(event, market.ticker));
  const sides = eventSides(event, codes);
  let best = null;
  for (const { market, outcomeName } of markets) {
    const pTeam = fair.probs[outcomeName];
    if (!Number.isFinite(pTeam)) continue;
    if (fair.dispersion[outcomeName] > config.maxBookDispersion + 1e-9) {
      rejected.booksDisagree += 1;
      continue;
    }
    const quote = quotes[market.ticker];
    for (const direction of ["yes", "no"]) {
      const p = (direction === "yes" ? pTeam : 1 - pTeam) - config.probHaircut;
      if (p < config.minProbability) { rejected.lowProbability += 1; continue; }
      if (!quote) { rejected.noBook += 1; continue; }
      const ask = direction === "yes" ? quote.yesAsk : quote.noAsk;
      if (!(ask > 0 && ask < 1) || ask > maxAsk + 1e-9) { rejected.overPriceCap += 1; continue; }
      const gap = p - ask;
      const edge = gap - feePerContract(ask, 100, config.feeRate);
      if (edge < config.minEdge) { rejected.lowEdge += 1; continue; }
      if (gap > config.maxDisagreement + 1e-9) { rejected.bigDisagreement += 1; continue; }
      const backs = backsKey(direction, marketCode(event, market.ticker), codes);
      if (existing?.backs?.length && existing.backs.some((b) => b !== backs)) { rejected.conflictsWithPosition += 1; continue; }
      if (room < ask + feePerContract(ask, 1, config.feeRate)) { rejected.eventLossCap += 1; continue; }
      if (!best || edge > best.edge) {
        best = {
          capture_id: `SPORTS:${event}:${(existing?.attempts || 0) + 1}`,
          backs,
          lane_id: market.ticker.split("-")[0],
          event_ticker: event,
          odds_game_id: game.id,
          backs_home: sides && backs === sides.home ? 1 : sides && backs === sides.away ? 0 : null,
          ticker: market.ticker,
          direction,
          team: outcomeName,
          probability: p,
          edge,
          ask,
          askSize: direction === "yes" ? quote.yesAskSize : quote.noAskSize,
          bid: direction === "yes" ? quote.yesBid : quote.noBid,
          start_time: game.commence_time,
          game: `${game.away_team} @ ${game.home_team}`,
          books: fair.books,
          dispersion: fair.dispersion[outcomeName]
        };
      }
    }
  }
  return { best, rejected, fair };
}

// All qualifying trades across matched events, best edge first.
export function pickTrades(matchedEvents, quotes, config, now = Date.now(), existingByEvent = {}) {
  const rejected = emptyRejections();
  const signals = [];
  for (const matched of matchedEvents) {
    const { best } = pickTradeForEvent(matched, quotes, config, now, rejected, existingByEvent[matched.event]);
    if (best) signals.push(best);
  }
  signals.sort((a, b) => b.edge - a.edge);
  return { signals, rejected };
}

// Only fetch order books for games inside the trading window (saves Kalshi calls).
export function eventsInWindow(matchedEvents, config, now = Date.now()) {
  return matchedEvents.filter(({ game }) => {
    const minutes = (Date.parse(game.commence_time) - now) / 6e4;
    return minutes >= config.minMinutesToStart && minutes <= config.maxHoursToStart * 60;
  });
}
