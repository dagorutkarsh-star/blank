// Map Kalshi game markets (one market per team, YES = that team wins) to sportsbook games.
// A wrong match is the worst failure a sports bot can have, so anything ambiguous is dropped.

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const ALIASES = {
  la: ["los", "angeles"], ny: ["new", "york"], sf: ["san", "francisco"], kc: ["kansas", "city"], tb: ["tampa", "bay"],
  gb: ["green", "bay"], ne: ["new", "england"], no: ["new", "orleans"], lv: ["las", "vegas"], okc: ["oklahoma", "city"],
  gs: ["golden", "state"], sa: ["san", "antonio"], nj: ["new", "jersey"], dc: ["washington"], saint: ["st"]
};
const DRAW_LABELS = new Set(["tie", "draw"]);

export function tokens(name) {
  const base = String(name || "").toLowerCase().replace(/&/g, " and ").replace(/[.'’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  return base ? base.split(" ").flatMap((t) => ALIASES[t] || [t]) : [];
}

// true when every word of the Kalshi label is in the team name. A trailing single letter
// ("New York G", "Los Angeles R") must be the first letter of the team's nickname (last word).
// "St." matches st / state / saint. A parenthetical qualifier ("Miami (FL)") only has to match
// when the sportsbook name has one too ("Miami (OH) RedHawks"); the game-level check still needs both teams.
export function labelMatchesTeam(label, team) {
  const raw = String(label || "");
  const soft = new Set(raw.includes("(") && !String(team).includes("(") ? tokens((raw.match(/\(([^)]*)\)/g) || []).join(" ")) : []);
  const l = tokens(raw).filter((w) => !soft.has(w)), t = tokens(team);
  if (!l.length || !t.length) return false;
  const nickname = t[t.length - 1];
  return l.every((word) =>
    word.length === 1 ? nickname.startsWith(word) : word === "st" ? t.some((x) => x === "st" || x === "state" || x === "saint") : t.includes(word));
}

export function outcomeForLabel(label, outcomeNames) {
  // -> the single sportsbook outcome name this label means, or null
  const words = tokens(label);
  if (words.length === 1 && DRAW_LABELS.has(words[0])) return outcomeNames.find((n) => DRAW_LABELS.has(n.toLowerCase())) || null;
  const hits = outcomeNames.filter((n) => !DRAW_LABELS.has(n.toLowerCase()) && labelMatchesTeam(label, n));
  return hits.length === 1 ? hits[0] : null;
}

// "KXNFLGAME-26DEC07KCBUF" -> Date.UTC(2026, 11, 7)
export function eventDateUtc(eventTicker) {
  const m = /-(\d{2})([A-Z]{3})(\d{2})/.exec(String(eventTicker || ""));
  if (!m || !(m[2] in MONTHS)) return NaN;
  return Date.UTC(2000 + Number(m[1]), MONTHS[m[2]], Number(m[3]));
}

function etDateUtc(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
}

// the h2h outcome names the books quote: the two teams, plus "Draw" in three-way sports (soccer)
export function gameOutcomeNames(game) {
  const names = new Set([game.home_team, game.away_team]);
  for (const book of game.bookmakers || []) {
    for (const market of book.markets || []) {
      if (market.key === "h2h") for (const o of market.outcomes || []) names.add(o.name);
    }
  }
  return [...names].filter(Boolean);
}

export const marketLabel =(m) => m.yes_sub_title || m.subtitle || "";

// kalshiMarkets: open markets of one series. games: Odds API events.
// -> [{ event, game, markets: [{ market, outcomeName }] }], plus a list of events that could not be matched.
export function matchEvents(kalshiMarkets, games) {
  const byEvent = new Map();
  for (const m of kalshiMarkets) {
    if (!m.event_ticker) continue;
    if (!byEvent.has(m.event_ticker)) byEvent.set(m.event_ticker, []);
    byEvent.get(m.event_ticker).push(m);
  }
  const matched = [], unmatched = [];
  for (const [event, markets] of byEvent) {
    const day = eventDateUtc(event);
    const candidates = [];
    for (const game of games) {
      const start = Date.parse(game.commence_time);
      if (Number.isFinite(day) && Math.abs(etDateUtc(start) - day) > 864e5) continue; // +-1 day of the ticker date
      const outcomeNames = gameOutcomeNames(game);
      const mapped = markets.map((market) => ({ market, outcomeName: outcomeForLabel(marketLabel(market), outcomeNames) }));
      if (mapped.some((x) => !x.outcomeName)) continue;
      if (new Set(mapped.map((x) => x.outcomeName)).size !== mapped.length) continue; // two markets -> same team
      candidates.push({ event, game, markets: mapped });
    }
    if (candidates.length === 1) matched.push(candidates[0]);
    else unmatched.push({ event, reason: candidates.length ? "AMBIGUOUS" : "NO_SPORTSBOOK_GAME", labels: markets.map(marketLabel) });
  }
  return { matched, unmatched };
}
