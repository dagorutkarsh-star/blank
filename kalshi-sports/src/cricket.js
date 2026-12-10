// Which cricket the bot may bet on: international matches between full-member national teams, and the big franchise
// leagues. Kalshi lists far more (associate nations, "A" sides, warm-ups, domestic first-class, T10s, small T20 leagues),
// often in the same series as the big matches, so each game is checked by its teams, not only by its series.

const norm = (s) => String(s || "").toLowerCase().replace(/&/g, "and").replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// ICC full members, senior men's national teams only (exact names: "England Lions", "South Africa A",
// "CSA Invitation XI" are not these)
export const FULL_MEMBERS = new Set(["India", "Australia", "England", "South Africa", "New Zealand", "Pakistan", "Sri Lanka",
  "West Indies", "Bangladesh", "Afghanistan", "Zimbabwe", "Ireland"].map(norm));

// Series that are a big league on their own: every game counts
export const LEAGUE_SERIES = { KXIPLGAME: "IPL", KXPSLGAME: "PSL", KXHUNDREDMATCH: "The Hundred", KXCPLMATCH: "CPL" };

// Big leagues whose games Kalshi puts in its general T20 series: recognised when both teams are from the same league
export const LEAGUE_TEAMS = {
  BBL: ["Adelaide Strikers", "Brisbane Heat", "Hobart Hurricanes", "Melbourne Renegades", "Melbourne Stars", "Perth Scorchers",
    "Sydney Sixers", "Sydney Thunder"],
  SA20: ["Durban Super Giants", "Durbans Super Giants", "Joburg Super Kings", "MI Cape Town", "Paarl Royals", "Pretoria Capitals",
    "Sunrisers Eastern Cape"],
  ILT20: ["Abu Dhabi Knight Riders", "Desert Vipers", "Dubai Capitals", "Gulf Giants", "MI Emirates", "Sharjah Warriorz", "Sharjah Warriors"],
  MLC: ["Los Angeles Knight Riders", "MI New York", "San Francisco Unicorns", "Seattle Orcas", "Texas Super Kings", "Washington Freedom"],
  IPL: ["Chennai Super Kings", "Delhi Capitals", "Gujarat Titans", "Kolkata Knight Riders", "Lucknow Super Giants", "Mumbai Indians",
    "Punjab Kings", "Rajasthan Royals", "Royal Challengers Bengaluru", "Royal Challengers Bangalore", "Sunrisers Hyderabad"],
  PSL: ["Islamabad United", "Karachi Kings", "Lahore Qalandars", "Multan Sultans", "Peshawar Zalmi", "Quetta Gladiators",
    "Hyderabad Kingsmen", "Rawalpindi Pindiz"]
};
const TEAM_LEAGUE = new Map(Object.entries(LEAGUE_TEAMS).flatMap(([league, teams]) => teams.map((t) => [norm(t), league])));
const isDraw = (label) => /^(draw|tie|draw\/tie)$/i.test(String(label).trim());

export const isCricket = (sport) => String(sport?.oddsKey || "").startsWith("cricket_");

// series: the Kalshi series ticker; labels: the game's market labels (yes_sub_title), draw included or not.
// -> { ok, competition } with competition = "International" | league name | "small / associate / domestic"
export function cricketCompetition(series, labels) {
  if (LEAGUE_SERIES[series]) return { ok: true, competition: LEAGUE_SERIES[series] };
  const teams = labels.filter((l) => !isDraw(l)).map(norm);
  if (teams.length === 2 && teams.every((t) => FULL_MEMBERS.has(t))) return { ok: true, competition: "International" };
  const leagues = teams.map((t) => TEAM_LEAGUE.get(t));
  if (teams.length === 2 && leagues[0] && leagues[0] === leagues[1]) return { ok: true, competition: leagues[0] };
  return { ok: false, competition: "small / associate / domestic" };
}
