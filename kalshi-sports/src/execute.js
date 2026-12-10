// Order execution, carried over from the BTC live bot:
//   claim the game (one trade per event) -> re-check the live market and depth -> cash / daily-cap checks ->
//   rest a post-only bid (maker first) -> after it expires, buy what is left at the ask (IOC, capped at the approved price).
// In paper mode the same checks run against the live book and the fill is simulated at the ask.
import { ORDERS, updateOrder } from "./db.js";
import { ORDER_PATH, availableAtOrBelow, bookQuote, kalshiRequest, outcomeAsk, publicMarket, validateLiquidity } from "./kalshi.js";
import { clean, feePerContract, iso } from "./util.js";

const OPEN_STATUSES = "('SUBMITTING','RESTING','PROCESSING','FILLED','PARTIAL_FILL','ERROR_UNCERTAIN')";
const SPENT_STATUSES = "('SUBMITTING','RESTING','PROCESSING','FILLED','PARTIAL_FILL','NO_FILL','ERROR_UNCERTAIN')";

export async function spentToday(env, paper, now) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(max_cost_dollars),0) AS spent FROM ${ORDERS}
    WHERE paper=? AND substr(submitted_at,1,10)=? AND status IN ${SPENT_STATUSES}`)
    .bind(paper ? 1 : 0, iso(now).slice(0, 10)).first();
  return Number(row?.spent || 0);
}

export async function openPositions(env, paper) {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(max_cost_dollars),0) AS cost FROM ${ORDERS}
    WHERE paper=? AND market_result IS NULL AND status IN ${OPEN_STATUSES}`).bind(paper ? 1 : 0).first();
  return { count: Number(row?.n || 0), cost: Number(row?.cost || 0) };
}

async function paperBalance(env, config) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(realized_pnl_dollars),0) AS pnl FROM ${ORDERS} WHERE paper=1`).first();
  const open = await openPositions(env, true);
  return config.paperBankrollDollars + Number(row?.pnl || 0) - open.cost;
}

// What each game already holds in this mode: open bets (and the outcomes they back), worst-case loss, attempts, last attempt.
export async function eventPositions(env, paper, eventTickers) {
  const out = {};
  if (!eventTickers.length) return out;
  const { results = [] } = await env.DB.prepare(`SELECT event_ticker,status,backs,max_loss_dollars,realized_pnl_dollars,created_at,entry_mode,
      fill_count,average_fill_price_dollars FROM ${ORDERS}
    WHERE paper=? AND event_ticker IN (${eventTickers.map(() => "?").join(",")}) ORDER BY created_at ASC`).bind(paper ? 1 : 0, ...eventTickers).all();
  for (const row of results) {
    const e = (out[row.event_ticker] ||= { backs: [], positions: 0, attempts: 0, exposure: 0, lastAt: 0, inplay: 0, firstInplayPrice: null });
    // in-play bets on this game (filled or still working), and the price of the first one
    if (row.entry_mode === "inplay" && (OPEN_STATUSES.includes(`'${row.status}'`) || ["CLAIMED", "EXITED"].includes(row.status))) {
      e.inplay += 1;
      if (e.firstInplayPrice === null && Number(row.fill_count) > 0) e.firstInplayPrice = Number(row.average_fill_price_dollars);
    }
    e.attempts += 1;
    e.lastAt = Math.max(e.lastAt, Date.parse(row.created_at));
    if (OPEN_STATUSES.includes(`'${row.status}'`) || row.status === "CLAIMED") {
      e.positions += 1;
      e.exposure += Number(row.max_loss_dollars || 0);
      if (row.backs && !e.backs.includes(row.backs)) e.backs.push(row.backs);
    } else if (row.status === "EXITED") {
      // a sold bet still counts: same side only, toward the bet count, and any realized loss toward the $200 game cap
      e.positions += 1;
      e.exposure += Math.max(0, -Number(row.realized_pnl_dollars || 0));
      if (row.backs && !e.backs.includes(row.backs)) e.backs.push(row.backs);
    }
  }
  return out;
}

// -> { outcome, bookSide } or null when this attempt id is already taken
async function claimSignal(env, signal, config, now) {
  const outcome = signal.direction;
  const bookSide = outcome === "yes" ? "bid" : "ask";
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO ${ORDERS}
    (capture_id,paper,lane_id,event_ticker,ticker,game,team,backs,start_time,outcome_side,book_side,signal_probability,signal_edge,
     signal_price_dollars,books,contracts,sport_key,odds_game_id,milestone_id,milestone_type,backs_home,fee_rate,entry_mode,status,attempts,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'CLAIMED',1,?,?)`).bind(
    signal.capture_id, config.paper ? 1 : 0, signal.lane_id, signal.event_ticker, signal.ticker, signal.game, signal.team, signal.backs || null,
    signal.start_time, outcome, bookSide, signal.probability, signal.edge, signal.ask, signal.books ?? null, config.contracts,
    signal.sport_key || null, signal.odds_game_id || null, signal.milestone_id || null, signal.milestone_type || null,
    signal.backs_home ?? null, config.feeRate, signal.entry_mode || "pregame", iso(now), iso(now)
  ).run();
  if (Number(result.meta?.changes || 0) !== 1) return null;
  return { outcome, bookSide };
}

