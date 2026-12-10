// Settlement, loss guards and ladder sizing, carried over from the BTC live bot.
import { ORDERS, updateOrder } from "./db.js";
import { publicMarket } from "./kalshi.js";
import { clean, feePerContract, iso } from "./util.js";

export async function lossGuard(env, config, now = Date.now()) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(realized_pnl_dollars),0) AS total,
      COALESCE(SUM(CASE WHEN substr(settled_at,1,10)=? THEN realized_pnl_dollars END),0) AS today
    FROM ${ORDERS} WHERE realized_pnl_dollars IS NOT NULL AND paper=?`).bind(iso(now).slice(0, 10), config.paper ? 1 : 0).first();
  const total = Number(row?.total || 0), today = Number(row?.today || 0);
  if (config.maxTotalLossDollars > 0 && total <= -config.maxTotalLossDollars) {
    return { halted: "TOTAL_LOSS_LIMIT", total, today, reason: `Total P/L ${total.toFixed(2)} reached the -$${config.maxTotalLossDollars} stop. Raise SPORTS_MAX_TOTAL_LOSS_DOLLARS to resume.` };
  }
  if (config.dailyLossLimitDollars > 0 && today <= -config.dailyLossLimitDollars) {
    return { halted: "DAILY_LOSS_LIMIT", total, today, reason: `Today's P/L ${today.toFixed(2)} reached the -$${config.dailyLossLimitDollars} daily limit. Resumes at 00:00 UTC.` };
  }
  return { halted: null, total, today };
}

// --- ladder: a loss moves the next trade one rung up, a win resets, a loss on the top rung also resets ---
export function nextLadderStep(ladder, last) {
  if (!last) return { step: 0, reason: "first ladder trade" };
  let step = Number.isInteger(last.ladder_step) ? last.ladder_step : Math.max(0, ladder.indexOf(Math.round(Number(last.contracts))));
  step = Math.min(step, ladder.length - 1);
  const result = last.market_result;
  if (!result) return { wait: true, reason: `waiting for the result of ${last.ticker}` };
  if (result === "void") return { step, reason: "previous market voided: same size again" };
  if (result === last.outcome_side) return { step: 0, reason: `previous trade (${ladder[step]}) won: back to ${ladder[0]}` };
  if (step + 1 >= ladder.length) return { step: 0, reason: `previous trade lost on the top rung (${ladder[step]}): back to ${ladder[0]}` };
  return { step: step + 1, reason: `previous trade (${ladder[step]}) lost: up to ${ladder[step + 1]}` };
}

// Quarter-Kelly stake for a binary contract bought at `ask` (+fee) that pays $1 with probability p.
// f* = (p - c) / (1 - c) with c = all-in cost. Returns dollars (0 = no edge), capped at `cap`.
export function kellyDollars(p, ask, { fraction = 0.25, bankroll = 1000, cap = 50, feeRate = 0.07 } = {}) {
  if (!(p > 0 && p < 1 && ask > 0 && ask < 1)) return 0;
  const c = ask + feePerContract(ask, 1, feeRate);
  if (c >= 1 || p <= c) return 0;
  const f = (p - c) / (1 - c);
  return Math.min(cap, fraction * f * bankroll);
}

export async function sizeNextTrade(env, config, signal) {
  if (!config.ladder.length && config.kellyActive && signal?.ask > 0 && signal?.probability > 0) {
    const unit = signal.ask + feePerContract(signal.ask, 1, config.feeRate);
    const cap = Math.min(config.betDollars, config.maxBetDollars);
    const dollars = kellyDollars(signal.probability, signal.ask, { fraction: config.kellyFraction, bankroll: config.kellyBankrollDollars, cap, feeRate: config.feeRate });
    const stake = Math.max(config.kellyMinDollars, dollars);
    return { contracts: Math.max(1, Math.floor(Math.min(stake, cap) / unit + 1e-9)), step: null,
      reason: `¼ Kelly: $${stake.toFixed(2)} (${(config.kellyFraction * 100).toFixed(0)}% of full Kelly on $${config.kellyBankrollDollars}, cap $${cap})` };
  }
  if (!config.ladder.length) {
    if (config.betDollars > 0 && signal?.ask > 0) {
      const unit = signal.ask + feePerContract(signal.ask, 1, config.feeRate);
      return { contracts: Math.max(1, Math.floor(Math.min(config.betDollars, config.maxBetDollars) / unit + 1e-9)), step: null, reason: `~$${config.betDollars} per bet` };
    }
    return { contracts: config.contracts, step: null, reason: "flat size" };
  }
  // sports games overlap, so the ladder waits for the previous filled trade to settle before stepping
  const last = await env.DB.prepare(`SELECT ticker,outcome_side,contracts,ladder_step,market_result FROM ${ORDERS}
    WHERE paper=? AND status IN ('FILLED','PARTIAL_FILL') AND COALESCE(fill_count,0)>0 ORDER BY created_at DESC LIMIT 1`).bind(config.paper ? 1 : 0).first();
  const next = nextLadderStep(config.ladder, last);
  if (next.wait) return { wait: true, reason: next.reason };
  return { contracts: config.ladder[next.step], step: next.step, reason: next.reason };
}

