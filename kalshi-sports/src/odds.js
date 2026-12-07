// Fair value for sports = de-vigged, sharp-weighted sportsbook consensus (The Odds API, v4).
// This replaces the BTC bot's lognormal model on the Coinbase price.
import { clean, fetchRetry, iso } from "./util.js";

const ODDS_ORIGIN = "https://api.the-odds-api.com/v4";

// Remove the bookmaker margin from one book's prices (decimal odds) by proportional normalisation.
export function devig(outcomes) {
  const implied = outcomes.map((o) => ({ name: o.name, q: 1 / Number(o.price) })).filter((o) => Number.isFinite(o.q) && o.q > 0 && o.q < 1);
  if (implied.length !== outcomes.length || implied.length < 2) return null;
  const total = implied.reduce((a, o) => a + o.q, 0);
  if (!(total > 0.95 && total < 1.25)) return null; // garbage or a suspended line
  return Object.fromEntries(implied.map((o) => [o.name, o.q / total]));
}

// game: one Odds API event. Returns { probs: {name: p}, dispersion: {name: sd}, books, sharpBooks, newestUpdate }
export function consensus(game, config, now = Date.now()) {
  const rows = [];
  for (const book of game.bookmakers || []) {
    const market = (book.markets || []).find((m) => m.key === "h2h");
    if (!market) continue;
    const updated = Date.parse(market.last_update || book.last_update || "");
    if (!(updated > 0) || now - updated > config.oddsMaxAgeSeconds * 1e3) continue; // stale line
    const probs = devig(market.outcomes || []);
    if (!probs) continue;
    rows.push({ key: book.key, probs, updated, weight: config.sharpBooks.includes(book.key) ? config.sharpWeight : 1 });
  }
  if (!rows.length) return null;
  const names = Object.keys(rows[0].probs);
  const usable = rows.filter((r) => Object.keys(r.probs).length === names.length && names.every((n) => n in r.probs));
  const weightSum = usable.reduce((a, r) => a + r.weight, 0);
  const probs = {}, dispersion = {};
  for (const name of names) {
    const mean = usable.reduce((a, r) => a + r.weight * r.probs[name], 0) / weightSum;
    probs[name] = mean;
    // unweighted spread across books: the "volatility" gate
    const plain = usable.reduce((a, r) => a + r.probs[name], 0) / usable.length;
    dispersion[name] = usable.length > 1 ? Math.sqrt(usable.reduce((a, r) => a + (r.probs[name] - plain) ** 2, 0) / (usable.length - 1)) : 0;
  }
  return {
    probs,
    dispersion,
    books: usable.length,
    sharpBooks: usable.filter((r) => r.weight > 1).map((r) => r.key),
    newestUpdate: Math.max(...usable.map((r) => r.updated))
  };
}

async function ensureOddsSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sports_odds_cache (
    sport_key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, body TEXT NOT NULL, credits_remaining TEXT, error TEXT
  )`).run();
}

// Cached fetch: at most one Odds API call per sport per ODDS_REFRESH_SECONDS (each call costs credits).
export async function oddsForSport(env, config, sportKey, now = Date.now(), { cacheOnly = false } = {}) {
  await ensureOddsSchema(env);
  const cached = await env.DB.prepare(`SELECT fetched_at, body FROM sports_odds_cache WHERE sport_key=?`).bind(sportKey).first();
  if (cacheOnly) return { games: cached ? JSON.parse(cached.body) : [], fetchedAt: cached?.fetched_at || null, cached: true };
  if (cached && now - Date.parse(cached.fetched_at) < config.oddsRefreshSeconds * 1e3) {
    return { games: JSON.parse(cached.body), fetchedAt: cached.fetched_at, cached: true };
  }
  if (!config.oddsApiKey) throw new Error("ODDS_API_KEY is not set");
  const url = `${ODDS_ORIGIN}/sports/${encodeURIComponent(sportKey)}/odds?apiKey=${encodeURIComponent(config.oddsApiKey)}` +
    `&regions=${encodeURIComponent(config.oddsRegions)}&markets=h2h&oddsFormat=decimal&dateFormat=iso`;
  const response = await fetchRetry(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(1e4) }, 2);
  if (!response.ok) {
    const message = clean(await response.text());
    await env.DB.prepare(`INSERT INTO sports_odds_cache (sport_key,fetched_at,body,error) VALUES (?,?,?,?)
      ON CONFLICT(sport_key) DO UPDATE SET error=excluded.error`).bind(sportKey, iso(0), "[]", message).run();
    throw new Error(`ODDS_HTTP_${response.status}:${message.slice(0, 120)}`);
  }
  const games = await response.json();
  // keep only what the strategy reads, so the cache row stays small
  const slim = games.map((g) => ({
    id: g.id, commence_time: g.commence_time, home_team: g.home_team, away_team: g.away_team,
    bookmakers: (g.bookmakers || []).map((b) => ({
      key: b.key, last_update: b.last_update,
      markets: (b.markets || []).filter((m) => m.key === "h2h").map((m) => ({ key: m.key, last_update: m.last_update, outcomes: m.outcomes }))
    }))
  }));
  const fetchedAt = iso(now);
  await env.DB.prepare(`INSERT INTO sports_odds_cache (sport_key,fetched_at,body,credits_remaining,error) VALUES (?,?,?,?,NULL)
    ON CONFLICT(sport_key) DO UPDATE SET fetched_at=excluded.fetched_at, body=excluded.body, credits_remaining=excluded.credits_remaining, error=NULL`)
    .bind(sportKey, fetchedAt, JSON.stringify(slim), response.headers.get("x-requests-remaining")).run();
  return { games: slim, fetchedAt, cached: false };
}
