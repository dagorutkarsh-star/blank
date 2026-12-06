import { DatabaseSync } from "node:sqlite";

// Minimal Cloudflare D1 stand-in on node:sqlite
export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; }
  });
  return { prepare: (sql) => stmt(sql), _db: db };
}

export function decimal(p, vig = 0.04) { return +(1 / (p * (1 + vig))).toFixed(3); }

export function oddsGame({ home, away, pHome, start, books = ["pinnacle", "draftkings", "fanduel", "betmgm"], updated }) {
  return {
    id: `${away}@${home}`, commence_time: start, home_team: home, away_team: away,
    bookmakers: books.map((key) => ({ key, last_update: updated, markets: [{ key: "h2h", last_update: updated,
      outcomes: [{ name: home, price: decimal(pHome) }, { name: away, price: decimal(1 - pHome) }] }] }))
  };
}
