// Exits: take profit (active) + stop loss (learned), adapted from the BTC bot's exit lab.
//
// Every minute each open position is "marked": the live bid for our side (what we could sell at now) and, before the
// game starts, the sportsbook fair value of what we hold. The ACTIVE policy (take-profit rules + the stop-loss rule the
// lab has learned, if any) is checked on every mark and sells when it triggers.
//
// The LAB never trades. When a position settles, its minute-by-minute marks are replayed through every candidate
// stop-loss (and take-profit) rule, and each rule is scored on P/L per contract after the real sale cost (bid + taker
// fee) against the same trade under the active take-profit with no stop. A stop-loss is switched on only when it has
// beaten "no stop" over enough settled trades that the improvement is unlikely to be luck.
import { ORDERS, loadState, saveState, updateOrder } from "./db.js";
import { bookQuote, heldPosition, milestoneLive, sellHolding } from "./kalshi.js";
import { ensureInplaySchema, loadPregame } from "./inplay.js";
import { consensus, hasDrawMarket, oddsForSport } from "./odds.js";
import { clean, feePerContract, iso } from "./util.js";

// ---------- rules ----------
// value:m  sell when (pregame) the bid is m above sportsbook fair value: the market overpays for what we hold
// gain:s   sell when the bid has captured share s of the maximum possible gain (entry -> $1)
// lock:x   sell when the bid reaches x
// loss:f   stop: sell when the bid has fallen to entry * (1 - f)
// doubt:m  stop: sell when (pregame) fair value has fallen m below what we paid (news moved the line against us)
// trail:d  stop: sell when the bid falls d below its peak, once the peak is above entry
const TAKE_KINDS = new Set(["value", "gain", "lock"]);
const STOP_KINDS = new Set(["loss", "doubt", "trail"]);

export function parseRules(text) {
  return String(text || "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((part) => {
      const [kind, x] = part.split(":");
      return { kind, x: Number(x) };
    })
    .filter((r) => (TAKE_KINDS.has(r.kind) || STOP_KINDS.has(r.kind)) && Number.isFinite(r.x));
}

export const ruleId = (r) => `${r.kind}_${Math.round(r.x * 100)}`;

export function ruleLabel(r) {
  const c = Math.round(r.x * 100);
  return {
    value: `Take: bid ${c}c above fair value`,
    gain: `Take: ${c}% of max gain captured`,
    lock: `Take: bid reaches ${c}c`,
    loss: `Stop: bid down ${c}%`,
    doubt: `Stop: fair value ${c}c below entry`,
    trail: `Stop: trailing ${c}c from peak`
  }[r.kind] || ruleId(r);
}

const EPS = 1e-9; // prices are whole cents; keep 0.60 - 0.05 == 0.55

// obs: { bid, p (fair value of our side, NaN when unknown/in-game), entry, started }; mem keeps the peak bid
export function ruleTriggered(r, obs, mem) {
  const { bid, p, entry, started } = obs;
  if (!(bid > 0)) return false;
  mem.peak = Math.max(mem.peak || 0, bid);
  switch (r.kind) {
    case "value": return !started && Number.isFinite(p) && bid >= p + r.x - EPS;
    case "gain": return bid >= entry + r.x * (1 - entry) - EPS;
    case "lock": return bid >= r.x - EPS;
    case "loss": return bid <= entry * (1 - r.x) + EPS;
    case "doubt": return !started && Number.isFinite(p) && p <= entry - r.x + EPS;
    case "trail": return mem.peak > entry && bid <= mem.peak - r.x + EPS;
    default: return false;
  }
}

// policy: { take: [rules], stop: [rules] } -> the first rule that fires, or null
export function exitDecision(policy, obs, mem) {
  // update the peak first so trailing stops see this minute's high
  mem.peak = Math.max(mem.peak || 0, obs.bid > 0 ? obs.bid : 0);
  // a take-profit must actually take a profit: the sale (after its fee) has to beat what was paid (price + fee)
  const profitable = obs.bid - feePerContract(obs.bid, 100) > obs.entry + (Number.isFinite(obs.entryFee) ? obs.entryFee : 0.02) + EPS;
  if (profitable) for (const r of policy.take) if (ruleTriggered(r, obs, mem)) return { reason: ruleId(r), kind: "take" };
  for (const r of policy.stop) if (ruleTriggered(r, obs, mem)) return { reason: ruleId(r), kind: "stop" };
  return null;
}