export async function executeSignal(env, config, signal, now = Date.now()) {
  // re-check the game against the ledger right before betting (never two bets backing different outcomes)
  const held = (await eventPositions(env, config.paper, [signal.event_ticker]))[signal.event_ticker];
  if (held) {
    if (held.backs.some((b) => b !== signal.backs)) return { captureId: signal.capture_id, status: "CONFLICTS_WITH_POSITION", holds: held.backs };
    if (held.positions >= config.maxTradesPerEvent) return { captureId: signal.capture_id, status: "EVENT_MAX_TRADES" };
  }
  const claim = await claimSignal(env, signal, config, now);
  if (!claim) return { captureId: signal.capture_id, status: "ALREADY_HANDLED" };
  let orderSubmissionStarted = false;
  try {
    const approvedCents = Math.min(config.maxPriceCents, Math.ceil(signal.ask * 100 - 1e-9) + config.maxSlippageCents);
    const approved = approvedCents / 100;
    // never pay more than fair value minus the minimum edge, whatever the slippage allowance says
    const ceiling = Math.floor((signal.probability - config.minEdge - feePerContract(approved, 100, config.feeRate)) * 100 + 1e-9) / 100;
    const approvedPrice = Math.min(approved, Math.max(ceiling, signal.ask));

    const market = await publicMarket(signal.ticker);
    if (!["active", "open"].includes(market?.status)) throw new Error(`MARKET_NOT_ACTIVE:${market?.status || "unknown"}`);
    if (Date.parse(market.close_time) <= now + config.minSecondsToClose * 1e3) throw new Error("MARKET_TOO_CLOSE_TO_EXPIRATION");
    const quote = await bookQuote(signal.ticker);
    const liveAsk = claim.outcome === "yes" ? quote.yesAsk : quote.noAsk;
    if (!(liveAsk > 0 && liveAsk < 1)) throw new Error("INVALID_LIVE_ASK");
    if (liveAsk > approvedPrice + 1e-9) throw new Error(`LIVE_PRICE_EXCEEDS_LIMIT:${liveAsk.toFixed(4)}>${approvedPrice.toFixed(4)}`);
    const available = availableAtOrBelow(quote, claim.outcome, approvedPrice);
    if (available < 1) throw new Error(`INSUFFICIENT_LIVE_LIQUIDITY:${available.toFixed(2)}/${config.contracts}`);
    // worst case per contract = price + taker fee. Cap one bet at maxBetDollars and the whole game at maxLossPerEventDollars.
    const unitLoss = approvedPrice + feePerContract(approvedPrice, 1, config.feeRate);
    const gameRoom = config.maxLossPerEventDollars - (held?.exposure || 0);
    const capped = Math.floor(Math.min(config.maxBetDollars, gameRoom) / unitLoss + 1e-9);
    if (capped < 1) throw new Error(`EVENT_LOSS_CAP:room ${gameRoom.toFixed(2)} < ${unitLoss.toFixed(2)}`);
    const contracts = Math.max(1, Math.min(config.contracts, capped, Math.floor(available + 1e-9)));
    const maxCost = contracts * approvedPrice;
    const maxLoss = Math.round(contracts * unitLoss * 100) / 100;

    const [balance, daily, open] = await Promise.all([
      config.paper ? paperBalance(env, config) : kalshiRequest(config, "GET", "/portfolio/balance").then((b) => Number(b.balance_dollars ?? Number(b.balance) / 100)),
      spentToday(env, config.paper, now),
      openPositions(env, config.paper)
    ]);
    if (!(balance >= maxCost + config.cashReserveDollars)) throw new Error("INSUFFICIENT_CASH_AFTER_RESERVE");
    if (daily + maxCost > config.dailyMaxCostDollars + 1e-9) throw new Error("DAILY_MAX_COST_EXCEEDED");
    if (open.count >= config.maxOpenPositions) throw new Error("MAX_OPEN_POSITIONS");

    if (config.paper) {
      // simulated taker fill at the live ask, Kalshi taker fee, no maker step (conservative)
      const fee = feePerContract(liveAsk, contracts, config.feeRate) * contracts;
      await updateOrder(env, signal.capture_id, {
        status: "FILLED", submitted_at: iso(), approved_price_dollars: approvedPrice, live_outcome_price_dollars: liveAsk,
        max_cost_dollars: maxCost, max_loss_dollars: Math.round((contracts * liveAsk + fee) * 100) / 100, contracts, fill_count: contracts, average_fill_price_dollars: liveAsk, average_fee_paid_dollars: fee / contracts,
        error: contracts < config.contracts ? clean(`paper: only ${contracts} of ${config.contracts} on offer at <= ${approvedPrice.toFixed(2)}`) : null
      });
      return { captureId: signal.capture_id, ticker: signal.ticker, outcome: claim.outcome, status: "FILLED", filled: contracts, price: liveAsk, paper: true };
    }

    if (config.makerFirst) {
      const maker = await postMakerOrder(env, config, signal, claim, contracts, approvedPrice, liveAsk, quote, market, maxCost, maxLoss);
      if (maker) return maker;
    }
    const bookPrice = claim.outcome === "yes" ? approvedPrice : 1 - approvedPrice;
    const clientOrderId = crypto.randomUUID();
    await updateOrder(env, signal.capture_id, {
      status: "SUBMITTING", submitted_at: iso(), live_outcome_price_dollars: liveAsk, approved_price_dollars: approvedPrice,
      max_cost_dollars: maxCost, max_loss_dollars: maxLoss, contracts, client_order_id: clientOrderId
    });
    orderSubmissionStarted = true;
    const order = await kalshiRequest(config, "POST", ORDER_PATH, {
      ticker: signal.ticker, client_order_id: clientOrderId, side: claim.bookSide, count: contracts.toFixed(2),
      price: bookPrice.toFixed(4), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross",
      cancel_order_on_pause: true, reduce_only: false, exchange_index: -1
    });
    const filled = Number(order.fill_count || 0);
    const status = filled >= contracts ? "FILLED" : filled > 0 ? "PARTIAL_FILL" : "NO_FILL";
    const yesFill = order.average_fill_price === undefined ? null : Number(order.average_fill_price);
    await updateOrder(env, signal.capture_id, {
      status, order_id: order.order_id || null, fill_count: filled,
      average_fill_price_dollars: yesFill === null ? null : claim.outcome === "yes" ? yesFill : 1 - yesFill,
      average_fee_paid_dollars: order.average_fee_paid === undefined ? null : Number(order.average_fee_paid)
    });
    return { captureId: signal.capture_id, ticker: signal.ticker, outcome: claim.outcome, status, filled, contracts };
  } catch (error) {
    const uncertain = (orderSubmissionStarted || error.orderUncertain) && !error.definiteRejection;
    await updateOrder(env, signal.capture_id, { status: uncertain ? "ERROR_UNCERTAIN" : "SKIPPED", error: clean(error.message) });
    return { captureId: signal.capture_id, ticker: signal.ticker, status: uncertain ? "ERROR_UNCERTAIN" : "SKIPPED", error: clean(error.message) };
  }
}

