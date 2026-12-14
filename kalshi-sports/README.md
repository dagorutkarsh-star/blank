# kalshi-sports-auto

The **BTC Pulse live strategy** (`btc-pulse-live-auto`), ported to **Kalshi sports game-winner markets**.
It runs as a Cloudflare Worker with a D1 database and a cron job every minute, the same setup as the BTC bot.

**It starts in PAPER mode.** It reads real Kalshi order books and real sportsbook odds, but its fills are simulated. It sends no orders until you switch every live setting on (see [Going live](#going-live)).

## How the strategy maps over

| BTC live bot | Sports bot |
|---|---|
| Fair value = lognormal model on the Coinbase price, 300-min σ + btc-pulse calibration | Fair value = **de-vigged sportsbook consensus**: each book's margin removed, sharp books (Pinnacle, Betfair, Circa, LowVig) weighted 3× |
| Calibration correction | `SPORTS_PROB_HAIRCUT` (default 0.5¢) subtracted from fair value |
| `p ≥ 0.60`, `ask ≤ 90¢`, `edge after fee ≥ 2¢` | Same gates (`SPORTS_MIN_PROBABILITY`, `SPORTS_MAX_PRICE_CENTS`, `SPORTS_MIN_EDGE`) |
| Max disagreement 10¢ ("too good to be true") | `SPORTS_MAX_DISAGREEMENT` 8¢. A bigger gap usually means stale odds, breaking news or a bad team match |
| Volatility-spike filter (30-min σ / 300-min σ) | **Book-dispersion filter**: skip when books disagree (std > 3¢) or fewer than 3 fresh books |
| Trade window: minute :10–:49 of the hour | Pregame window: 8 h to 10 min before the start |
| One trade per hour (event) | **Several bets per game, all backing the same outcome.** YES on Buffalo and NO on Kansas City both mean "Buffalo wins", so they can be combined. YES on Kansas City after betting Buffalo is refused. At most 4 bets per game, 10 min apart |
| Maker-first post-only bid, then IOC at the ask, capped by the approved price and checked against depth | Same, plus it won't chase at the ask once the game is about to start |
| Ladder sizing, daily cost cap, cash reserve, daily and total loss stops | **Each bet is about $50 and never more** (worst-case price + fee). **A game can never lose more than $200** across all its bets. The daily cap, cash reserve and loss stops work the same. Ladder is off |
| Skipped trades get a hypothetical P/L | Same (`would_pnl_dollars`) |
| Exit lab (shadow only: replays trades through stop / take / trail rules) | **Take profit is active** and **stop loss is learned**. See [Exits](#exits) |

Each minute the bot does this:
1. Gets odds for each sport. The result is cached for `ODDS_REFRESH_SECONDS`, because each call costs Odds API credits.
2. Lists that sport's open Kalshi markets.
3. Matches each Kalshi game to a sportsbook game. The team labels ("New York R", "Boise St.", "Miami (FL)") must map to exactly one team, and the game date must be within one day of the ticker date. Anything ambiguous is dropped.
4. Reads the order books of games inside the trade window.
5. Applies the gates above and keeps the best side (YES or NO) of each game.
6. Executes, best edge first, up to `SPORTS_MAX_ORDERS_PER_RUN` trades.

After each run it settles finished games.

## Exits

Each minute, every open position is **marked**. The bot records the bid it could sell at right now and, before the game, the sportsbook fair value of what it holds.

**Take profit (active)** sells as soon as any of these rules fires (`SPORTS_TAKE_PROFIT`):
- `value:0.03`: before the game, the bid is 3¢ or more above sportsbook fair value. The market is overpaying for what you hold, so you sell and keep the gain. This is "the odds are great".
- `gain:0.7`: the bid has captured 70% of the maximum possible gain. Bought at 60¢, it sells at 88¢.
- `lock:0.96`: the bid reaches 96¢.

**Stop loss (learned).** With `SPORTS_STOP_LOSS="learn"` no stop is used at first. The exit lab never trades. When a position settles, the lab replays its minute-by-minute marks through each candidate stop:
- `loss:f`: the bid has fallen by fraction f
- `doubt:m`: before the game, the books' fair value has dropped m below the entry price
- `trail:d`: the bid is d below its peak

Each candidate is combined with the active take-profit and compared with the same trade without a stop, after the real sale cost (bid + taker fee). A stop is **switched on automatically only once its improvement is convincing**: at least 40 settled trades, and a lower confidence bound (mean − 1.5 × standard error) above zero. Every 25 trades the lab also tries variants of its best rules. Rules that only start existing are scored only on trades taken after they were added. To force fixed stops instead, set e.g. `SPORTS_STOP_LOSS="loss:0.4,doubt:0.05"`.

Rules that use fair value only apply **before the game starts**. Once a game is live, a 15-minute odds cache is too slow, so only price rules are used.

Sold bets still count toward the game: the same side only, the 4-bet limit, and any realized loss toward the $200 cap. Sold positions keep being marked until settlement, so the lab can compare "sold" with "held". `/status` shows `exits_vs_holding`.

Check what the lab has learned: `GET /exits`, which lists the active rules and every candidate's trades, P/L per contract, improvement vs. baseline, losses saved and winners cut short.

## In-play (live match) trading — score model

Pregame bets stop 10 minutes before the start. During the game a separate in-play strategy (`src/inplay.js`) runs every minute:

- **Fair value from the score.** Kalshi's own live feed (milestones → `live_data`) gives the score, period and clock.
  - NFL/NBA: random-walk margin model (Stern): `P(win) = Φ(lead / (σ·√t) + Φ⁻¹(p_pre)·√t)`, where `t` is the share of the game left, σ = 13.5 for NFL and 12 for NBA.
  - NHL: Poisson goals model. Team strengths are fitted to the pregame line, and a tie goes to OT/shootout, which is closer to a coin flip.
  - Cricket: the feed's own live win probability (with the draw for Tests).
- **Pregame anchor.** `p_pre` is the sportsbook consensus saved at the last pregame scan, or Kalshi's own pregame price when no odds were fetched (no Odds API credits are used in-play).
- **Entry rules.** All of these must hold:
  - the model beats the ask by ≥ 6¢ after fees, and by no more than 20¢ (bigger gaps usually mean bad data)
  - the model gives the side ≥ 55%, the price is 10–90¢ and the spread ≤ 4¢
  - the same disagreement showed the minute before with the **same score**, and the market moved ≤ 6¢ in that minute. This stops the bot betting on a score the feed hasn't caught up with yet.
  - ≥ 4 minutes left; no overtime; no reviews, pending tries or stale or delayed feeds.
- **Same money rules.** About $25 per in-play bet (`SPORTS_INPLAY_BET_DOLLARS`, never over $50). In-play bets share the $200-per-game cap, the 4-bets-per-game limit, the cooldown and the **same-side rule** with pregame bets: an in-play bet can never oppose a pregame one. Bets are keyed by Kalshi market code (`BUF`, `KC`…).
- **Exits.** In-play bets use the same take-profit and learned stop-loss as pregame bets.
- **Model lab.** Every live minute is stored (`sports_inplay_obs`).
  - After games settle, the lab scores the model against Kalshi's own price (Brier score).
  - It also tunes one scale per sport (how much the lead counts) by log-loss.
  - **Real-money in-play bets stay off** until a sport has ≥ 20 settled games and ≥ 600 minutes, with the model scoring better than the market. Paper mode trades from day one, so it can learn.
- `GET /inplay` (admin token) shows how the model prices the games that are live right now. The dashboard has an "In-play model" panel.

Honest caveat: in-play markets are fast and efficient. A model that sees the score but not possession, injuries or momentum will often be *less* informed than the price. That is why the gates are strict, bets are smaller, and the lab must prove an edge before any real money.

## Cricket: international and big leagues only

Kalshi lists far more cricket than is worth betting on, often mixed into the same series as the big matches. `src/cricket.js` checks each game by its teams:

- **Traded:** matches between two of the 12 ICC full members (senior national teams: India, Australia, England, South Africa, New Zealand, Pakistan, Sri Lanka, West Indies, Bangladesh, Afghanistan, Zimbabwe, Ireland) in Tests, ODIs and T20Is. Also the big leagues: IPL, PSL, The Hundred and CPL (whole series), plus BBL, SA20, ILT20 and MLC (both teams from the same league's team list, since Kalshi puts them in its general T20 series).
- **Not traded (watch only):** associate nations, "A" sides, Lions, Invitation XIs, domestic first-class, T10s and small T20 leagues.

## What came from kalshi-cli

[austron24/kalshi-cli](https://github.com/austron24/kalshi-cli) ships Kalshi's OpenAPI spec (v3.3.0). Checking the bot against that spec, and against live data, led to these changes:

- **Selling uses the documented order.** Live sells are `POST /portfolio/orders` with `action: "sell"` on the side held, `reduce_only` (it can never open the opposite position), IOC, and a floor 2¢ under the best bid. Before each sale the bot asks Kalshi how many contracts are actually held (`/portfolio/positions`) and never sells more. The sale price is taken from the real fills (`/portfolio/fills?order_id=`).
- **Fees come from the series.** `GET /series/{ticker}` gives `fee_type` and `fee_multiplier`. Sports series are `quadratic_with_maker_fees`, which means **resting (maker) orders pay a fee too**, unlike the BTC bot's assumption. The taker formula is multiplied by `fee_multiplier`. Series with any other fee structure are skipped.
- **Kalshi milestones** (`/milestones`, `/live_data`, no Odds API credits used):
  - Each match is cross-checked against Kalshi's official start time. If it is more than 45 min away from the sportsbook start time, the game is skipped as a likely wrong match.
  - "Has the game started" comes from Kalshi's live status instead of the clock, which handles delays and late starts.
  - Every mark records the game status, the period and the backed team's lead. That data is there for score-aware stop rules later.

## Setup

```bash
cd kalshi-sports
npm install -g wrangler
wrangler d1 create kalshi-sports-auto          # paste the id into wrangler.toml
wrangler secret put ODDS_API_KEY               # https://the-odds-api.com
wrangler secret put ADMIN_TOKEN                # any long random string
wrangler deploy
```

Dashboard: `https://kalshi-sports-auto.<you>.workers.dev/dashboard` (enter the ADMIN_TOKEN once; it is kept in that browser).

The dashboard has a **Live Kalshi markets** table that refreshes every 10 s. It lists every open game in the configured series for the next 8 days, with:
- live bid and ask with their sizes, the last trade and the change on the day
- 24h volume and open interest
- the sportsbook fair value, read from cached odds so it never spends Odds API credits, and the best edge available right now
- the live score and clock (from Kalshi milestones) for games in progress
- the bot's own bets on each game

With `KALSHI_LIVE_KEY_ID` and `KALSHI_LIVE_PRIVATE_KEY` set, it also shows your **live Kalshi account**: cash, positions and resting orders. This is read-only, and paper mode still places no orders. The data is served by `GET /live` (bearer token).

Or check the JSON directly:

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://kalshi-sports-auto.<you>.workers.dev/scan     # what qualifies right now
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://kalshi-sports-auto.<you>.workers.dev/status   # paper/live P&L, last run, recent trades
```

**Odds API budget:** odds are fetched for a sport only while one of its Kalshi games is within ~9 h of the start (judged from `expected_expiration_time`, no extra calls). Open bets are valued from cached odds only. With `ODDS_REGIONS=eu` (1 credit per refresh, and that region includes Pinnacle and Betfair) and a 30-min refresh, a sport costs about 2 credits per hour while it has games coming up. That works out to roughly 300 credits/month for NFL and about 800 each for NBA and NHL. The free 500-credit plan fits NFL alone; all three need the 20K plan.

Sports are configured in `SPORTS_MAP` as `<odds-api sport key>:<Kalshi series>` pairs, in priority order. Several Kalshi series can share one odds feed: `cricket_odi:KXODIMATCH|KXWODIMATCH`. `LIVE_DISPLAY_ONLY_SERIES` adds series to the live dashboard that are never traded. Women's cricket is watch-only by default, because it shares team names with the men's game.

**Credit budget.** The remaining Odds API credits, taken from the response headers, are spread evenly until `ODDS_CREDITS_RESET_DAY`. The bot never goes below `ODDS_CREDIT_FLOOR`. When credits are tight, only the highest-priority sports with games coming up get fresh odds, at the interval the budget allows (at most every 2 h, since staler odds aren't worth trading on). The others stay visible on the live dashboard, which costs nothing. Current default: NFL, NBA, NHL, Test cricket (`KXTESTMATCH`) and men's ODIs (`KXODIMATCH`). On the free plan, expect roughly one sport at a time to have fresh odds. These pairs have been checked against live Kalshi markets: `americanfootball_nfl:KXNFLGAME`, `basketball_nba:KXNBAGAME`, `icehockey_nhl:KXNHLGAME`, `americanfootball_ncaaf:KXNCAAFGAME`, `basketball_ncaab:KXNCAAMBGAME`. `KXMLBGAME` is out of season (no open markets right now).

## Going live

Live orders need **all** of these settings:
- `SPORTS_PAPER_MODE = "false"`
- `SPORTS_LIVE_ACK = "I_UNDERSTAND_LIVE_KALSHI_ORDERS"`
- `wrangler secret put KALSHI_LIVE_KEY_ID` and `wrangler secret put KALSHI_LIVE_PRIVATE_KEY`

If paper mode is off but anything else is missing, the bot reports `LOCKED` and does not trade. Paper and live trades are tracked separately (`paper` column), and so are the loss guards.

Suggested path: run in paper mode for at least a few hundred settled trades, then compare paper P/L against `skipped_would_pnl` on `/status`. Go live only if the edge holds after fees.

## Honest caveats

- **Sports markets are harder than the BTC hourly markets.** The BTC bot's edge comes from a volatility model that Kalshi's book lags behind. Here the reference is the same public sportsbook odds that Kalshi market makers also watch, so expect fewer and smaller edges. Most of them will show up around line moves.
- **Entries are pregame only.** In-game odds move faster than a 1-minute cron plus a 15-minute odds cache can follow. Exits keep working during the game, using price rules.
- **Selling in live mode** uses a reduce-only IOC on the opposite book side. Paper mode simulates it against the real bids. The live sell path is untested against real Kalshi orders, so watch the first few live exits.
- **Team matching** is strict and covered by tests, but check `/scan` → `unmatched` when you add a new league.
- **Sizing:** `SPORTS_BET_DOLLARS=50`, `SPORTS_MAX_BET_DOLLARS=50`, `SPORTS_MAX_LOSS_PER_EVENT_DOLLARS=200`. The paper limits are a $5,000 bankroll, $1,000/day spend, a -$500/day stop and a -$2,000 total stop. Lower these before going live. The ladder (martingale-style) is off.

## Tests

```bash
npm test     # Node 22+, no dependencies; includes a full paper run against mocked Kalshi + Odds APIs
```

## In-play only

Pregame betting is off (`SPORTS_PREGAME_ENABLED = "false"`): the bot bets only during games. The pregame scan still runs every minute, because it records the line the in-play model starts from; its edges show on the dashboard as watch-only. Open pregame bets are still marked, exited and settled. Set it to `"true"` to turn pregame bets back on.

## In-play changes after the first 99 paper bets (Dec 14, 2026)

The first 99 in-play paper bets lost $149 (−6.2%). The three biggest causes were cricket (−$165), the score model being overconfident in NBA and NFL, and selling winners early (about −$94).
- **In-play cricket is off** (`SPORTS_INPLAY_CRICKET`).
- **In-play bets are held to settlement** (`SPORTS_INPLAY_EXITS = "false"`). The exit lab still records their marks.
- **NBA and NFL**: the model's win chance is averaged with Kalshi's mid (`SPORTS_INPLAY_MODEL_WEIGHT_NBA_NFL = 0.5`), and entries are capped at 75¢. NHL is unchanged.

500-game backtest (`node scripts/backtest.mjs --games 500 --weight 0.5 --marginMaxPrice 0.75`): 208 bets, −$22.61 (−0.4%), max drawdown $224. Before the change it was 431 bets, −$224 (−2.1%), max drawdown $558.

## Closing-line value, recency weighting, Kelly sizing, backtest

- **Closing-line value (CLV)**: every bet is compared with the market after it was placed. This includes our side's mid price about 5 minutes later. For pregame bets, it also includes the last mid before the start. Both are shown in cents vs our fill on the *Bet history* tab: per bet, by sport and mode, plus a verdict. Older marks without a stored ask use the bid, which understates CLV by about half the spread. `/marks?id=<capture_id>` shows the raw marks for one bet.
- **Recency weighting**: the exit lab decays older trades, with a half-life of `SPORTS_LAB_HALF_LIFE_TRADES` (default 150). The in-play lab weights each minute by age, with a half-life of `SPORTS_INPLAY_LAB_HALF_LIFE_DAYS` (default 30). Minimum-sample gates still use the raw counts.
- **¼ Kelly sizing** (`SPORTS_KELLY=auto|on|off`, default auto): stake = 0.25 × (p − c)/(1 − c) × `SPORTS_KELLY_BANKROLL_DOLLARS` (default $1000), where c = ask + fee. The stake is capped at the per-bet limit ($50 pregame, $25 in-play), with a minimum of $5. In `auto` mode it switches on only once CLV over at least `SPORTS_KELLY_MIN_CLV_BETS` (50) bets has a positive worst case (mean − 1.5 SE). The CLV summary is refreshed every 30 minutes.
- **Backtest**: `node scripts/backtest.mjs --games 500 [--delay 60]` replays the in-play strategy on settled Kalshi NBA, NHL and NFL games. It uses Kalshi minute candles for prices and ESPN play-by-play for score and clock. Fills are assumed at the candle's ask. Pregame bets can't be replayed, because the free Odds API plan has no historical odds.
