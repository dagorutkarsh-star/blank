import { clamp, numberOr } from "./util.js";
import { parseRules } from "./exits.js";

export const LIVE_ACK = "I_UNDERSTAND_LIVE_KALSHI_ORDERS";

const LABELS = { americanfootball_nfl: "NFL", basketball_nba: "NBA", icehockey_nhl: "NHL", americanfootball_ncaaf: "NCAAF", basketball_ncaab: "NCAAB",
  baseball_mlb: "MLB", cricket_test_match: "Cricket Test", cricket_odi: "Cricket ODI", cricket_international_t20: "Cricket T20", cricket_ipl: "IPL",
  cricket_psl: "PSL", cricket_big_bash: "Big Bash", cricket_caribbean_premier_league: "CPL", cricket_the_hundred: "The Hundred" };

export function parseSportsMap(value) {
  // "americanfootball_nfl:KXNFLGAME,cricket_odi:KXODIMATCH|KXWODIMATCH" -> [{ oddsKey, series, label }]
  // (several Kalshi series can share one odds feed, which is fetched, and paid for, once)
  return String(value || "")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .flatMap((pair) => {
      const [oddsKey, seriesList] = pair.split(":").map((v) => (v || "").trim());
      return String(seriesList || "").split("|").map((s) => s.trim().toUpperCase()).filter(Boolean)
        .map((series) => ({ oddsKey, series, label: LABELS[oddsKey] || oddsKey }));
    })
    .filter((s) => s.oddsKey && s.series);
}

// "Women's ODI:KXWODIMATCH,Women's Test:KXWTESTMATCH" -> shown on the live dashboard only, never traded
export function parseDisplayOnly(value) {
  return String(value || "").split(",").map((p) => p.trim()).filter(Boolean).map((p) => {
    const i = p.lastIndexOf(":");
    return i > 0 ? { label: p.slice(0, i).trim(), series: p.slice(i + 1).trim().toUpperCase(), oddsKey: null } : { label: p.toUpperCase(), series: p.toUpperCase(), oddsKey: null };
  });
}

