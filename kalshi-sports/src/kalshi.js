// Kalshi REST client, carried over from the BTC live bot (same signing, retries and order-book parsing).
import { clean, fetchRetry, sleep } from "./util.js";

export const KALSHI_ORIGIN = "https://external-api.kalshi.com";
export const API_PREFIX = "/trade-api/v2";
export const ORDER_PATH = "/portfolio/events/orders";

const b64ToBytes = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
const bytesToB64 = (value) => btoa(String.fromCharCode(...new Uint8Array(value)));

function derLength(value) {
  if (value < 128) return [value];
  const output = [];
  while (value > 0) {
    output.unshift(value & 255);
    value >>= 8;
  }
  return [128 | output.length, ...output];
}
const der = (tag, body) => new Uint8Array([tag, ...derLength(body.length), ...body]);
function pkcs1ToPkcs8(pkcs1) {
  const version = [2, 1, 0];
  const algorithm = [48, 13, 6, 9, 42, 134, 72, 134, 247, 13, 1, 1, 1, 5, 0];
  return der(48, new Uint8Array([...version, ...algorithm, ...der(4, pkcs1)]));
}

let signerCache;
export async function getSigner(pem) {
  if (signerCache?.pem === pem) return signerCache.sign;
  const text = String(pem).replace(/\\n/g, "\n").trim();
  const isPkcs1 = /BEGIN RSA PRIVATE KEY/.test(text);
  const body = text.replace(/-----(BEGIN|END)[^-]+-----/g, "").replace(/[^A-Za-z0-9+/=]/g, "");
  if (body.length < 60) throw new Error("KALSHI_LIVE_PRIVATE_KEY is empty or incomplete");
  const raw = b64ToBytes(body);
  const pss = [{ name: "RSA-PSS", hash: "SHA-256" }, { name: "RSA-PSS", saltLength: 32 }];
  const attempts = isPkcs1
    ? [[pkcs1ToPkcs8(raw), ...pss]]
    : [[raw, { name: "Ed25519" }, { name: "Ed25519" }], [raw, ...pss], [pkcs1ToPkcs8(raw), ...pss]];
  for (const [bytes, algorithm, signParams] of attempts) {
    try {
      const key = await crypto.subtle.importKey("pkcs8", bytes, algorithm, false, ["sign"]);
      const sign = (data) => crypto.subtle.sign(signParams, key, data);
      signerCache = { pem, sign };
      return sign;
    } catch {}
  }
  throw new Error("KALSHI_LIVE_PRIVATE_KEY is not a readable Ed25519 or RSA private key");
}

export async function kalshiRequest(config, method, path, body) {
  const fullPath = API_PREFIX + path;
  const signer = await getSigner(config.privateKey);
  let response;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const timestamp = String(Date.now()); // re-sign each attempt so the timestamp stays fresh
    const signature = bytesToB64(await signer(new TextEncoder().encode(timestamp + method.toUpperCase() + fullPath.split("?")[0])));
    response = await fetch(KALSHI_ORIGIN + fullPath, {
      method,
      headers: {
        Accept: "application/json",
        "KALSHI-ACCESS-KEY": config.keyId,
        "KALSHI-ACCESS-TIMESTAMP": timestamp,
        "KALSHI-ACCESS-SIGNATURE": signature,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      body: body === undefined ? undefined : JSON.stringify(body), // same client_order_id on retries: Kalshi rejects duplicates
      signal: AbortSignal.timeout(1e4)
    });
    if (response.status !== 429 || attempt === 3) break;
    await sleep(500 * 2 ** attempt + Math.random() * 250);
  }
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }
  if (!response.ok) {
    const code = data?.error?.code || data?.code || "";
    const message = data?.error?.message || data?.message || data?.details || text;
    const error = new Error(`KALSHI_HTTP_${response.status}${code ? `:${code}` : ""}:${clean(message)}`);
    error.httpStatus = response.status;
    error.definiteRejection = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
    throw error;
  }
  return data;
}

async function publicJson(path) {
  const response = await fetchRetry(`${KALSHI_ORIGIN}${API_PREFIX}${path}`, {
    headers: { Accept: "application/json", "User-Agent": "kalshi-sports-auto" },
    signal: AbortSignal.timeout(1e4)
  });
  if (!response.ok) throw new Error(`KALSHI_PUBLIC_HTTP_${response.status}:${path.split("?")[0]}`);
  return response.json();
}

export async function publicMarket(ticker) {
  return (await publicJson(`/markets/${encodeURIComponent(ticker)}`)).market;
}