async function postMakerOrder(env, config, signal, claim, contracts, approvedPrice, liveAsk, quote, market, maxCost, maxLoss) {
  const bid = claim.outcome === "yes" ? quote.yesBid : quote.noBid; // best bid for our outcome
  if (!(bid > 0.01 && bid < liveAsk - 0.005 && bid <= approvedPrice + 1e-9)) return null; // no spread to save
  const latestExpiry = Math.min(Date.parse(market.close_time), Date.parse(signal.start_time)) - (config.minSecondsToClose + 60) * 1e3;
  const expiresMs = Math.min(Date.now() + config.makerWaitSeconds * 1e3, latestExpiry);
  if (expiresMs < Date.now() + 25e3) return null;
  const improve = config.makerImproveCents / 100;
  const stepped = improve > 0 && liveAsk - bid >= improve + 0.01 - 1e-9 ? bid + improve : bid; // stays >= 1c under the ask
  const makerPrice = Math.round(Math.min(stepped, approvedPrice) * 100) / 100;
  const clientOrderId = crypto.randomUUID();
  await updateOrder(env, signal.capture_id, {
    status: "SUBMITTING", submitted_at: iso(), live_outcome_price_dollars: liveAsk, approved_price_dollars: approvedPrice,
    max_cost_dollars: maxCost, max_loss_dollars: maxLoss, contracts, client_order_id: clientOrderId, maker_price_dollars: makerPrice
  });
  let order;
  try {
    order = await kalshiRequest(config, "POST", ORDER_PATH, {
      ticker: signal.ticker, client_order_id: clientOrderId, side: claim.bookSide, count: contracts.toFixed(2),
      price: (claim.outcome === "yes" ? makerPrice : 1 - makerPrice).toFixed(4), time_in_force: "good_till_canceled",
      expiration_time: Math.floor(expiresMs / 1e3), post_only: true, self_trade_prevention_type: "taker_at_cross",
      cancel_order_on_pause: true, reduce_only: false, exchange_index: -1
    });
  } catch (error) {
    if (!error.definiteRejection) { error.orderUncertain = true; throw error; }
    await updateOrder(env, signal.capture_id, { status: "CLAIMED", client_order_id: null, maker_price_dollars: null, error: clean(`bid rejected (${error.message}); buying at ask`) });
    return null;
  }
  const filled = Number(order.fill_count || 0);
  if (filled >= contracts) {
    await updateOrder(env, signal.capture_id, {
      status: "FILLED", order_id: order.order_id || null, maker_order_id: order.order_id || null, fill_count: filled, maker_fill_count: filled,
      average_fill_price_dollars: makerPrice, average_fee_paid_dollars: order.average_fee_paid === undefined ? null : Number(order.average_fee_paid),
      error: clean(`filled at bid ${makerPrice.toFixed(2)}`)
    });
    return { captureId: signal.capture_id, ticker: signal.ticker, outcome: claim.outcome, status: "FILLED", filled, maker: true };
  }
  await updateOrder(env, signal.capture_id, {
    status: "RESTING", order_id: order.order_id || null, maker_order_id: order.order_id || null, maker_expires_at: iso(expiresMs), maker_fill_count: filled,
    error: clean(`bid ${makerPrice.toFixed(2)} resting until ${iso(expiresMs).slice(11, 19)} UTC; then ask up to ${approvedPrice.toFixed(2)}`)
  });
  return { captureId: signal.capture_id, ticker: signal.ticker, outcome: claim.outcome, status: "RESTING", makerPrice, expiresAt: iso(expiresMs) };
}