export function configFromEnv(env) {
  const sports = parseSportsMap(env.SPORTS_MAP || "americanfootball_nfl:KXNFLGAME,basketball_nba:KXNBAGAME,icehockey_nhl:KXNHLGAME");
  if (!sports.length) throw new Error("SPORTS_MAP has no valid <odds_key>:<KALSHI_SERIES> pairs");
  const paper = String(env.SPORTS_PAPER_MODE ?? "true").toLowerCase() !== "false";
  return {
    enabled: String(env.SPORTS_TRADING_ENABLED || "").toLowerCase() === "true",
    paper,
    acknowledged: env.SPORTS_LIVE_ACK === LIVE_ACK,
    keyId: String(env.KALSHI_LIVE_KEY_ID || "").trim(),
    privateKey: String(env.KALSHI_LIVE_PRIVATE_KEY || ""),
    oddsApiKey: String(env.ODDS_API_KEY || "").trim(),
    sports,
    displayOnly: parseDisplayOnly(env.LIVE_DISPLAY_ONLY_SERIES),

    // --- strategy gates (BTC live bot equivalents) ---
    minProbability: clamp(numberOr(env.SPORTS_MIN_PROBABILITY, 0.6), 0.5, 0.99),
    minEdge: clamp(numberOr(env.SPORTS_MIN_EDGE, 0.02), 0, 0.5),
    maxPriceCents: clamp(Math.floor(numberOr(env.SPORTS_MAX_PRICE_CENTS, 90)), 1, 99),
    maxSlippageCents: clamp(Math.floor(numberOr(env.SPORTS_MAX_SLIPPAGE_CENTS, 1)), 0, 20),
    // fair value minus ask above this = "too good to be true" (stale odds, bad team match, injury news): skip
    maxDisagreement: clamp(numberOr(env.SPORTS_MAX_DISAGREEMENT, 0.08), 0.01, 1),
    // subtracted from the consensus probability, the sports stand-in for btc-pulse's calibration correction
    probHaircut: clamp(numberOr(env.SPORTS_PROB_HAIRCUT, 0.005), 0, 0.1),
    // the sports stand-in for the BTC volatility-spike filter: books disagreeing = information in flux
    maxBookDispersion: clamp(numberOr(env.SPORTS_MAX_BOOK_DISPERSION, 0.03), 0.001, 0.5),
    minBooks: clamp(Math.floor(numberOr(env.SPORTS_MIN_BOOKS, 3)), 1, 50),
    sharpBooks: String(env.SPORTS_SHARP_BOOKS ?? "pinnacle,betfair_ex_eu,circasports,lowvig").split(",").map((v) => v.trim()).filter(Boolean),
    sharpWeight: clamp(numberOr(env.SPORTS_SHARP_WEIGHT, 3), 1, 20),
    // trading window, the stand-in for BTC's minute :10-:49 window: pregame only
    minMinutesToStart: clamp(numberOr(env.SPORTS_MIN_MINUTES_TO_START, 10), 1, 600),
    maxHoursToStart: clamp(numberOr(env.SPORTS_MAX_HOURS_TO_START, 8), 0.25, 168),
    feeRate: clamp(numberOr(env.SPORTS_FEE_RATE, 0.07), 0, 0.2), // taker rate; multiplied by each series' fee_multiplier
    maxStartMismatchMinutes: clamp(numberOr(env.SPORTS_MAX_START_MISMATCH_MINUTES, 45), 5, 1440),

    // --- sizing & risk ---
    // each bet costs about SPORTS_BET_DOLLARS (0 = use SPORTS_ORDER_CONTRACTS), and never more than SPORTS_MAX_BET_DOLLARS
    betDollars: clamp(numberOr(env.SPORTS_BET_DOLLARS, 50), 0, 1e6),
    maxBetDollars: clamp(numberOr(env.SPORTS_MAX_BET_DOLLARS, 50), 1, 1e6),
    contracts: Math.max(1, Math.floor(numberOr(env.SPORTS_ORDER_CONTRACTS, 5))),
    // several bets per game are allowed, all on the same outcome; the most a game can lose (cost + fees of all its bets)
    maxLossPerEventDollars: clamp(numberOr(env.SPORTS_MAX_LOSS_PER_EVENT_DOLLARS, 200), 1, 1e7),
    maxTradesPerEvent: clamp(Math.floor(numberOr(env.SPORTS_MAX_TRADES_PER_EVENT, 4)), 1, 50),
    eventCooldownSeconds: clamp(Math.floor(numberOr(env.SPORTS_EVENT_COOLDOWN_SECONDS, 600)), 0, 86400),
    ladder: String(env.SPORTS_LADDER || "").split(",").map((v) => Math.floor(Number(v.trim()))).filter((v) => Number.isFinite(v) && v >= 1),
    dailyMaxCostDollars: clamp(numberOr(env.SPORTS_DAILY_MAX_COST_DOLLARS, 1000), 1, 1e6),
    dailyLossLimitDollars: clamp(numberOr(env.SPORTS_DAILY_LOSS_LIMIT_DOLLARS, 500), 0, 1e6),
    maxTotalLossDollars: clamp(numberOr(env.SPORTS_MAX_TOTAL_LOSS_DOLLARS, 2000), 0, 1e7),
    cashReserveDollars: clamp(numberOr(env.SPORTS_CASH_RESERVE_DOLLARS, 5), 0, 1e6),
    maxOrdersPerRun: clamp(Math.floor(numberOr(env.SPORTS_MAX_ORDERS_PER_RUN, 3)), 1, 10),
    maxOpenPositions: clamp(Math.floor(numberOr(env.SPORTS_MAX_OPEN_POSITIONS, 40)), 1, 100),
    paperBankrollDollars: clamp(numberOr(env.SPORTS_PAPER_BANKROLL_DOLLARS, 5000), 1, 1e7),

    // --- exits: take profit (active) + stop loss (learned by the exit lab, or fixed rules) ---
    exitsEnabled: String(env.SPORTS_EXITS_ENABLED ?? "true").toLowerCase() !== "false",
    // "learn" (default): start from these rules, then the exit lab keeps, retunes or drops each kind of take-profit by how
    // it did against holding; or a fixed list like "value:0.03,gain:0.85,lock:0.98"
    takeMode: String(env.SPORTS_TAKE_PROFIT ?? "learn").trim().toLowerCase().startsWith("learn") ? "learn" : "fixed",
    takeRules: parseRules(String(env.SPORTS_TAKE_PROFIT ?? "learn").trim().toLowerCase().startsWith("learn")
      ? (String(env.SPORTS_TAKE_PROFIT ?? "").split(/learn:?/i)[1] || "value:0.03,gain:0.85,lock:0.98") : env.SPORTS_TAKE_PROFIT),
    stopMode: String(env.SPORTS_STOP_LOSS ?? "learn").trim().toLowerCase() === "learn" ? "learn" : "fixed",
    stopRules: String(env.SPORTS_STOP_LOSS ?? "learn").trim().toLowerCase() === "learn" ? [] : parseRules(env.SPORTS_STOP_LOSS),
    stopLearnMinTrades: clamp(Math.floor(numberOr(env.SPORTS_STOP_LEARN_MIN_TRADES, 40)), 5, 10000),
    stopLearnConfidence: clamp(numberOr(env.SPORTS_STOP_LEARN_CONFIDENCE, 1.5), 0, 5),
    exitMaxSlippageCents: clamp(Math.floor(numberOr(env.SPORTS_EXIT_MAX_SLIPPAGE_CENTS, 2)), 0, 20),

    // --- in-play (live match) trading with the score model (src/inplay.js) ---
    inplayEnabled: String(env.SPORTS_INPLAY_ENABLED ?? "true").toLowerCase() !== "false",
    // pregame (sportsbook-edge) bets; off = in-play only. The pregame scan still runs: it records the line the in-play model starts from
    pregameEnabled: String(env.SPORTS_PREGAME_ENABLED ?? "true").toLowerCase() !== "false",
    inplayBetDollars: clamp(numberOr(env.SPORTS_INPLAY_BET_DOLLARS, 25), 1, 1e6), // never above SPORTS_MAX_BET_DOLLARS
    inplayMinEdge: clamp(numberOr(env.SPORTS_INPLAY_MIN_EDGE, 0.06), 0.01, 0.5),
    // cricket's live fair value is the data feed's own probability, which has proved no better than Kalshi's: ask for more
    // in-play changes from the first 99 paper bets (Dec 2026): no cricket, hold to settlement, NBA/NFL model halfway to the market
    inplayCricketEnabled: String(env.SPORTS_INPLAY_CRICKET ?? "false").toLowerCase() === "true",
    inplayExits: String(env.SPORTS_INPLAY_EXITS ?? "false").toLowerCase() === "true", // false = hold in-play bets to settlement
    inplayMarginModelWeight: clamp(numberOr(env.SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL, 0.5), 0, 1), // 1 = model alone, 0 = market alone
    inplayMarginMaxPriceCents: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_PRICE_CENTS_NBA_NFL, 75)), 1, 99),
    inplayCricketMinEdge: clamp(numberOr(env.SPORTS_INPLAY_CRICKET_MIN_EDGE, 0.08), 0.01, 0.5),
    // live bets per game (on top of the overall per-game limit), and add-ons only while the market moves our way
    inplayMaxTradesPerEvent: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_TRADES_PER_EVENT, 2)), 1, 50),
    inplayMaxDisagreement: clamp(numberOr(env.SPORTS_INPLAY_MAX_DISAGREEMENT, 0.12), 0.02, 1),
    inplayMinProbability: clamp(numberOr(env.SPORTS_INPLAY_MIN_PROBABILITY, 0.55), 0.05, 0.99),
    inplayMinPriceCents: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MIN_PRICE_CENTS, 55)), 1, 99),
    inplayMaxPriceCents: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_PRICE_CENTS, 90)), 1, 99),
    inplayMaxSpreadCents: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_SPREAD_CENTS, 4)), 1, 50),
    inplayMaxMoveCents: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_MOVE_CENTS, 6)), 1, 100),
    inplayMinSecondsLeft: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MIN_SECONDS_LEFT, 240)), 0, 7200),
    inplayMaxGames: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_MAX_GAMES, 12)), 1, 50), // live-feed calls per minute
    inplayLabMinGames: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_LAB_MIN_GAMES, 20)), 1, 10000),
    inplayLabMinObs: clamp(Math.floor(numberOr(env.SPORTS_INPLAY_LAB_MIN_OBS, 600)), 2, 1e7),
    // recency: newer results count more in both learning labs (half-life in trades / days)
    labHalfLifeTrades: clamp(numberOr(env.SPORTS_LAB_HALF_LIFE_TRADES, 150), 5, 1e6),
    inplayLabHalfLifeDays: clamp(numberOr(env.SPORTS_INPLAY_LAB_HALF_LIFE_DAYS, 30), 1, 3650),
    // edge-based sizing: quarter Kelly, switched on ("auto") only once closing-line value shows we beat the market
    kellyMode: ["auto", "on", "off"].includes(String(env.SPORTS_KELLY || "auto").toLowerCase()) ? String(env.SPORTS_KELLY || "auto").toLowerCase() : "auto",
    kellyFraction: clamp(numberOr(env.SPORTS_KELLY_FRACTION, 0.25), 0.01, 1),
    kellyBankrollDollars: clamp(numberOr(env.SPORTS_KELLY_BANKROLL_DOLLARS, 1000), 10, 1e7),
    kellyMinDollars: clamp(numberOr(env.SPORTS_KELLY_MIN_DOLLARS, 5), 1, 1e6),
    kellyMinClvBets: clamp(Math.floor(numberOr(env.SPORTS_KELLY_MIN_CLV_BETS, 50)), 10, 1e6),

    // --- execution ---
    makerFirst: String(env.SPORTS_MAKER_FIRST ?? "true").toLowerCase() !== "false",
    makerWaitSeconds: clamp(Math.floor(numberOr(env.SPORTS_MAKER_WAIT_SECONDS, 240)), 30, 1800),
    makerImproveCents: clamp(Math.floor(numberOr(env.SPORTS_MAKER_IMPROVE_CENTS, 1)), 0, 5),
    minSecondsToClose: clamp(Math.floor(numberOr(env.SPORTS_MIN_SECONDS_TO_CLOSE, 120)), 15, 3600),

    // --- odds feed ---
    oddsRegions: String(env.ODDS_REGIONS || "us,eu"),
    oddsRefreshSeconds: clamp(Math.floor(numberOr(env.ODDS_REFRESH_SECONDS, 900)), 60, 86400),
    oddsResetDay: clamp(Math.floor(numberOr(env.ODDS_CREDITS_RESET_DAY, 1)), 1, 28),
    oddsCreditFloor: clamp(Math.floor(numberOr(env.ODDS_CREDIT_FLOOR, 15)), 0, 100000),
    oddsMaxAgeSeconds: clamp(Math.floor(numberOr(env.ODDS_MAX_AGE_SECONDS, 1200)), 60, 86400),
    alertMinContracts: Math.max(1, Math.floor(numberOr(env.SPORTS_ALERT_MIN_CONTRACTS, 1)))
  };
}

// Real orders only when every switch agrees; anything less runs as paper.
export function liveOrdersAllowed(config) {
  return config.enabled && !config.paper && config.acknowledged && Boolean(config.keyId && config.privateKey);
}
