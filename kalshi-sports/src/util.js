export const iso = (value = Date.now()) => new Date(value).toISOString();
export const clean = (value) => String(value || "").replace(/[^\x20-\x7E]/g, " ").slice(0, 300);
export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function numberOr(value, fallback) {
  // like Number(value) || fallback, but keeps an explicit 0 (used for "0 = off" settings)
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export async function fetchRetry(url, init = {}, tries = 4) {
  // retry rate-limited (429) requests with backoff: a 429 means the request was not processed
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, init);
    if (response.status !== 429 || attempt >= tries - 1) return response;
    const wait = Number(response.headers.get("retry-after")) * 1e3 || 500 * 2 ** attempt;
    await sleep(Math.min(wait, 4e3) + Math.random() * 250);
  }
}

// Kalshi taker fee: ceil(0.07 * C * P * (1-P)) rounded up to the cent, per contract
export function feePerContract(price, quantity = 100, rate = 0.07) {
  return Math.ceil(rate * quantity * price * (1 - price) * 100 - 1e-9) / 100 / quantity;
}