export async function seriesMarkets(series) {
  // every open market in a series (game-winner series have two or three markets per game)
  const out = [];
  let cursor = "";
  for (let page = 0; page < 10; page += 1) {
    const data = await publicJson(`/markets?series_ticker=${encodeURIComponent(series)}&status=open&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...(data.markets || []));
    cursor = data.cursor || "";
    if (!cursor) break;
  }
  return out;
}

export function outcomeAsk(market, outcome) {
  return Number(outcome === "yes" ? market.yes_ask_dollars : market.no_ask_dollars);
}

const levelPrice = (level) => {
  const raw = Number(level[0]);
  return typeof level[0] === "string" ? raw : raw >= 1 ? raw / 100 : raw;
};

export function parseBook(payload) {
  // Kalshi books hold bids only: YES ask = 1 - best NO bid, NO ask = 1 - best YES bid
  const book = payload.orderbook_fp || payload.orderbook || {};
  const yesLevels = (book.yes_dollars || book.yes || []).filter(Array.isArray).map((l) => [levelPrice(l), Number(l[1])]);
  const noLevels = (book.no_dollars || book.no || []).filter(Array.isArray).map((l) => [levelPrice(l), Number(l[1])]);
  const best = (levels) => levels.reduce((b, [p, q]) => (p > b.price ? { price: p, size: q } : b), { price: 0, size: 0 });
  const yesBid = best(yesLevels), noBid = best(noLevels);
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  return {
    yesAsk: noBid.price > 0 ? r4(1 - noBid.price) : NaN, yesAskSize: noBid.size,
    noAsk: yesBid.price > 0 ? r4(1 - yesBid.price) : NaN, noAskSize: yesBid.size,
    yesBid: yesBid.price, yesBidSize: yesBid.size, noBid: noBid.price, noBidSize: noBid.size,
    yesLevels, noLevels
  };
}

export async function bookQuote(ticker) {
  return parseBook(await publicJson(`/markets/${encodeURIComponent(ticker)}/orderbook?depth=100`));
}

// contracts available to buy `outcome` at or below `approvedPrice`
export function availableAtOrBelow(quote, outcome, approvedPrice) {
  const opposing = outcome === "yes" ? quote.noLevels : quote.yesLevels;
  let available = 0;
  for (const [bid, size] of opposing) if (1 - bid <= approvedPrice + 1e-9) available += size;
  return available;
}

export async function validateLiquidity(ticker, outcome, contracts, approvedPrice) {
  const available = availableAtOrBelow(await bookQuote(ticker), outcome, approvedPrice);
  if (available + 1e-9 < Math.min(contracts, 1)) throw new Error(`INSUFFICIENT_LIVE_LIQUIDITY:${available.toFixed(2)}/${contracts}`);
  return available;
}

// ---- learned from the official Kalshi OpenAPI spec (via github.com/austron24/kalshi-cli) ----

// Fee structure of a series: sports series are "quadratic_with_maker_fees" (resting orders pay a fee too).
export async function seriesFees(series) {
  const s = (await publicJson(`/series/${encodeURIComponent(series)}`)).series || {};
  return { feeType: s.fee_type || "quadratic", multiplier: Number(s.fee_multiplier ?? 1) };
}

// Kalshi's own record of the game: official start time, and an id for live score/status.
export async function eventMilestone(eventTicker) {
  const data = await publicJson(`/milestones?related_event_ticker=${encodeURIComponent(eventTicker)}&limit=5`);
  const m = (data.milestones || []).find((x) => (x.primary_event_tickers || []).includes(eventTicker)) || (data.milestones || [])[0];
  return m ? { id: m.id, type: m.type, start: m.start_date, title: m.title } : null;
}

// { status: scheduled|inprogress|final..., home_points, away_points, period, period_remaining_time, winner }
export async function milestoneLive(type, id) {
  return (await publicJson(`/live_data/${encodeURIComponent(type)}/milestone/${encodeURIComponent(id)}`)).live_data?.details || null;
}

// Contracts actually held on Kalshi: positive = YES, negative = NO.
export async function heldPosition(config, ticker) {
  const data = await kalshiRequest(config, "GET", `/portfolio/positions?ticker=${encodeURIComponent(ticker)}&count_filter=position`);
  const p = (data.market_positions || []).find((x) => x.ticker === ticker);
  return p ? Number(p.position_fp ?? p.position ?? 0) : 0;
}

// Documented sell: action "sell" on the side we hold, reduce-only (can never open the opposite position),
// immediate-or-cancel at a floor price. Returns { sold, price, fee } using the order's real fills.
export async function sellHolding(config, { ticker, outcome, count, floor }) {
  const clientOrderId = crypto.randomUUID();
  const body = {
    ticker, client_order_id: clientOrderId, side: outcome, action: "sell", count, type: "limit",
    [`${outcome}_price_dollars`]: floor.toFixed(4), time_in_force: "immediate_or_cancel", reduce_only: true, cancel_order_on_pause: true
  };
  const order = (await kalshiRequest(config, "POST", "/portfolio/orders", body)).order || {};
  const sold = Number(order.fill_count_fp ?? order.fill_count ?? 0);
  if (!(sold > 0)) return { sold: 0, price: 0, fee: 0, orderId: order.order_id };
  let price = floor;
  try {
    const fills = (await kalshiRequest(config, "GET", `/portfolio/fills?order_id=${encodeURIComponent(order.order_id)}&limit=100`)).fills || [];
    let qty = 0, value = 0;
    for (const f of fills) {
      const raw = outcome === "yes" ? (f.yes_price_fixed ?? f.yes_price) : (f.no_price_fixed ?? f.no_price);
      const p = typeof raw === "string" ? Number(raw) : Number(raw) >= 1 ? Number(raw) / 100 : Number(raw);
      if (p > 0) { qty += Number(f.count); value += Number(f.count) * p; }
    }
    if (qty > 0) price = value / qty;
  } catch {} // fills not visible yet: book at the floor (the worst price the order allowed)
  const fee = Number(order.taker_fees_dollars ?? Number(order.taker_fees || 0) / 100) || 0;
  return { sold, price, fee, orderId: order.order_id };
}
