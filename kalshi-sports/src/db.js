import { iso } from "./util.js";

export const ORDERS = "sports_orders";

export async function ensureSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${ORDERS} (
    capture_id TEXT PRIMARY KEY,
    paper INTEGER NOT NULL,
    lane_id TEXT NOT NULL,
    event_ticker TEXT NOT NULL,
    ticker TEXT NOT NULL,
    game TEXT,
    team TEXT,
    backs TEXT,
    start_time TEXT,
    outcome_side TEXT NOT NULL CHECK (outcome_side IN ('yes','no')),
    book_side TEXT NOT NULL CHECK (book_side IN ('bid','ask')),
    signal_probability REAL NOT NULL,
    signal_edge REAL NOT NULL,
    signal_price_dollars REAL NOT NULL,
    books INTEGER,
    approved_price_dollars REAL,
    live_outcome_price_dollars REAL,
    contracts REAL NOT NULL,
    max_cost_dollars REAL,
    max_loss_dollars REAL,
    status TEXT NOT NULL,
    client_order_id TEXT,
    order_id TEXT,
    maker_order_id TEXT,
    maker_price_dollars REAL,
    maker_expires_at TEXT,
    maker_fill_count REAL,
    fill_count REAL,
    average_fill_price_dollars REAL,
    average_fee_paid_dollars REAL,
    ladder_step INTEGER,
    attempts INTEGER,
    error TEXT,
    market_result TEXT,
    realized_pnl_dollars REAL,
    would_pnl_dollars REAL,
    created_at TEXT NOT NULL,
    submitted_at TEXT,
    settled_at TEXT,
    updated_at TEXT NOT NULL
  )`).run();
  const { results: cols = [] } = await env.DB.prepare(`PRAGMA table_info(${ORDERS})`).all();
  const have = new Set(cols.map((c) => c.name));
  for (const [name, type] of [["backs", "TEXT"], ["max_loss_dollars", "REAL"], ["sport_key", "TEXT"], ["odds_game_id", "TEXT"],
    ["peak_bid", "REAL"], ["exit_contracts", "REAL"], ["exit_price_dollars", "REAL"], ["exit_fee_dollars", "REAL"], ["exit_reason", "TEXT"],
    ["exited_at", "TEXT"], ["hold_pnl_dollars", "REAL"], ["milestone_id", "TEXT"], ["milestone_type", "TEXT"], ["backs_home", "INTEGER"],
    ["fee_rate", "REAL"], ["entry_mode", "TEXT"]]) {
    if (!have.has(name)) await env.DB.prepare(`ALTER TABLE ${ORDERS} ADD COLUMN ${name} ${type}`).run();
  }
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sports_orders_event ON ${ORDERS}(event_ticker, paper)`).run();
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sports_orders_status ON ${ORDERS}(status, updated_at)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`).run();
}

export async function updateOrder(env, captureId, fields) {
  const entries = Object.entries(fields);
  if (!entries.length) return;
  await env.DB.prepare(`UPDATE ${ORDERS} SET ${entries.map(([k]) => `${k}=?`).join(",")},updated_at=? WHERE capture_id=?`)
    .bind(...entries.map(([, v]) => v), iso(), captureId).run();
}

export async function saveState(env, key, value) {
  await env.DB.prepare(`INSERT INTO sports_state (key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(key, JSON.stringify(value), iso()).run();
}

export async function loadState(env, key) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM sports_state WHERE key=?`).bind(key).first();
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}