// P/L per contract of a position replayed through a policy: sell at the first triggering mark (bid - taker fee), else hold.
export function replay(policy, marks, entry, entryFee, payout, startMs) {
  const mem = {};
  for (const m of marks) {
    const hit = exitDecision(policy, { bid: m.bid, p: m.p, entry, entryFee, started: Date.parse(m.ts) >= startMs }, mem);
    if (hit) return { pc: m.bid - entry - entryFee - feePerContract(m.bid, 1), exitAt: m.ts, exitBid: m.bid, reason: hit.reason };
  }
  return { pc: payout - entry - entryFee, exitAt: null };
}

// ---------- the exit lab ----------
const STOP_SEEDS = ["loss:0.25", "loss:0.4", "loss:0.6", "doubt:0.03", "doubt:0.06", "trail:0.15", "trail:0.25"];
const TAKE_SEEDS = ["value:0.02", "value:0.03", "value:0.05", "gain:0.5", "gain:0.7", "gain:0.85", "gain:0.95", "lock:0.93", "lock:0.97", "lock:0.98", "lock:0.99"];
const LAB_KEY = "exit_lab_v2"; // v2 adds take-profit learning; it re-scores every settled trade from its stored marks
const EXIT_TRADES = "sports_exit_trades_v2";
const GENERATE_EVERY = 25;
const MAX_CANDIDATES = 30;

function blankLab() {
  const c = {};
  for (const t of [...STOP_SEEDS, ...TAKE_SEEDS]) {
    const [r] = parseRules(t);
    c[ruleId(r)] = { rule: r, n: 0, sumDiff: 0, sumDiff2: 0, sumPc: 0, exits: 0, savedLosses: 0, cutWinners: 0, createdAt: "1970-01-01T00:00:00Z" };
  }
  return { candidates: c, baseline: { n: 0, sumPc: 0 }, trades: 0, sinceGen: 0, retired: [], activeStop: null, activeStopSince: null };
}

// Recency-weighted mean and standard error of a candidate's improvement. Each new trade decays the older weights
// (half-life config.labHalfLifeTrades), so the lab follows how rules work now, not months ago. Gating still uses raw n.
export const stats = (c) => {
  if (!(c.w > 0)) {
    const mean = c.n ? c.sumDiff / c.n : 0;
    const v = c.n > 1 ? Math.max((c.sumDiff2 - c.n * mean * mean) / (c.n - 1), 0) : Infinity;
    return { mean, se: Math.sqrt(v / Math.max(c.n, 1)) };
  }
  const mean = c.wDiff / c.w;
  const neff = c.w2 > 0 ? (c.w * c.w) / c.w2 : c.n; // effective number of trades after down-weighting old ones
  const v = neff > 1 ? Math.max(c.wDiff2 / c.w - mean * mean, 0) * (neff / (neff - 1)) : Infinity;
  return { mean, se: Math.sqrt(v / Math.max(neff, 1)), neff };
};
export function addWeighted(c, diff, halfLife) {
  if (c.w === undefined) { c.w = c.n; c.w2 = c.n; c.wDiff = c.sumDiff; c.wDiff2 = c.sumDiff2; } // labs saved before weighting
  const d = Math.pow(0.5, 1 / Math.max(halfLife, 1));
  c.w = c.w * d + 1; c.w2 = c.w2 * d * d + 1; c.wDiff = c.wDiff * d + diff; c.wDiff2 = c.wDiff2 * d + diff * diff;
}

// The stop with the best lower confidence bound on its improvement over "no stop"; null if none is convincingly better.
export function learnedStop(lab, config) {
  if (!lab) return null;
  let best = null, bestLow = 0;
  for (const c of Object.values(lab.candidates)) {
    if (!STOP_KINDS.has(c.rule.kind) || c.n < config.stopLearnMinTrades) continue;
    const { mean, se } = stats(c);
    const low = mean - config.stopLearnConfidence * se;
    if (low > bestLow) { bestLow = low; best = c.rule; }
  }
  return best;
}