// --- settlement: real (or paper) P/L for filled orders, hypothetical P/L for skipped ones ---
export async function settleOrders(env, now = Date.now(), limit = 15) {
  const { results = [] } = await env.DB.prepare(`SELECT capture_id,ticker,outcome_side,fill_count,contracts,status,signal_price_dollars,
      average_fill_price_dollars,live_outcome_price_dollars,average_fee_paid_dollars,error,start_time,
      exit_contracts,exit_price_dollars,exit_fee_dollars,realized_pnl_dollars FROM ${ORDERS}
    WHERE market_result IS NULL AND status IN ('FILLED','PARTIAL_FILL','EXITED','SKIPPED','NO_FILL')
      AND (start_time IS NULL OR start_time<?)
    ORDER BY created_at ASC LIMIT ?`).bind(iso(now), limit).all();
  const settled = [];
  for (const order of results) {
    try {
      const market = await publicMarket(order.ticker);
      let result = String(market?.result || "").toLowerCase();
      // a tie settles every team market at a fixed value (e.g. $0.50) instead of yes/no
      const svRaw = market?.settlement_value_dollars ?? (market?.settlement_value !== undefined && market?.settlement_value !== null ? Number(market.settlement_value) / 100 : null);
      const settledStatus = ["finalized", "settled", "determined"].includes(String(market?.status));
      let yesValue = result === "yes" ? 1 : result === "no" ? 0 : null;
      if (yesValue === null && settledStatus && svRaw !== null && svRaw !== "" && Number.isFinite(Number(svRaw))) {
        yesValue = Number(svRaw);
        result = `split_${Math.round(yesValue * 100)}`;
      }
      if (yesValue === null) {
        if (["finalized", "settled", "determined"].includes(String(market?.status)) && Date.parse(market.close_time) < now - 864e5) {
          // void: stakes are refunded, so only money already made or lost by selling counts
          const sold = Number(order.exit_contracts || 0);
          const voidPnl = order.status === "EXITED" ? Number(order.realized_pnl_dollars)
            : Number(order.fill_count) > 0 ? Math.round((sold * (Number(order.exit_price_dollars || 0) - Number(order.average_fill_price_dollars || 0)) - Number(order.exit_fee_dollars || 0)) * 1e4) / 1e4 : null;
          await updateOrder(env, order.capture_id, { market_result: "void", settled_at: iso(), realized_pnl_dollars: voidPnl });
        }
        continue;
      }
      const payout = order.outcome_side === "yes" ? yesValue : 1 - yesValue;
      const filled = Number(order.fill_count || 0);
      if (filled > 0) {
        const price = Number(order.average_fill_price_dollars ?? order.live_outcome_price_dollars);
        const fee = Number(order.average_fee_paid_dollars || 0);
        const hold = Math.round(filled * (payout - price - fee) * 1e4) / 1e4; // what holding everything would have made
        if (order.status === "EXITED") {
          // P/L was booked when it was sold; record the hold result so exits can be judged against holding
          await updateOrder(env, order.capture_id, { market_result: result, hold_pnl_dollars: hold });
          settled.push({ ticker: order.ticker, result, pnl: Number(order.realized_pnl_dollars), hold, exited: true });
          continue;
        }
        const soldC = Number(order.exit_contracts || 0);
        const pnl = Math.round(((filled - soldC) * (payout - price - fee) + soldC * (Number(order.exit_price_dollars || 0) - price - fee)
          - Number(order.exit_fee_dollars || 0)) * 1e4) / 1e4;
        await updateOrder(env, order.capture_id, { market_result: result, settled_at: iso(), realized_pnl_dollars: pnl, hold_pnl_dollars: hold });
        settled.push({ ticker: order.ticker, result, pnl, hold });
      } else {
        const m = /LIVE_PRICE_EXCEEDS_LIMIT:([0-9.]+)>/.exec(String(order.error || ""));
        const price = Number(m ? m[1] : order.live_outcome_price_dollars ?? order.signal_price_dollars);
        const n = Number(order.contracts);
        const would = price > 0 && price < 1 && n > 0 ? Math.round((n * (payout - price) - feePerContract(price, n) * n) * 1e4) / 1e4 : null;
        await updateOrder(env, order.capture_id, { market_result: result, settled_at: iso(), would_pnl_dollars: would });
        settled.push({ ticker: order.ticker, result, would, skipped: true });
      }
    } catch (error) {
      settled.push({ ticker: order.ticker, error: clean(error.message) });
    }
  }
  return settled;
}

// --- optional phone alerts through ntfy.sh (NTFY_TOPIC secret) ---
export async function notify(env, title, message, priority = "default") {
  const topic = String(env.NTFY_TOPIC || "").trim();
  if (!topic) return false;
  try {
    const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: { Title: clean(title), Priority: priority, ...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}) },
      body: String(message).slice(0, 1000),
      signal: AbortSignal.timeout(5e3)
    });
    return response.ok;
  } catch {
    return false;
  }
}
