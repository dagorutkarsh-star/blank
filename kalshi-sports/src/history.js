// Betting history: every order the bot placed in the current mode (paper or live), with how each bet ended
// (won / lost / sold early / tie / void / open / not filled), its P/L and the running total, plus summaries.
import { ORDERS } from "./db.js";
import { clvByOrder, clvSummary } from "./clv.js";

const r2 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const FILLED = new Set(["FILLED", "PARTIAL_FILL", "EXITED"]);

export function outcomeOf(row) {
  const filled = Number(row.fill_count || 0) > 0;
  if (!filled || !FILLED.has(row.status)) return ["RESTING", "SUBMITTING", "PROCESSING", "CLAIMED"].includes(row.status) ? "PENDING" : "NOT_FILLED";
  if (row.status === "EXITED") return "SOLD";
  const res = String(row.market_result || "");
  if (!res) return "OPEN";
  if (res === "void") return "VOID";
  if (res.startsWith("split_")) return "TIE";
  return Number(row.realized_pnl_dollars) > 0 ? "WON" : "LOST";
}

function blank() { return { bets: 0, settled: 0, won: 0, lost: 0, sold: 0, tie: 0, void: 0, open: 0, staked: 0, pnl: 0 }; }
function add(s, o, row) {
  s.bets += 1;
  s.staked += Number(row.cost || 0);
  if (o === "OPEN") { s.open += 1; return; }
  s.settled += 1;
  s.pnl += Number(row.pnl || 0);
  if (o === "WON") s.won += 1; else if (o === "LOST") s.lost += 1; else if (o === "SOLD") { s.sold += 1; if (row.pnl > 0) s.won += 1; else if (row.pnl < 0) s.lost += 1; }
  else if (o === "TIE") s.tie += 1; else if (o === "VOID") s.void += 1;
}
function finish(s) {
  return { ...s, staked: r2(s.staked), pnl: r2(s.pnl), winRate: s.won + s.lost ? Math.round((s.won / (s.won + s.lost)) * 1000) / 1000 : null,
    roi: s.staked > 0 && s.settled ? Math.round((s.pnl / s.staked) * 1000) / 1000 : null };
}

export async function historyReport(env, config) {
  const labels = Object.fromEntries(config.sports.map((s) => [s.series, s.label]));
  const { results = [] } = await env.DB.prepare(`SELECT capture_id,created_at,submitted_at,settled_at,exited_at,lane_id,sport_key,event_ticker,ticker,game,team,
      outcome_side,entry_mode,contracts,fill_count,average_fill_price_dollars,average_fee_paid_dollars,max_loss_dollars,signal_probability,signal_edge,
      status,error,exit_contracts,exit_price_dollars,exit_reason,market_result,realized_pnl_dollars,hold_pnl_dollars,start_time
    FROM ${ORDERS} WHERE paper=? ORDER BY created_at ASC LIMIT 5000`).bind(config.paper ? 1 : 0).all();
  const clv = await clvByOrder(env, results).catch(() => ({}));
  const total = blank(), bySport = {}, byMode = {};
  let running = 0, peak = 0, drawdown = 0, streak = 0, bestStreak = 0, worstStreak = 0;
  const rows = results.map((o) => {
    const outcome = outcomeOf(o);
    const filled = Number(o.fill_count || 0);
    const price = Number(o.average_fill_price_dollars || 0), fee = Number(o.average_fee_paid_dollars || 0);
    const row = {
      id: o.capture_id, placed: o.created_at, settled: o.settled_at || o.exited_at || null, start: o.start_time,
      sport: labels[o.lane_id] || o.sport_key || o.lane_id, game: o.game, ticker: o.ticker,
      bet: `${String(o.outcome_side).toUpperCase()} ${o.team || ""}`.trim(), mode: o.entry_mode || "pregame",
      contracts: filled || Number(o.contracts || 0), price: filled ? price : null, cost: filled ? r2(filled * (price + fee)) : null,
      fairP: o.signal_probability, edge: o.signal_edge, outcome,
      exit: o.exit_contracts ? { contracts: Number(o.exit_contracts), price: Number(o.exit_price_dollars), reason: o.exit_reason } : null,
      marketResult: o.market_result || null,
      pnl: ["OPEN", "NOT_FILLED", "PENDING"].includes(outcome) ? null : r2(o.realized_pnl_dollars),
      holdPnl: outcome === "SOLD" ? r2(o.hold_pnl_dollars) : null,
      note: outcome === "NOT_FILLED" ? o.error || o.status : null, cumulative: null,
      clv5: clv[o.capture_id]?.clv5 ?? null, clvClose: clv[o.capture_id]?.clvClose ?? null,
      clvSrc: clv[o.capture_id]?.clvCloseSrc || clv[o.capture_id]?.clv5Src || null
    };
    if (!["NOT_FILLED", "PENDING"].includes(outcome)) {
      add(total, outcome, row);
      add((bySport[row.sport] ||= blank()), outcome, row);
      add((byMode[row.mode] ||= blank()), outcome, row);
    }
    return row;
  });
  // running P/L in the order bets were closed out (settled or sold)
  for (const row of [...rows].filter((r) => r.pnl !== null).sort((a, b) => String(a.settled || a.placed).localeCompare(String(b.settled || b.placed)))) {
    running += row.pnl;
    row.cumulative = r2(running);
    peak = Math.max(peak, running);
    drawdown = Math.max(drawdown, peak - running);
    if (row.pnl > 0) streak = streak > 0 ? streak + 1 : 1; else if (row.pnl < 0) streak = streak < 0 ? streak - 1 : -1;
    bestStreak = Math.max(bestStreak, streak); worstStreak = Math.min(worstStreak, streak);
  }
  const closed = rows.filter((r) => r.pnl !== null);
  return {
    mode: config.paper ? "PAPER" : "LIVE",
    summary: { ...finish(total), notFilled: rows.filter((r) => r.outcome === "NOT_FILLED").length, maxDrawdown: r2(drawdown),
      bestWin: closed.length ? r2(Math.max(...closed.map((r) => r.pnl))) : null, worstLoss: closed.length ? r2(Math.min(...closed.map((r) => r.pnl))) : null,
      longestWinStreak: bestStreak, longestLossStreak: -worstStreak },
    bySport: Object.fromEntries(Object.entries(bySport).map(([k, v]) => [k, finish(v)])),
    byMode: Object.fromEntries(Object.entries(byMode).map(([k, v]) => [k, finish(v)])),
    kellyMinBets: config.kellyMinClvBets, kellyMode: config.kellyMode,
    clv: clvSummary(rows.filter((r) => !["NOT_FILLED", "PENDING"].includes(r.outcome)), config),
    rows: rows.reverse() // newest first
  };
}