// Take-profit, learned per kind (value / gain / lock): once a kind has candidates scored on enough settled trades, use the
// one that did best against holding to the end; if even the best of them lost money against holding, drop that kind.
// Kinds without enough evidence yet keep the starting rule. -> { rules, decided: { kind: "kept"|"retuned"|"dropped"|"starting" } }
export function learnedTake(lab, config) {
  const rules = [], decided = {};
  for (const kind of ["value", "gain", "lock"]) {
    const start = config.takeRules.find((r) => r.kind === kind);
    const scored = lab ? Object.values(lab.candidates).filter((c) => c.rule.kind === kind && c.n >= config.stopLearnMinTrades) : [];
    if (!scored.length) { if (start) { rules.push(start); decided[kind] = "starting"; } continue; }
    const best = scored.sort((a, b) => stats(b).mean - stats(a).mean)[0];
    if (stats(best).mean < 0) { decided[kind] = "dropped"; continue; }
    rules.push(best.rule);
    decided[kind] = start && ruleId(start) === ruleId(best.rule) ? "kept" : "retuned";
  }
  return { rules, decided };
}
const activeTake = (lab, config) => (config.takeMode === "learn" ? learnedTake(lab, config).rules : config.takeRules);

function mutate(rule) {
  const r2 = (v) => Math.round(v * 100) / 100;
  const k = rule.kind, x = rule.x;
  const bounds = { loss: [0.1, 0.9], doubt: [0.01, 0.2], trail: [0.05, 0.5], value: [0, 0.2], gain: [0.2, 0.95], lock: [0.8, 0.99] }[k];
  return [x * 0.75, x * 1.25].map((v) => ({ kind: k, x: r2(Math.min(bounds[1], Math.max(bounds[0], v))) }));
}

function evolve(lab, config) {
  const ranked = Object.values(lab.candidates).filter((c) => c.n >= config.stopLearnMinTrades).sort((a, b) => stats(b).mean - stats(a).mean);
  for (const parent of [...ranked.filter((c) => STOP_KINDS.has(c.rule.kind)).slice(0, 2), ...ranked.filter((c) => TAKE_KINDS.has(c.rule.kind)).slice(0, 1)]) {
    for (const rule of mutate(parent.rule)) {
      const id = ruleId(rule);
      if (lab.candidates[id] || lab.retired.includes(id)) continue;
      lab.candidates[id] = { rule, n: 0, sumDiff: 0, sumDiff2: 0, sumPc: 0, exits: 0, savedLosses: 0, cutWinners: 0, createdAt: iso(), parent: ruleId(parent.rule) };
      break;
    }
  }
  while (Object.keys(lab.candidates).length > MAX_CANDIDATES) {
    const worst = Object.entries(lab.candidates).filter(([, c]) => c.n >= config.stopLearnMinTrades).sort((a, b) => stats(a[1]).mean - stats(b[1]).mean)[0];
    if (!worst) break;
    lab.retired.push(worst[0]);
    delete lab.candidates[worst[0]];
  }
}

export async function ensureExitSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_marks (capture_id TEXT NOT NULL, ts TEXT NOT NULL, bid REAL, bid_size REAL, p REAL,
    PRIMARY KEY (capture_id, ts))`).run();
  const { results: cols = [] } = await env.DB.prepare(`PRAGMA table_info(sports_marks)`).all();
  const have = new Set(cols.map((c) => c.name));
  for (const [name, type] of [["game_status", "TEXT"], ["period", "TEXT"], ["lead", "REAL"], ["ask", "REAL"]]) {
    if (!have.has(name)) await env.DB.prepare(`ALTER TABLE sports_marks ADD COLUMN ${name} ${type}`).run();
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${EXIT_TRADES} (capture_id TEXT PRIMARY KEY, created_at TEXT, ticker TEXT, entry REAL,
    contracts REAL, result TEXT, marks INTEGER, hold_pc REAL, baseline_pc REAL, outcomes TEXT)`).run();
  await ensureInplaySchema(env);
}

export async function activePolicy(env, config) {
  const lab = config.stopMode === "learn" || config.takeMode === "learn" ? await loadState(env, LAB_KEY) : null;
  const take = activeTake(lab, config);
  if (config.stopMode === "learn") {
    const stop = learnedStop(lab, config);
    return { take, stop: stop ? [stop] : [], learned: true };
  }
  return { take, stop: config.stopRules, learned: false };
}