// Finish maker orders whose wait is over: cancel the rest, then buy what is missing at the ask (IOC, approved price cap).
export async function processResting(env, config) {
  const { results = [] } = await env.DB.prepare(`SELECT * FROM ${ORDERS} WHERE status='RESTING' AND paper=0 ORDER BY created_at ASC LIMIT 3`).all();
  const done = [];
  for (const row of results) {
    try {
      const expires = Date.parse(row.maker_expires_at || row.created_at);
      let order = null;
      try {
        order = (await kalshiRequest(config, "GET", `/portfolio/orders/${encodeURIComponent(row.maker_order_id)}`)).order;
      } catch (error) {
        if (error.httpStatus !== 404) throw error;
      }
      const contracts = Number(row.contracts);
      let makerFilled = order ? Number(order.fill_count_fp ?? order.fill_count ?? 0) : Number(row.maker_fill_count || 0);
      const stillResting = order ? order.status === "resting" && makerFilled < contracts : true;
      if (stillResting && Date.now() < expires + 5e3) continue;
      if (!order && Date.now() < expires + 3e5) continue;
      const lock = await env.DB.prepare(`UPDATE ${ORDERS} SET status='PROCESSING', updated_at=? WHERE capture_id=? AND status='RESTING'`).bind(iso(), row.capture_id).run();
      if (Number(lock.meta?.changes || 0) !== 1) continue;
      if (stillResting) {
        const cancel = await kalshiRequest(config, "DELETE",
          `/portfolio/events/orders/${encodeURIComponent(row.maker_order_id)}?market_ticker=${encodeURIComponent(row.ticker)}&exchange_index=-1`);
        makerFilled = Math.max(makerFilled, contracts - Number(cancel.reduced_by || 0));
      }
      const makerFees = order ? Number(order.maker_fees_dollars || 0) + Number(order.taker_fees_dollars || 0) : 0;
      const makerPrice = Number(row.maker_price_dollars);
      let takerFilled = 0, takerPrice = null, takerFees = 0, takerOrderId = null, note = "";
      const remaining = Math.floor(contracts - makerFilled + 1e-9);
      const gameStarted = row.start_time && Date.parse(row.start_time) <= Date.now() + config.minMinutesToStart * 6e4;
      if (remaining >= 1 && gameStarted) note = "GAME_STARTING: not chasing at the ask";
      else if (remaining >= 1) {
        const outcome = row.outcome_side, approved = Number(row.approved_price_dollars);
        try {
          const market = await publicMarket(row.ticker);
          if (!["active", "open"].includes(market?.status)) throw new Error(`MARKET_NOT_ACTIVE:${market?.status || "unknown"}`);
          const ask = outcomeAsk(market, outcome);
          if (!(ask > 0 && ask < 1)) throw new Error("INVALID_LIVE_ASK");
          if (ask > approved + 1e-9) throw new Error(`LIVE_PRICE_EXCEEDS_LIMIT:${ask.toFixed(4)}>${approved.toFixed(4)}`);
          const available = await validateLiquidity(row.ticker, outcome, remaining, approved);
          const count = Math.max(1, Math.min(remaining, Math.floor(available + 1e-9)));
          let taker;
          try {
            taker = await kalshiRequest(config, "POST", ORDER_PATH, {
              ticker: row.ticker, client_order_id: crypto.randomUUID(), side: row.book_side, count: count.toFixed(2),
              price: (outcome === "yes" ? approved : 1 - approved).toFixed(4), time_in_force: "immediate_or_cancel",
              self_trade_prevention_type: "taker_at_cross", cancel_order_on_pause: true, reduce_only: false, exchange_index: -1
            });
          } catch (error) {
            if (!error.definiteRejection) error.uncertain = true;
            throw error;
          }
          takerFilled = Number(taker.fill_count || 0);
          takerOrderId = taker.order_id || null;
          if (takerFilled > 0 && taker.average_fill_price !== undefined) {
            const yesFill = Number(taker.average_fill_price);
            takerPrice = outcome === "yes" ? yesFill : 1 - yesFill;
            takerFees = Number(taker.average_fee_paid || 0) * takerFilled;
          }
        } catch (error) {
          if (error.uncertain && makerFilled < 1) throw error;
          note = clean(error.message);
        }
      }
      const filled = makerFilled + takerFilled;
      const avgPrice = filled > 0 ? (makerFilled * makerPrice + takerFilled * (takerPrice ?? 0)) / filled : null;
      const status = filled >= contracts - 1e-9 ? "FILLED" : filled > 0 ? "PARTIAL_FILL" : note ? "SKIPPED" : "NO_FILL";
      const parts = [];
      if (makerFilled > 0) parts.push(`${makerFilled} at bid ${makerPrice.toFixed(2)}`);
      if (takerFilled > 0) parts.push(`${takerFilled} at ask ${Number(takerPrice).toFixed(2)}`);
      await updateOrder(env, row.capture_id, {
        status, fill_count: filled, maker_fill_count: makerFilled, average_fill_price_dollars: avgPrice,
        average_fee_paid_dollars: filled > 0 ? (makerFees + takerFees) / filled : null, order_id: takerOrderId || row.order_id,
        error: status === "SKIPPED" ? note : clean([parts.join(" + "), note && `rest skipped: ${note}`].filter(Boolean).join("; ")) || null
      });
      done.push({ captureId: row.capture_id, status, makerFilled, takerFilled });
    } catch (error) {
      await updateOrder(env, row.capture_id, { status: "ERROR_UNCERTAIN", error: clean(`while finishing bid order: ${error.message}`) });
      done.push({ captureId: row.capture_id, status: "ERROR_UNCERTAIN", error: clean(error.message) });
    }
  }
  return done;
}
