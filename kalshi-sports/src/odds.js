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

const isDraw = (name) => /^(draw|tie)$/i.test(String(name).trim());
// true when the Kalshi game has a draw/tie market (cricket Tests, soccer); NFL/NBA/NHL markets settle on the final
// result incl. overtime, so only two-way lines may price them
export const hasDrawMarket = (outcomeNames) => outcomeNames.some(isDraw);

// game: one Odds API event. Returns { probs: {name: p}, dispersion: {name: sd}, books, sharpBooks, newestUpdate }
// draw: true = use only three-way lines (with a Draw), false = only two-way lines, undefined = whichever kind most books quote.
// Some books quote hockey as a regulation-time three-way line; mixing it into a two-way market misprices every side.
export function consensus(game, config, now = Date.now(), { draw } = {}) {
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
  // group the books by the exact outcome set they quote, then keep one group
  const groups = new Map();
  for (const r of rows) {
    const key = Object.keys(r.probs).sort().join("|");
    if (draw === true && !Object.keys(r.probs).some(isDraw)) continue;
    if (draw === false && Object.keys(r.probs).some(isDraw)) continue;
    (groups.get(key) || groups.set(key, []).get(key)).push(r);
  }
  if (!groups.size) return null;
  const usable = [...groups.values()].sort((a, b) => b.reduce((x, r) => x + r.weight, 0) - a.reduce((x, r) => x + r.weight, 0))[0];
  const names = Object.keys(usable[0].probs);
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

// Spread the plan's credits evenly until the monthly reset so they never run out.
// Each refresh of one sport costs one credit per region. Returns helpers used by the scan.
export async function creditBudget(env, config, now = Date.now()) {
  await ensureOddsSchema(env);
  const row = await env.DB.prepare(`SELECT MIN(CAST(credits_remaining AS INTEGER)) AS left FROM sports_odds_cache
    WHERE credits_remaining IS NOT NULL AND fetched_at >= ?`).bind(new Date(now - 3 * 864e5).toISOString()).first();
  const remaining = row?.left === null || row?.left === undefined ? null : Number(row.left);
  const d = new Date(now);
  let reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), config.oddsResetDay);
  if (reset <= now) reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, config.oddsResetDay);
  const hoursLeft = Math.max(1, (reset - now) / 36e5);
  const regions = String(config.oddsRegions).split(",").filter(Boolean).length || 1;
  // unknown remaining (first call ever): allow the configured pace
  const perHour = remaining === null ? Infinity : Math.max(0, remaining - config.oddsCreditFloor) / hoursLeft / regions; // sport-refreshes per hour
  const MAX_USEFUL_REFRESH = 2 * 3600; // older than this, odds are too stale to trade on: fund fewer sports instead
  return {
    summary: { remaining, hoursUntilReset: Math.round(hoursLeft), sportRefreshesPerHour: Number.isFinite(perHour) ? Math.round(perHour * 100) / 100 : null },
    affordableSports: (n) => (perHour === Infinity ? n : Math.min(n, Math.floor((perHour * MAX_USEFUL_REFRESH) / 3600))),
    refreshSeconds: (k) => (perHour === Infinity || k === 0 ? config.oddsRefreshSeconds : Math.max(config.oddsRefreshSeconds, Math.ceil((3600 * k) / perHour)))
  };
}