export async function runExitLab(env, config, limit = 20) {
  await ensureExitSchema(env);
  const lab = (await loadState(env, LAB_KEY)) || blankLab();
  const { results = [] } = await env.DB.prepare(`SELECT o.capture_id,o.created_at,o.ticker,o.outcome_side,o.fill_count,o.average_fill_price_dollars,
      o.average_fee_paid_dollars,o.market_result,o.start_time FROM ${ORDERS} o LEFT JOIN ${EXIT_TRADES} x ON x.capture_id=o.capture_id
    WHERE x.capture_id IS NULL AND o.market_result IN ('yes','no') AND COALESCE(o.fill_count,0)>0
    ORDER BY o.settled_at ASC LIMIT ?`).bind(limit).all();
  const take = activeTake(lab, config);
  const baselinePolicy = { take, stop: [] };
  for (const t of results) {
    const { results: marks = [] } = await env.DB.prepare(`SELECT ts,bid,p FROM sports_marks WHERE capture_id=? ORDER BY ts ASC`).bind(t.capture_id).all();
    const entry = Number(t.average_fill_price_dollars), entryFee = Number(t.average_fee_paid_dollars || 0);
    const payout = t.market_result === t.outcome_side ? 1 : 0;
    const startMs = Date.parse(t.start_time || t.created_at);
    const pts = marks.map((m) => ({ ts: m.ts, bid: Number(m.bid), p: m.p === null ? NaN : Number(m.p) }));
    const holdPc = payout - entry - entryFee;
    const base = replay(baselinePolicy, pts, entry, entryFee, payout, startMs);
    const outcomes = {};
    for (const [id, c] of Object.entries(lab.candidates)) {
      if (t.created_at < c.createdAt) continue; // new candidates are scored only on trades taken after they existed
      // a stop is tested on top of the active take-profit; a take rule is tested alone (no stop)
      const policy = STOP_KINDS.has(c.rule.kind) ? { take, stop: [c.rule] } : { take: [c.rule], stop: [] };
      const r = replay(policy, pts, entry, entryFee, payout, startMs);
      const diff = r.pc - (STOP_KINDS.has(c.rule.kind) ? base.pc : holdPc);
      addWeighted(c, diff, config.labHalfLifeTrades);
      c.n += 1; c.sumPc += r.pc; c.sumDiff += diff; c.sumDiff2 += diff * diff;
      if (r.exitAt && r.reason === id) { c.exits += 1; if (holdPc < 0) c.savedLosses += 1; else c.cutWinners += 1; }
      outcomes[id] = Math.round(r.pc * 1e4) / 1e4;
    }
    lab.baseline.n += 1; lab.baseline.sumPc += base.pc;
    lab.trades += 1; lab.sinceGen += 1;
    if (lab.sinceGen >= GENERATE_EVERY) { lab.sinceGen = 0; evolve(lab, config); }
    await env.DB.prepare(`INSERT OR IGNORE INTO ${EXIT_TRADES} (capture_id,created_at,ticker,entry,contracts,result,marks,hold_pc,baseline_pc,outcomes)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(t.capture_id, t.created_at, t.ticker, entry, Number(t.fill_count), t.market_result, pts.length,
      holdPc, base.pc, JSON.stringify(outcomes)).run();
  }
  const stop = learnedStop(lab, config);
  const stopId = stop ? ruleId(stop) : null;
  if (stopId !== lab.activeStop) { lab.activeStop = stopId; lab.activeStopSince = iso(); lab.changed = true; }
  if (results.length || lab.changed) { delete lab.changed; await saveState(env, LAB_KEY, lab); }
  return { processed: results.length, activeStop: stopId };
}

export async function exitLabReport(env, config) {
  const lab = await loadState(env, LAB_KEY);
  const policy = await activePolicy(env, config);
  const describe = (rules) => rules.map((r) => ({ id: ruleId(r), label: ruleLabel(r) }));
  const takeDecided = config.takeMode === "learn" ? learnedTake(lab, config).decided : null;
  if (!lab) return { active: { take: describe(policy.take), stop: describe(policy.stop), stopMode: config.stopMode, takeMode: config.takeMode, takeDecided }, trades: 0, needTradesToLearn: config.stopLearnMinTrades };
  const rows = Object.entries(lab.candidates).map(([id, c]) => {
    const { mean, se } = stats(c);
    return { id, label: ruleLabel(c.rule), type: STOP_KINDS.has(c.rule.kind) ? "stop" : "take", trades: c.n,
      perContract: c.n ? +(c.sumPc / c.n).toFixed(4) : null, vsBaseline: c.n ? +mean.toFixed(4) : null, se: Number.isFinite(se) ? +se.toFixed(4) : null,
      exits: c.exits, savedLosses: c.savedLosses, cutWinners: c.cutWinners, learning: c.n < config.stopLearnMinTrades };
  }).sort((a, b) => (b.vsBaseline ?? -9) - (a.vsBaseline ?? -9));
  return {
    active: { take: describe(policy.take), stop: describe(policy.stop), stopMode: config.stopMode, takeMode: config.takeMode, takeDecided },
    trades: lab.trades, baselinePerContract: lab.baseline.n ? +(lab.baseline.sumPc / lab.baseline.n).toFixed(4) : null,
    needTradesToLearn: config.stopLearnMinTrades, activeStopSince: lab.activeStopSince, candidates: rows, retired: lab.retired
  };
}

// ---------- marking & selling ----------
function sellable(quote, outcome, floor) {
  // our side's bids at or above `floor`: what an immediate sale would fill, and its average price
  const levels = (outcome === "yes" ? quote.yesLevels : quote.noLevels).filter(([p]) => p >= floor - 1e-9).sort((a, b) => b[0] - a[0]);
  let qty = 0, value = 0;
  for (const [p, q] of levels) { qty += q; value += p * q; }
  return { qty, vwap: qty ? value / qty : 0 };
}

async function fairForPosition(env, config, row, cache, now = Date.now()) {
  if (!row.sport_key || !row.odds_game_id || !row.backs) return NaN;
  try {
    cache[row.sport_key] ||= (await oddsForSport(env, config, row.sport_key, now, { cacheOnly: true })).games; // never spends credits
    const game = cache[row.sport_key].find((g) => g.id === row.odds_game_id);
    if (!game) return NaN;
    // backs holds Kalshi market codes; the pregame record maps them to sportsbook names (older rows hold the names)
    const key = `pre:${row.event_ticker}`;
    if (!(key in cache)) cache[key] = await loadPregame(env, row.event_ticker);
    const names = cache[key]?.names || {};
    // price it the way it was bought: two-way lines unless the Kalshi game has a draw market
    const fair = consensus(game, config, now, { draw: hasDrawMarket(Object.values(names)) });
    if (!fair) return NaN;
    return row.backs.split("|").reduce((a, code) => a + (fair.probs[names[code] ?? code] ?? NaN), 0);
  } catch {
    return NaN;
  }
}

// Kalshi live data for the game: status, and our team's lead when the bet backs one team (home/away known)
async function liveState(row, cache) {
  if (!row.milestone_id || !row.milestone_type) return null;
  try {
    if (!(row.milestone_id in cache)) cache[row.milestone_id] = await milestoneLive(row.milestone_type, row.milestone_id);
    const d = cache[row.milestone_id];
    if (!d) return null;
    const home = Number(d.home_points), away = Number(d.away_points);
    const lead = row.backs_home === 1 ? home - away : row.backs_home === 0 ? away - home : null;
    return { status: String(d.status || ""), period: d.period === undefined ? null : `${d.period_type || ""}${d.period}${d.period_remaining_time ? ` ${d.period_remaining_time}` : ""}`,
      lead: Number.isFinite(lead) ? lead : null };
  } catch {
    return null;
  }
}

// Mark every open position and sell the ones the active policy says to exit. Runs every minute, even when halted.
export async function monitorPositions(env, config, now = Date.now()) {
  await ensureExitSchema(env);
  const { results: rows = [] } = await env.DB.prepare(`SELECT * FROM ${ORDERS} WHERE paper=? AND market_result IS NULL
    AND status IN ('FILLED','PARTIAL_FILL','EXITED') AND COALESCE(fill_count,0)>0 ORDER BY created_at ASC LIMIT 40`)
    .bind(config.paper ? 1 : 0).all();
  if (!rows.length) return [];
  const policy = await activePolicy(env, config);
  const cache = {}, liveCache = {};
  const ts = iso(Math.floor(now / 6e4) * 6e4);
  const out = [];
  for (const row of rows) {
    try {
      const quote = await bookQuote(row.ticker);
      const outcome = row.outcome_side;
      const bid = outcome === "yes" ? quote.yesBid : quote.noBid;
      const bidSize = outcome === "yes" ? quote.yesBidSize : quote.noBidSize;
      const live = await liveState(row, liveCache);
      // Kalshi's game status wins over the clock (late starts, delays); fall back to the scheduled start
      const started = live?.status ? !["scheduled", "not_started", "pre", "created", "upcoming"].includes(live.status.toLowerCase()) : row.start_time ? now >= Date.parse(row.start_time) : true;
      const p = started ? NaN : await fairForPosition(env, config, row, cache, now);
      const ask = outcome === "yes" ? quote.yesAsk : quote.noAsk; // with the bid: the mid price, for closing-line value
      await env.DB.prepare(`INSERT OR IGNORE INTO sports_marks (capture_id,ts,bid,bid_size,p,game_status,period,lead,ask) VALUES (?,?,?,?,?,?,?,?,?)`)
        .bind(row.capture_id, ts, bid || null, bidSize || null, Number.isFinite(p) ? Math.round(p * 1e4) / 1e4 : null,
          live?.status || null, live?.period || null, live?.lead ?? null, ask > 0 && ask < 1 ? ask : null).run();
      const peak = Math.max(Number(row.peak_bid || 0), bid || 0);
      if (peak > Number(row.peak_bid || 0)) await updateOrder(env, row.capture_id, { peak_bid: peak });
      const held = Number(row.fill_count) - Number(row.exit_contracts || 0);
      if (!(config.exitsEnabled && bid > 0 && held >= 1 && row.status !== "EXITED")) continue; // exited: still marked, for the lab
      if (row.entry_mode === "inplay" && !config.inplayExits) continue; // in-play bets are held to settlement (selling early cost ~$94 in paper)
      const entry = Number(row.average_fill_price_dollars);
      const hit = exitDecision(policy, { bid, p, entry, entryFee: Number(row.average_fee_paid_dollars || 0), started }, { peak: Number(row.peak_bid || 0) });
      if (!hit) continue;
      out.push(await sellPosition(env, config, row, quote, hit));
    } catch (error) {
      out.push({ captureId: row.capture_id, error: clean(error.message) });
    }
  }
  return out;
}

async function sellPosition(env, config, row, quote, hit) {
  const outcome = row.outcome_side;
  const remaining = Math.floor(Number(row.fill_count) - Number(row.exit_contracts || 0) + 1e-9);
  const best = outcome === "yes" ? quote.yesBid : quote.noBid;
  const floor = Math.round((best - config.exitMaxSlippageCents / 100) * 100) / 100;
  const book = sellable(quote, outcome, floor);
  const want = Math.min(remaining, Math.floor(book.qty + 1e-9));
  if (want < 1) return { captureId: row.capture_id, status: "EXIT_NO_BIDS", reason: hit.reason };
  let sold = 0, price = 0, fee = 0;
  if (config.paper) {
    // walk the bids from the top for `want` contracts
    let left = want, value = 0;
    for (const [p, q] of (outcome === "yes" ? quote.yesLevels : quote.noLevels).filter(([p]) => p >= floor - 1e-9).sort((a, b) => b[0] - a[0])) {
      const take = Math.min(left, q); value += take * p; left -= take;
      if (left <= 0) break;
    }
    sold = want; price = value / want; fee = feePerContract(price, want, config.feeRate) * want;
  } else {
    // documented sell (action "sell", reduce_only), never more than Kalshi says we actually hold on that side
    const position = await heldPosition(config, row.ticker);
    const actual = outcome === "yes" ? Math.max(0, position) : Math.max(0, -position);
    const count = Math.min(want, Math.floor(actual + 1e-9));
    if (count < 1) return { captureId: row.capture_id, status: "EXIT_NOTHING_HELD", reason: hit.reason, position };
    ({ sold, price, fee } = await sellHolding(config, { ticker: row.ticker, outcome, count, floor }));
  }
  if (sold < 1) return { captureId: row.capture_id, status: "EXIT_NO_FILL", reason: hit.reason };
  const prevC = Number(row.exit_contracts || 0), prevP = Number(row.exit_price_dollars || 0), prevF = Number(row.exit_fee_dollars || 0);
  const exitC = prevC + sold;
  const exitP = (prevC * prevP + sold * price) / exitC;
  const exitF = prevF + fee;
  const entry = Number(row.average_fill_price_dollars), entryFee = Number(row.average_fee_paid_dollars || 0);
  const fully = exitC >= Number(row.fill_count) - 1e-9;
  const fields = { exit_contracts: exitC, exit_price_dollars: Math.round(exitP * 1e4) / 1e4, exit_fee_dollars: Math.round(exitF * 1e4) / 1e4,
    exit_reason: hit.reason, exited_at: iso() };
  if (fully) {
    fields.status = "EXITED";
    fields.realized_pnl_dollars = Math.round((exitC * (exitP - entry - entryFee) - exitF) * 1e4) / 1e4;
    fields.settled_at = iso();
  }
  await updateOrder(env, row.capture_id, fields);
  return { captureId: row.capture_id, status: fully ? "EXITED" : "PARTIAL_EXIT", sold, price: Math.round(price * 1e4) / 1e4, reason: hit.reason, kind: hit.kind,
    pnl: fields.realized_pnl_dollars, game: row.game };
}
