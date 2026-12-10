// Closing-line value: did the market move toward our bet after we placed it?
// For every filled bet: our side's mid price ~5 minutes after entry, and (pregame bets) the last mid before the start,
// each minus the price we paid. Consistently positive = we are getting in ahead of the market = real edge.
// Prices come from the per-minute position marks (bid/ask) and, for in-play games, the in-play observations.
import { marketCode } from "./inplay.js";
import { ORDERS } from "./db.js";

const MIN = 6e4;
export const CLV_STATE_KEY = "clv_summary_v1";

// our side's mid at a mark: (bid+ask)/2; bid alone (conservative) for marks recorded before asks were stored
export function markMid(m) {
  const bid = Number(m.bid), ask = Number(m.ask);
  if (bid > 0 && ask > 0 && ask < 1 && ask >= bid) return { mid: (bid + ask) / 2, src: "mid" };
  if (bid > 0) return { mid: bid, src: "bid" };
  return null;
}

// points: [{ ms, mid, src }] sorted by time
export function clvFor({ placedMs, price, startMs, mode, now = Date.now() }, points) {
  if (!(price > 0) || !Number.isFinite(placedMs)) return { clv5: null, clvClose: null };
  const after = points.find((p) => p.ms >= placedMs + 4 * MIN && p.ms <= placedMs + 15 * MIN);
  let close = null;
  if (mode !== "inplay" && Number.isFinite(startMs) && startMs > placedMs && startMs <= now) { // the line has closed
    for (const p of points) if (p.ms < startMs && p.ms >= placedMs) close = p; else if (p.ms >= startMs) break;
    if (close && close.ms < startMs - 30 * MIN) close = null; // nothing near the start
  }
  const c = (p) => (p ? Math.round((p.mid - price) * 1000) / 10 : null); // cents
  return { clv5: c(after), clv5Src: after?.src || null, clvClose: c(close), clvCloseSrc: close?.src || null };
}

export function summarize(values) {
  const v = values.filter((x) => Number.isFinite(x));
  const n = v.length;
  if (!n) return { n: 0, mean: null, se: null, positive: null, lower: null };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null;
  const se = sd === null ? null : sd / Math.sqrt(n);
  const r = (x) => (x === null ? null : Math.round(x * 100) / 100);
  return { n, mean: r(mean), se: r(se), positive: Math.round((v.filter((x) => x > 0).length / n) * 1000) / 1000,
    lower: se === null ? null : r(mean - 1.5 * se) };
}

// the number the Kelly gate looks at: the closing-line value where we have one, else the 5-minute value
export const bestClv = (r) => (Number.isFinite(r.clvClose) ? r.clvClose : r.clv5);

async function chunked(env, sql, keys, size = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += size) {
    const part = keys.slice(i, i + size);
    const { results = [] } = await env.DB.prepare(sql.replace("(?)", `(${part.map(() => "?").join(",")})`)).bind(...part).all().catch((e) => { console.log(`clv query failed: ${e.message}`); return { results: [] }; });
    out.push(...results);
  }
  return out;
}

// orders: rows with capture_id, event_ticker, ticker, outcome_side, entry_mode, average_fill_price_dollars,
// created_at/submitted_at, start_time, fill_count. Returns { [capture_id]: { clv5, clvClose, ... } }
export async function clvByOrder(env, orders) {
  const filled = orders.filter((o) => Number(o.fill_count || 0) > 0 && Number(o.average_fill_price_dollars) > 0);
  if (!filled.length) return {};
  // only the minutes CLV needs: the first 16 after the order, and the 31 before the start
  const marks = await chunked(env, `SELECT m.capture_id,m.ts,m.bid,m.ask FROM sports_marks m JOIN ${ORDERS} o ON o.capture_id=m.capture_id
    WHERE m.capture_id IN (?) AND (
      (m.ts >= strftime('%Y-%m-%dT%H:%M:00.000Z', o.created_at) AND m.ts <= strftime('%Y-%m-%dT%H:%M:%fZ', o.created_at, '+16 minutes'))
      OR (o.start_time IS NOT NULL AND m.ts >= strftime('%Y-%m-%dT%H:%M:%fZ', o.start_time, '-31 minutes') AND m.ts < strftime('%Y-%m-%dT%H:%M:%fZ', o.start_time)))
    ORDER BY m.ts ASC`, filled.map((o) => o.capture_id), 25);
  const events = [...new Set(filled.filter((o) => o.entry_mode === "inplay").map((o) => o.event_ticker))];
  const obs = events.length ? await chunked(env, `SELECT event_ticker,ts,code,mid,yes_bid,yes_ask FROM sports_inplay_obs WHERE event_ticker IN (?) ORDER BY ts ASC`, events, 20) : [];
  const marksBy = {}, obsBy = {};
  for (const m of marks) (marksBy[m.capture_id] ||= []).push(m);
  for (const o of obs) (obsBy[`${o.event_ticker}|${o.code}`] ||= []).push(o);
  const out = {};
  for (const o of filled) {
    const pts = new Map();
    // in-play observations first (true two-sided mid), then marks overwrite them where the mark has an ask
    const code = marketCode(o.event_ticker, o.ticker);
    for (const x of obsBy[`${o.event_ticker}|${code}`] || []) {
      const yes = Number(x.mid);
      if (!(yes > 0 && yes < 1)) continue;
      pts.set(Date.parse(x.ts), { mid: o.outcome_side === "no" ? 1 - yes : yes, src: "mid" });
    }
    for (const m of marksBy[o.capture_id] || []) {
      const v = markMid(m); if (!v) continue;
      const ms = Date.parse(m.ts);
      if (v.src === "bid" && pts.has(ms)) continue;
      pts.set(ms, v);
    }
    const points = [...pts.entries()].map(([ms, v]) => ({ ms, ...v })).sort((a, b) => a.ms - b.ms);
    out[o.capture_id] = clvFor({ placedMs: Date.parse(o.submitted_at || o.created_at), price: Number(o.average_fill_price_dollars),
      startMs: o.start_time ? Date.parse(o.start_time) : NaN, mode: o.entry_mode || "pregame" }, points);
  }
  return out;
}

// summary over history rows (each with clv5, clvClose, mode, sport)
export function clvSummary(rows, config = {}) {
  const has = rows.filter((r) => Number.isFinite(r.clv5) || Number.isFinite(r.clvClose));
  const group = (key) => {
    const g = {};
    for (const r of has) (g[r[key]] ||= []).push(r);
    return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, { after5: summarize(v.map((r) => r.clv5)), close: summarize(v.map((r) => r.clvClose)) }]));
  };
  const overall = summarize(has.map(bestClv));
  const minBets = config.kellyMinClvBets || 50;
  const beating = overall.n >= minBets && overall.lower > 0;
  return {
    after5: summarize(has.map((r) => r.clv5)), close: summarize(has.map((r) => r.clvClose)), overall,
    bySport: group("sport"), byMode: group("mode"),
    verdict: overall.n < minBets ? `collecting (${overall.n}/${minBets} bets)` : beating ? "beating the market" : overall.mean > 0 ? "positive but not yet significant" : "not beating the market",
    beating
  };
}
