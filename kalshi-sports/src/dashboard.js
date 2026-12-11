// Paper/live trading dashboard. Static page: the admin token is typed once, kept in this browser's localStorage,
// and sent as a Bearer header to /status. No data is rendered server-side.
export function dashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Kalshi Sports Bot</title>
<style>
  :root { --bg:#0f1115; --panel:#171a21; --line:#262b36; --text:#e6e8ee; --muted:#8b93a7; --pos:#3fb27f; --neg:#e5534b; --accent:#6ea8fe; --warn:#d4a72c; }
  @media (prefers-color-scheme: light) { :root { --bg:#f6f7f9; --panel:#fff; --line:#e3e6ec; --text:#1b1f27; --muted:#5d667a; --pos:#1a7f52; --neg:#c93c37; --accent:#2f6fde; --warn:#9a6b00; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; align-items:center; gap:12px; padding:16px 20px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  h1 { font-size:17px; margin:0; font-weight:650; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:0 0 10px; font-weight:600; }
  .badge { padding:3px 9px; border-radius:999px; font-size:12px; font-weight:650; border:1px solid currentColor; }
  .PAPER { color:var(--accent); } .LIVE { color:var(--neg); } .LOCKED,.DISABLED,.HALTED { color:var(--warn); }
  .muted { color:var(--muted); } .pos { color:var(--pos); } .neg { color:var(--neg); }
  main { padding:18px 20px 40px; display:grid; grid-template-columns:minmax(0,1fr); gap:18px; max-width:1300px; margin:0 auto; }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; }
  .tile, section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .tile .k { color:var(--muted); font-size:12px; } .tile .v { font-size:22px; font-weight:650; margin-top:4px; font-variant-numeric:tabular-nums; }
  .tile .s { color:var(--muted); font-size:12px; margin-top:2px; }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--muted); font-weight:600; font-size:12px; }
  td.wrap { white-space:normal; min-width:180px; }
  .scroll { overflow-x:auto; }
  .grid2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(380px,1fr)); gap:18px; }
  .alert { border:1px solid var(--warn); color:var(--warn); background:transparent; border-radius:10px; padding:12px 14px; }
  .chips span { display:inline-block; margin:0 6px 6px 0; padding:2px 8px; border-radius:6px; background:var(--line); font-size:12px; }
  form { display:flex; gap:8px; } input { flex:1; padding:9px 10px; border-radius:8px; border:1px solid var(--line); background:var(--bg); color:var(--text); }
  button { padding:8px 12px; border-radius:8px; border:1px solid var(--line); background:var(--panel); color:var(--text); cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--neg); margin-right:6px; animation:pulse 1.6s infinite; }
  @keyframes pulse { 50% { opacity:.3; } }
  td.team { font-weight:600; }
  tr.gap td { border-bottom:2px solid var(--line); }
  .right { margin-left:auto; display:flex; gap:8px; align-items:center; }
  #login { max-width:460px; margin:12vh auto; }
  [hidden] { display:none !important; }
  main > *, .grid2 > * { min-width:0; }
  .tabs { display:flex; gap:4px; } .tabs button { border-radius:8px; } .tabs button.on { background:var(--accent); border-color:var(--accent); color:#fff; }
  .out { font-weight:650; font-size:12px; } .WON { color:var(--pos); } .LOST { color:var(--neg); } .OPEN,.PENDING { color:var(--accent); } .TIE,.VOID,.NOT_FILLED { color:var(--muted); }
</style>
</head>
<body>
<div id="login" hidden>
  <section>
    <h1 style="margin-bottom:6px">Kalshi Sports Bot</h1>
    <p class="muted">Enter the admin token (the <code>ADMIN_TOKEN</code> secret). It is kept only in this browser.</p>
    <form id="loginForm"><input id="token" type="password" placeholder="Admin token" autocomplete="current-password" required><button class="primary">Open</button></form>
    <p id="loginErr" class="neg" hidden>That token was not accepted.</p>
  </section>
</div>
<div id="app" hidden>
  <header>
    <h1>Kalshi Sports Bot</h1><span id="mode" class="badge"></span><span id="halt" class="badge HALTED" hidden></span>
    <nav class="tabs"><button id="tabBtnOverview" class="on">Overview</button><button id="tabBtnHistory">Bet history</button></nav>
    <div class="right"><span id="updated" class="muted"></span><button id="refresh">Refresh</button><button id="logout">Sign out</button></div>
  </header>
  <main id="tabOverview">
    <div id="alerts"></div>
    <div class="tiles" id="tiles"></div>
    <section><h2>Live Kalshi markets <span class="muted" id="liveAt" style="text-transform:none;letter-spacing:0;font-weight:400"></span></h2><div id="liveFilter" style="margin-bottom:10px;display:flex;gap:6px;flex-wrap:wrap"></div><div class="scroll" id="live"></div></section>
    <section><h2>Open positions</h2><div class="scroll" id="open"></div></section>
    <section><h2>Kalshi account (live, read-only)</h2><div class="scroll" id="account"></div></section>
    <div class="grid2">
      <section><h2>Last run</h2><div id="run"></div></section>
      <section><h2>Exits</h2><div id="exitsActive"></div></section>
    </div>
    <section><h2>In-play model (live matches)</h2><div id="inplay"></div></section>
    <section><h2>Recent trades</h2><div class="scroll" id="recent"></div></section>
    <section><h2>Exit lab (learning take-profit and stop-loss)</h2><div class="scroll" id="lab"></div></section>
  </main>
  <main id="tabHistory" hidden>
    <div class="tiles" id="histTiles"></div>
    <div class="grid2">
      <section><h2>By sport</h2><div class="scroll" id="histSport"></div></section>
      <section><h2>Pregame vs in-play</h2><div class="scroll" id="histMode"></div></section>
    </div>
    <section><h2>Are we beating the market? <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400">closing-line value: market mid later minus the price we paid</span></h2>
      <div class="scroll" id="histClv"></div></section>
    <section><h2>Every bet <span class="muted" id="histCount" style="text-transform:none;letter-spacing:0;font-weight:400"></span></h2>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px"><span id="histFilter" style="display:flex;gap:6px;flex-wrap:wrap"></span><button id="histCsv" style="margin-left:auto">Download CSV</button></div>
      <div class="scroll" id="histTable"></div></section>
  </main>
</div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const money = (v) => v === null || v === undefined || v === "" ? "–" : (Number(v) < 0 ? "-$" : "$") + Math.abs(Number(v)).toFixed(2);
const signed = (v) => v === null || v === undefined ? "–" : '<span class="' + (Number(v) > 0 ? "pos" : Number(v) < 0 ? "neg" : "") + '">' + (Number(v) > 0 ? "+" : "") + money(v) + "</span>";
const cents = (v) => v === null || v === undefined || v === "" ? "–" : Math.round(Number(v) * 100) + "¢";
const pct = (v) => v === null || v === undefined ? "–" : (Number(v) * 100).toFixed(1) + "%";
const when = (v) => v ? new Date(v).toLocaleString([], { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" }) : "–";
const table = (cols, rows, empty) => rows.length ? "<table><thead><tr>" + cols.map((c) => "<th>" + c[0] + "</th>").join("") + "</tr></thead><tbody>" +
  rows.map((r) => "<tr>" + cols.map((c) => "<td" + (c[2] ? ' class="' + c[2] + '"' : "") + ">" + c[1](r) + "</td>").join("") + "</tr>").join("") + "</tbody></table>"
  : '<p class="muted">' + empty + "</p>";
let token = localStorage.getItem("ksb_token") || "";
let timer = null;

async function load() {
  const res = await fetch("/status", { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
  if (res.status === 401) { showLogin(true); return; }
  const d = await res.json();
  if (d.error) throw new Error(d.error);
  render(d);
}

function render(d) {
  $("login").hidden = true; $("app").hidden = false;
  const mode = d.mode, m = d.mode === "LIVE" ? d.live : d.paper, s = d.settings || {};
  $("mode").textContent = mode; $("mode").className = "badge " + mode;
  $("halt").hidden = !d.guard?.halted; $("halt").textContent = d.guard?.halted ? "HALTED: " + d.guard.halted.replaceAll("_", " ").toLowerCase() : "";
  $("updated").textContent = "Updated " + new Date().toLocaleTimeString();

  const alerts = [];
  if (!s.oddsKeySet) alerts.push("<b>Not trading yet:</b> the <code>ODDS_API_KEY</code> secret is missing. Add it in Cloudflare → Workers &amp; Pages → kalshi-sports-auto → Settings → Variables and Secrets.");
  const errs = (d.lastEvaluation?.sports || []).filter((x) => x.error && !/ODDS_API_KEY is not set/.test(x.error));
  for (const e of errs) alerts.push("<b>" + esc(e.sport) + ":</b> " + esc(e.error));
  if (d.guard?.halted) alerts.push(esc(d.guard.reason));
  $("alerts").innerHTML = alerts.map((a) => '<div class="alert">' + a + "</div>").join("");

  const open = d.open || [];
  const atRisk = open.reduce((a, r) => a + Number(r.max_loss_dollars || 0), 0);
  const unreal = open.reduce((a, r) => a + Number(r.unrealized || 0), 0);
  const settled = Number(m.settled || 0), wins = Number(m.wins || 0);
  const bank = mode === "PAPER" ? Number(s.paperBankrollDollars || 0) + Number(m.pnl || 0) : null;
  const tiles = [
    ["Realized P/L", signed(m.pnl), "today " + (d.guard ? (d.guard.today >= 0 ? "+" : "") + money(d.guard.today) : "–")],
    ["Unrealized", signed(Math.round(unreal * 100) / 100), open.length + " open bet" + (open.length === 1 ? "" : "s")],
    ["Win rate", settled ? pct(wins / settled) : "–", wins + " of " + settled + " settled"],
    ["At risk now", money(atRisk), "max $" + (s.maxLossPerEventDollars ?? "–") + " per game"],
    mode === "PAPER" ? ["Paper bankroll", money(bank), "started at " + money(s.paperBankrollDollars)] : ["Live trades", String(m.trades || 0), ""],
    ["Exits vs holding", signed(m.exits_vs_holding), (m.exited || 0) + " sold early"],
    ["Skipped trades would have", signed(m.skipped_would_pnl), "not counted in P/L"]
  ];
  $("tiles").innerHTML = tiles.map((t) => '<div class="tile"><div class="k">' + t[0] + '</div><div class="v">' + t[1] + '</div><div class="s">' + esc(t[2]) + "</div></div>").join("");

  $("open").innerHTML = table([
    ["Game", (r) => esc(r.game), "wrap"], ["Bet", (r) => esc(r.outcome_side.toUpperCase() + " " + r.team) + (r.entry_mode === "inplay" ? ' <span class="badge">in-play</span>' : "")], ["Contracts", (r) => r.held],
    ["Entry", (r) => cents(r.entry)], ["Bid now", (r) => cents(r.bid)], ["Fair", (r) => r.p === null || r.p === undefined ? "–" : cents(r.p)],
    ["Unrealized", (r) => signed(r.unrealized)], ["Max loss", (r) => money(r.max_loss_dollars)],
    ["Game", (r) => r.game_status && r.game_status !== "scheduled" ? esc(r.game_status + (r.period ? " · " + r.period : "") + (r.lead !== null && r.lead !== undefined ? " · lead " + (r.lead > 0 ? "+" : "") + r.lead : "")) : "starts " + when(r.start_time)]
  ], open, "No open bets.");

  const ev = d.lastEvaluation || {};
  const rej = Object.entries(ev.rejected || {}).filter(([, v]) => v > 0).map(([k, v]) => "<span>" + esc(k.replace(/([A-Z])/g, " $1").toLowerCase()) + ": " + v + "</span>").join("");
  const sports = (ev.sports || []).map((x) => "<tr><td>" + esc(x.sport) + "</td><td>" + (x.error ? '<span class="neg">' + esc(x.error.slice(0, 60)) + "</span>" :
    (x.matched ?? 0) + "/" + (x.kalshiEvents ?? 0) + " matched · " + (x.inWindow ?? 0) + " in window · " + (x.qualified ?? 0) + " qualified") + "</td></tr>").join("");
  const cands = (ev.candidates || []).map((c) => "<tr><td class='wrap'>" + esc(c.game) + "</td><td>" + esc(c.side.toUpperCase() + " " + c.team) + "</td><td>" + cents(c.ask) + " vs " + pct(c.p) + "</td><td class='pos'>+" + (c.edge * 100).toFixed(1) + "¢</td></tr>").join("");
  $("run").innerHTML = '<p><b>' + esc(ev.result || "no run yet") + '</b> <span class="muted">' + when(ev.evaluatedAt) + "</span></p>" +
    (sports ? "<table>" + sports + "</table>" : "") + (rej ? '<p class="muted" style="margin:10px 0 4px">Why games were passed over</p><div class="chips">' + rej + "</div>" : "") +
    (cands ? '<p class="muted" style="margin:10px 0 4px">' + (ev.pregameEnabled === false ? "Pregame edges right now (watch only: pregame betting is off)" : "Qualifying right now") + '</p><table>' + cands + "</table>" : "") +
    '<p class="muted" style="margin-top:10px">Rules: ~$' + esc(s.betDollars) + " per bet (max $" + esc(s.maxBetDollars) + "), up to " + esc(s.maxTradesPerEvent) +
    " same-side bets per game, max $" + esc(s.maxLossPerEventDollars) + " loss per game · sports: " + esc((s.sports || []).join(", ")) + "</p>";

  const ex = d.exits || {}, act = ex.active || {};
  const dec = act.takeDecided || {}, decTxt = Object.entries(dec).filter(([, v]) => v !== "starting").map(([k, v]) => k + " " + v).join(" · ");
  $("exitsActive").innerHTML = "<p><b>Take profit</b> " + (act.takeMode === "learn" ? "(learned" + (decTxt ? ": " + esc(decTxt) : ", starting rules until " + esc(ex.needTradesToLearn ?? 40) + " settled trades") + ")" : "(fixed)") + "</p><div class='chips'>" +
    ((act.take || []).length ? act.take.map((r) => "<span>" + esc(r.label) + "</span>").join("") : '<span>none: holding to the end did better</span>') + "</div>" +
    "<p><b>Stop loss</b> " + (act.stopMode === "learn" ? "(learned)" : "(fixed)") + "</p>" +
    ((act.stop || []).length ? "<div class='chips'>" + act.stop.map((r) => "<span>" + esc(r.label) + "</span>").join("") + "</div>"
      : '<p class="muted">Off: no stop rule has beaten holding yet. The lab has scored ' + (ex.trades || 0) + " settled trade" + (ex.trades === 1 ? "" : "s") + " and needs at least " + esc(ex.needTradesToLearn ?? 40) + ".</p>");

  const ip = d.inplay || {}, ipe = ev.inplay || {}, ipLab = ip.lab?.types || {};
  const SPORT_NAMES = { football_game: "NFL", basketball_game: "NBA", hockey_match: "NHL", cricket_match: "Cricket" };
  const ipRej = Object.entries(ipe.rejected || {}).filter(([, v]) => v > 0).map(([k, v]) => "<span>" + esc(k.replace(/([A-Z])/g, " $1").toLowerCase()) + ": " + v + "</span>").join("");
  const ipGames = (ipe.games || []).map((g) => {
    const codes = Object.keys(g.model || g.market || {});
    const vs = codes.map((c) => esc(c) + " " + (g.model ? pct(g.model[c]) : "–") + " vs " + cents(g.market?.[c])).join(" · ");
    return { ...g, vs, score: (g.away ?? "") + "–" + (g.home ?? "") + " " + [g.period ? "P" + g.period : "", g.clock || ""].filter(Boolean).join(" ") };
  });
  $("inplay").innerHTML = (ip.enabled === false ? '<p class="muted">Off (SPORTS_INPLAY_ENABLED=false).</p>' :
    '<p class="muted">Live games are priced from the score and clock on Kalshi’s feed, anchored to the pregame line (NFL/NBA: margin model, NHL: goals model, cricket: the feed’s own win probability). ' +
    "A bet needs a " + esc(Math.round((ip.minEdge || 0.06) * 100)) + "¢+ edge after fees two minutes running with the same score. ~$" + esc(ip.betDollars ?? 25) + " per bet; same $" + esc(s.maxLossPerEventDollars) + "-per-game cap and same-side rule as pregame bets.</p>") +
    '<p><b>' + esc(ipe.error ? "error: " + ipe.error : (ipe.liveGames ?? 0) + " live game" + (ipe.liveGames === 1 ? "" : "s") + " last run") + "</b></p>" +
    table([["Sport", (g) => esc(g.sport)], ["Game", (g) => esc(g.title), "wrap"], ["Score / clock", (g) => esc(g.score)],
      ["Model vs Kalshi", (g) => g.vs || "–", "wrap"], ["Anchor", (g) => g.prior ? esc(g.prior.source + (g.prior.p ? " " + pct(g.prior.p) + " home" : "")) : "–"],
      ["Note", (g) => '<span class="muted">' + esc(g.skip || g.error || "") + "</span>", "wrap"]], ipGames, "No live games right now.") +
    (ipRej ? '<p class="muted" style="margin:10px 0 4px">Why live games were passed over</p><div class="chips">' + ipRej + "</div>" : "") +
    '<p class="muted" style="margin:14px 0 4px">Model lab: model vs Kalshi’s own price on settled games (lower Brier = better). Real-money in-play bets need ' + esc(ip.labMinGames ?? 20) + "+ games, " + esc(ip.labMinObs ?? 600) + "+ minutes and a better score than the market.</p>" +
    table([["Sport", (r) => esc(SPORT_NAMES[r.type] || r.type)], ["Games", (r) => r.games], ["Minutes", (r) => r.obs], ["Scale", (r) => r.scale],
      ["Model Brier", (r) => r.modelBrier ?? "–"], ["Market Brier", (r) => r.marketBrier ?? "–"],
      ["Real money", (r) => r.beatsMarket ? '<span class="pos">proven</span>' : '<span class="muted">not yet</span>']],
      Object.entries(ipLab).map(([type, v]) => ({ type, ...v })).filter((r) => r.obs > 0), "Nothing scored yet: the lab fills in as live games settle.");

  $("recent").innerHTML = table([
    ["Placed", (r) => when(r.created_at)], ["Game", (r) => esc(r.game), "wrap"], ["Bet", (r) => esc(r.outcome_side.toUpperCase() + " " + (r.team || "")) + (r.entry_mode === "inplay" ? ' <span class="badge">in-play</span>' : "")],
    ["Filled", (r) => r.fill_count ? r.fill_count + " @ " + cents(r.average_fill_price_dollars) : "–"], ["Edge", (r) => (r.signal_edge * 100).toFixed(1) + "¢"],
    ["Status", (r) => esc(r.status) + (r.exit_reason ? ' <span class="muted">(' + esc(r.exit_reason) + " @ " + cents(r.exit_price_dollars) + ")</span>" : "")],
    ["Result", (r) => esc(r.market_result || "–")], ["P/L", (r) => r.realized_pnl_dollars !== null ? signed(r.realized_pnl_dollars) : r.would_pnl_dollars !== null ? '<span class="muted">would ' + money(r.would_pnl_dollars) + "</span>" : "–"],
    ["Note", (r) => '<span class="muted">' + esc((r.error || "").slice(0, 70)) + "</span>", "wrap"]
  ], (d.recent || []).filter((r) => (mode === "LIVE") === (r.paper === 0)), "No trades yet.");

  $("lab").innerHTML = table([
    ["Rule", (r) => esc(r.label)], ["Trades", (r) => r.trades], ["P/L per contract", (r) => r.perContract === null ? "–" : signed(r.perContract)],
    ["vs. baseline", (r) => r.vsBaseline === null ? "–" : signed(r.vsBaseline) + (r.se ? ' <span class="muted">± ' + (r.se * 100).toFixed(1) + "¢</span>" : "")],
    ["Sold", (r) => r.exits], ["Losses saved", (r) => r.savedLosses], ["Winners cut", (r) => r.cutWinners], ["", (r) => r.learning ? '<span class="muted">learning</span>' : ""]
  ], (ex.candidates || []), "The lab starts scoring once paper trades settle.");
}

const up = (v) => v === null || v === undefined ? "" : v > 0 ? '<span class="pos">▲' + Math.round(v * 100) + "</span>" : v < 0 ? '<span class="neg">▼' + Math.round(-v * 100) + "</span>" : '<span class="muted">0</span>';
const qty = (v) => v === null || v === undefined ? "" : '<span class="muted">×' + (v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.round(v)) + "</span>";
const big = (v) => v === null || v === undefined ? "–" : v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v));

function gameStatus(g) {
  const L = g.live;
  if (L && L.status && L.status !== "scheduled") {
    const per = L.period ? (L.periodType ? L.periodType.charAt(0).toUpperCase() : "") + L.period : "";
    return '<span class="dot"></span><b>' + esc(L.away ?? "") + "–" + esc(L.home ?? "") + "</b> " + esc([L.status === "inprogress" ? "" : L.status, per, L.clock].filter(Boolean).join(" ")) +
      (L.title ? '<br><span class="muted">' + esc(L.title) + "</span>" : "");
  }
  const t = new Date(g.start), mins = Math.round((t - Date.now()) / 6e4);
  return when(g.start) + '<br><span class="muted">' + (mins > 0 ? (mins < 120 ? "in " + mins + " min" : "in " + Math.round(mins / 60) + " h") : "started") + "</span>";
}

let liveFilter = localStorage.getItem("ksb_sport") || "All";
function renderLive(d) {
  const sportsSeen = ["All", ...new Set((d.games || []).map((g) => g.sport))];
  if (!sportsSeen.includes(liveFilter)) liveFilter = "All";
  $("liveFilter").innerHTML = sportsSeen.map((s) => '<button data-s="' + esc(s) + '"' + (s === liveFilter ? ' class="primary"' : "") + ">" + esc(s) + " " +
    (s === "All" ? (d.games || []).length : (d.games || []).filter((g) => g.sport === s).length) + "</button>").join(" ");
  for (const b of $("liveFilter").querySelectorAll("button")) b.onclick = () => { liveFilter = b.dataset.s; localStorage.setItem("ksb_sport", liveFilter); renderLive(d); };
  d = { ...d, games: (d.games || []).filter((g) => liveFilter === "All" || g.sport === liveFilter) };
  $("liveAt").textContent = "· updated " + new Date(d.at).toLocaleTimeString() + " · refreshes every 10s";
  const rows = [];
  for (const g of d.games || []) {
    g.sides.forEach((s, i) => {
      const last = i === g.sides.length - 1;
      rows.push("<tr" + (last ? ' class="gap"' : "") + ">" +
        (i === 0 ? '<td rowspan="' + g.sides.length + '"><span class="muted">' + esc(g.sport) + (g.competition && g.traded ? " · " + esc(g.competition) : "") + (g.traded ? "" : g.competition ? " · watch only (small league)" : " · watch only") + "</span><br>" + gameStatus(g) + "</td>" : "") +
        '<td class="team">' + esc(s.team) + "</td>" +
        "<td>" + cents(s.yesBid) + " " + qty(s.yesBidSize) + "</td><td>" + cents(s.yesAsk) + " " + qty(s.yesAskSize) + "</td>" +
        "<td>" + cents(s.last) + " " + up(s.last > 0 && s.previous > 0 ? s.last - s.previous : null) + "</td>" +
        "<td>" + (s.fair !== undefined && s.fair !== null ? pct(s.fair) : '<span class="muted">–</span>') + "</td>" +
        (i === 0 ? '<td rowspan="' + g.sides.length + '">' + (g.best ? (g.best.edge > 0 ? '<span class="pos">+' : '<span class="muted">') + (g.best.edge * 100).toFixed(1) + "¢</span> " +
          '<span class="muted">' + esc(g.best.side + " " + g.best.team) + " @ " + cents(g.best.ask) + "</span>" : '<span class="muted">' + (g.matched ? "no odds yet" : "not matched") + "</span>") +
          (g.oddsAgeMin !== null && g.oddsAgeMin !== undefined ? '<br><span class="muted">odds ' + (g.oddsAgeMin < 120 ? g.oddsAgeMin + " min" : Math.round(g.oddsAgeMin / 60) + " h") + " old</span>" : "") + "</td>" : "") +
        "<td>" + big(s.volume24h) + "</td><td>" + big(s.openInterest) + "</td>" +
        (i === 0 ? '<td rowspan="' + g.sides.length + '">' + (g.bets ? g.bets.n + " bet" + (g.bets.n > 1 ? "s" : "") + '<br><span class="muted">' + money(g.bets.risk) + " at risk</span>" : '<span class="muted">–</span>') + "</td>" : "") +
        "</tr>");
    });
  }
  const errs = (d.errors || []).map((e) => '<p class="neg">' + esc(e.sport + ": " + e.error) + "</p>").join("");
  $("live").innerHTML = errs + (rows.length ? "<table><thead><tr><th>When</th><th>Team (YES)</th><th>Bid</th><th>Ask</th><th>Last · day</th><th>Books' fair</th><th>Best edge now</th><th>24h vol</th><th>Open int.</th><th>Bot</th></tr></thead><tbody>" + rows.join("") + "</tbody></table>"
    : '<p class="muted">No open games in the next 8 days for this filter.</p>');
  if (d.account) renderAccount(d.account);
}

function renderAccount(a) {
  if (!a.connected) { $("account").innerHTML = '<p class="muted">Not connected. Add the <code>KALSHI_LIVE_KEY_ID</code> and <code>KALSHI_LIVE_PRIVATE_KEY</code> secrets in Cloudflare to see your live Kalshi balance, positions and orders here. While paper mode is on, the bot only reads; it places no orders.</p>'; return; }
  if (a.error) { $("account").innerHTML = '<p class="neg">Kalshi account error: ' + esc(a.error) + "</p>"; return; }
  $("account").innerHTML = '<div class="tiles" style="margin-bottom:12px"><div class="tile"><div class="k">Cash balance</div><div class="v">' + money(a.balance) + '</div></div><div class="tile"><div class="k">Positions value</div><div class="v">' + money(a.portfolioValue) + '</div></div><div class="tile"><div class="k">Open positions</div><div class="v">' + a.positions.length + '</div></div><div class="tile"><div class="k">Resting orders</div><div class="v">' + a.resting.length + "</div></div></div>" +
    table([["Market", (r) => esc(r.ticker)], ["Holding", (r) => (r.position > 0 ? "YES ×" + r.position : "NO ×" + -r.position)], ["Cost", (r) => money(r.exposure)], ["Realized", (r) => signed(r.realizedPnl)], ["Fees", (r) => money(r.fees)]], a.positions, "No positions on Kalshi.") +
    (a.resting.length ? '<p class="muted" style="margin:12px 0 4px">Resting orders</p>' + table([["Market", (r) => esc(r.ticker)], ["Order", (r) => esc(r.action + " " + r.side)], ["Left", (r) => r.remaining], ["Price", (r) => cents(r.price)], ["Placed", (r) => when(r.created)]], a.resting, "") : "");
}

let liveTimer = null, liveTicks = 0;
async function loadLive() {
  const withAccount = liveTicks++ % 3 === 0; // account every 30s, markets every 10s
  const res = await fetch("/live" + (withAccount ? "" : "?account=0"), { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
  if (res.status === 401) return;
  const d = await res.json();
  if (d.error) throw new Error(d.error);
  renderLive(d);
}

let hist = null, histFilter = "All", histTimer = null;
const OUT_LABEL = { WON: "Won", LOST: "Lost", SOLD: "Sold early", TIE: "Tie", VOID: "Void", OPEN: "Open", PENDING: "Pending", NOT_FILLED: "Not filled" };
const outTag = (r) => { const o = r.outcome === "SOLD" ? (r.pnl > 0 ? "WON" : r.pnl < 0 ? "LOST" : "TIE") : r.outcome;
  return '<span class="out ' + o + '">' + OUT_LABEL[r.outcome] + (r.outcome === "SOLD" ? (r.pnl > 0 ? " · won" : r.pnl < 0 ? " · lost" : "") : "") + "</span>"; };
const FILTERS = { All: (r) => r.outcome !== "NOT_FILLED", Won: (r) => r.pnl > 0, Lost: (r) => r.pnl < 0, Open: (r) => r.outcome === "OPEN", "Sold early": (r) => r.outcome === "SOLD",
  "In-play": (r) => r.mode === "inplay" && r.outcome !== "NOT_FILLED", "Not filled": (r) => r.outcome === "NOT_FILLED" };
async function loadHistory() {
  const res = await fetch("/history", { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
  if (res.status === 401) { showLogin(true); return; }
  hist = await res.json();
  if (hist.error) throw new Error(hist.error);
  renderHistory();
}
function breakdown(obj) {
  return table([["", (r) => esc(r.k)], ["Bets", (r) => r.bets], ["Won", (r) => r.won], ["Lost", (r) => r.lost], ["Open", (r) => r.open],
    ["Win rate", (r) => r.winRate === null ? "–" : pct(r.winRate)], ["Staked", (r) => money(r.staked)], ["P/L", (r) => signed(r.pnl)], ["ROI", (r) => r.roi === null ? "–" : pct(r.roi)]],
    Object.entries(obj || {}).map(([k, v]) => ({ k: k === "inplay" ? "In-play" : k === "pregame" ? "Pregame" : k, ...v })), "No bets yet.");
}
function renderHistory() {
  const s = hist.summary || {};
  const tiles = [
    ["Total P/L", signed(s.pnl), s.settled + " closed · " + s.open + " open"],
    ["Bets placed", String(s.bets || 0), money(s.staked) + " staked"],
    ["Won / lost", (s.won || 0) + " / " + (s.lost || 0), (s.tie ? s.tie + " tie · " : "") + (s.void ? s.void + " void · " : "") + (s.sold || 0) + " sold early"],
    ["Win rate", s.winRate === null || s.winRate === undefined ? "–" : pct(s.winRate), "ROI " + (s.roi === null || s.roi === undefined ? "–" : pct(s.roi))],
    ["Best / worst bet", signed(s.bestWin) + " / " + signed(s.worstLoss), "streaks: " + (s.longestWinStreak || 0) + " W · " + (s.longestLossStreak || 0) + " L"],
    ["Max drawdown", money(s.maxDrawdown), (s.notFilled || 0) + " orders not filled"]
  ];
  const cv = hist.clv || {}, ov = cv.overall || {};
  const c2 = (x) => x === null || x === undefined ? "–" : (x > 0 ? "+" : "") + Number(x).toFixed(1) + "¢";
  tiles.push(["Closing-line value", '<span class="' + (ov.mean > 0 ? "pos" : ov.mean < 0 ? "neg" : "") + '">' + c2(ov.mean) + "</span>", (cv.verdict || "no data") + (ov.n ? " · " + pct(ov.positive) + " of bets positive" : "")]);
  $("histTiles").innerHTML = tiles.map((t) => '<div class="tile"><div class="k">' + t[0] + '</div><div class="v">' + t[1] + '</div><div class="s">' + esc(t[2]) + "</div></div>").join("");
  const clvRow = (k, g) => ({ k, a: g.after5 || {}, c: g.close || {} });
  const clvRows = [clvRow("All bets", cv)].concat(Object.entries(cv.byMode || {}).map(([k, g]) => clvRow(k === "inplay" ? "In-play" : "Pregame", g)), Object.entries(cv.bySport || {}).map(([k, g]) => clvRow(k, g)));
  $("histClv").innerHTML = table([["", (r) => esc(r.k)], ["5 min later", (r) => c2(r.a.mean) + ' <span class="muted">n=' + (r.a.n || 0) + (r.a.n ? " · " + pct(r.a.positive) + " +" : "") + "</span>"],
    ["Last price before start", (r) => c2(r.c.mean) + ' <span class="muted">n=' + (r.c.n || 0) + (r.c.n ? " · " + pct(r.c.positive) + " +" : "") + "</span>"],
    ["Worst case (mean − 1.5 SE)", (r) => c2(r.a.lower)]], ov.n ? clvRows : [], "No closing-line data yet: it fills in as new bets are marked each minute.") +
    '<p class="muted" style="margin-top:8px">Positive = the market moved our way after we bet. Bet size: ' +
    (hist.kellyMode === "off" ? "flat (Kelly off)" : hist.kellyMode === "on" ? "¼ Kelly (forced on)" : cv.beating ? "¼ Kelly (switched on: CLV worst case is positive)" :
      "flat until at least " + esc(String(hist.kellyMinBets || 50)) + " bets show a positive worst case (now " + esc(String(ov.n || 0)) + " bets)") +
    ". Older bets without a stored ask use the bid, which understates CLV by about half the spread.</p>";
  $("histSport").innerHTML = breakdown(hist.bySport);
  $("histMode").innerHTML = breakdown(hist.byMode);
  $("histFilter").innerHTML = Object.keys(FILTERS).map((f) => '<button data-f="' + esc(f) + '"' + (f === histFilter ? ' class="primary"' : "") + ">" + esc(f) + " " + hist.rows.filter(FILTERS[f]).length + "</button>").join("");
  for (const b of $("histFilter").querySelectorAll("button")) b.onclick = () => { histFilter = b.dataset.f; renderHistory(); };
  const rows = hist.rows.filter(FILTERS[histFilter]);
  $("histCount").textContent = "· " + hist.mode.toLowerCase() + " · newest first";
  $("histTable").innerHTML = table([
    ["Placed", (r) => when(r.placed)], ["Sport", (r) => esc(r.sport) + (r.mode === "inplay" ? ' <span class="badge">in-play</span>' : "")], ["Game", (r) => esc(r.game), "wrap"],
    ["Bet", (r) => esc(r.bet)], ["Contracts", (r) => r.contracts], ["Price", (r) => cents(r.price)], ["Cost", (r) => money(r.cost)],
    ["Fair · edge", (r) => pct(r.fairP) + ' <span class="muted">+' + (Number(r.edge || 0) * 100).toFixed(1) + "¢</span>"],
    ["CLV 5m · close", (r) => '<span class="' + (r.clv5 > 0 ? "pos" : r.clv5 < 0 ? "neg" : "muted") + '">' + c2(r.clv5) + '</span> · <span class="' + (r.clvClose > 0 ? "pos" : r.clvClose < 0 ? "neg" : "muted") + '">' + c2(r.clvClose) + "</span>"],
    ["Exit", (r) => r.exit ? cents(r.exit.price) + ' <span class="muted">' + esc(r.exit.reason || "") + "</span>" : "–"],
    ["Result", (r) => outTag(r) + (r.marketResult && r.outcome !== "VOID" ? ' <span class="muted">(' + esc(r.marketResult) + ")</span>" : "")],
    ["P/L", (r) => r.pnl === null ? "–" : signed(r.pnl) + (r.holdPnl !== null ? '<br><span class="muted">holding: ' + money(r.holdPnl) + "</span>" : "")],
    ["Running P/L", (r) => r.cumulative === null ? "–" : signed(r.cumulative)],
    ["Note", (r) => '<span class="muted">' + esc((r.note || "").slice(0, 70)) + "</span>", "wrap"]
  ], rows, "No bets in this filter yet.");
}
function csv() {
  const cols = ["placed", "settled", "sport", "mode", "game", "ticker", "bet", "contracts", "price", "cost", "fairP", "edge", "exitPrice", "exitReason", "outcome", "marketResult", "pnl", "holdPnl", "cumulative", "clv5", "clvClose", "note"];
  const q = (v) => { v = v === null || v === undefined ? "" : String(v); return /[",\\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const lines = [cols.join(",")].concat(hist.rows.map((r) => cols.map((c) => q(c === "exitPrice" ? r.exit?.price : c === "exitReason" ? r.exit?.reason : r[c])).join(",")));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\\n")], { type: "text/csv" }));
  a.download = "kalshi-sports-bets-" + hist.mode.toLowerCase() + "-" + new Date().toISOString().slice(0, 10) + ".csv";
  a.click();
}
function showTab(name) {
  localStorage.setItem("ksb_tab", name);
  $("tabOverview").hidden = name !== "overview"; $("tabHistory").hidden = name !== "history";
  $("tabBtnOverview").className = name === "overview" ? "on" : ""; $("tabBtnHistory").className = name === "history" ? "on" : "";
  if (histTimer) clearInterval(histTimer);
  if (name === "history") { loadHistory().catch((e) => { $("histTable").innerHTML = '<p class="neg">' + esc(e.message) + "</p>"; }); histTimer = setInterval(() => loadHistory().catch(() => {}), 60000); }
}
$("tabBtnOverview").addEventListener("click", () => showTab("overview"));
$("tabBtnHistory").addEventListener("click", () => showTab("history"));
$("histCsv").addEventListener("click", () => hist && csv());

function showLogin(failed) {
  $("app").hidden = true; $("login").hidden = false; $("loginErr").hidden = !failed;
  if (timer) clearInterval(timer);
  if (liveTimer) clearInterval(liveTimer);
}
$("loginForm").addEventListener("submit", (e) => { e.preventDefault(); token = $("token").value.trim(); localStorage.setItem("ksb_token", token); start(); });
$("logout").addEventListener("click", () => { localStorage.removeItem("ksb_token"); token = ""; showLogin(false); });
$("refresh").addEventListener("click", () => { load().catch((e) => alert(e.message)); if (!$("tabHistory").hidden) loadHistory().catch(() => {}); });
function start() {
  load().catch((e) => { $("alerts").innerHTML = '<div class="alert">' + esc(e.message) + "</div>"; });
  if (timer) clearInterval(timer); timer = setInterval(() => load().catch(() => {}), 30000);
  liveTicks = 0; loadLive().catch((e) => { $("live").innerHTML = '<p class="neg">' + esc(e.message) + "</p>"; });
  if (liveTimer) clearInterval(liveTimer); liveTimer = setInterval(() => { if (!document.hidden) loadLive().catch(() => {}); }, 10000);
  showTab(localStorage.getItem("ksb_tab") || "overview");
}
if (token) start(); else showLogin(false);
</script>
</body>
</html>`;
}
