/**
 * Prices: listings may be in SATS, BTC or a fiat currency. Orders always carry integer sats
 * (both marketplaces do this), so a fiat price is converted at checkout with a current rate.
 * Rates are "units of currency per 1 BTC", e.g. { USD: 97000 }, from a public API (yadio.io,
 * which Plebeian Market also falls back to). No rate = no conversion: we refuse to guess.
 */
import type { Price } from './model';

export type Rates = Record<string, number>;

export const SATS_PER_BTC = 100_000_000;

/** Dollar stablecoins seen on real listings, priced as USD (no rate source lists them). */
const ALIAS: Record<string, string> = { USDT: 'USD', USDC: 'USD' };
const rateFor = (rates: Rates, currency: string): number | undefined => rates[currency] ?? rates[ALIAS[currency] ?? ''];

/** Integer sats for a price, or null if it's fiat and we have no rate for it. */
export function toSats(price: Price, rates: Rates = {}): number | null {
  if (price.currency === 'SATS') return Math.round(price.amount);
  if (price.currency === 'BTC') return Math.round(price.amount * SATS_PER_BTC);
  const rate = rateFor(rates, price.currency);
  if (!rate || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round((price.amount / rate) * SATS_PER_BTC);
}

/** sats -> an amount in `currency`, or null without a rate. */
export function satsToFiat(sats: number, currency: string, rates: Rates): number | null {
  const rate = rates[currency];
  if (!rate || rate <= 0) return null;
  return (sats / SATS_PER_BTC) * rate;
}

export function formatSats(sats: number): string {
  return `${Math.round(sats).toLocaleString('en')} sats`;
}

export function formatFiat(amount: number, currency: string): string {
  if (ALIAS[currency]) return `${amount.toFixed(2)} ${currency}`;
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: amount >= 100 ? 0 : 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/**
 * A fiat equivalent for display beside sats: "≈ £4.20". Amounts under one penny/cent read
 * "< £0.01" rather than a misleading "≈ £0.00"; zero (or less) returns '' so it can be hidden.
 */
export function approxFiat(amount: number, currency: string): string {
  if (!Number.isFinite(amount) || amount <= 0) return '';
  if (amount < 0.01) return `< ${formatFiat(0.01, currency)}`;
  return `≈ ${formatFiat(amount, currency)}`;
}

/** The listing's own price, as published. */
export function formatListed(price: Price): string {
  if (price.currency === 'SATS') return formatSats(price.amount);
  if (price.currency === 'BTC') return `₿${price.amount}`;
  return formatFiat(price.amount, price.currency);
}

/** Parse yadio's https://api.yadio.io/exrates/BTC response: { BTC: { USD: 97000, ... } }. */
export function parseYadioRates(json: unknown): Rates {
  const table = (json as { BTC?: Record<string, unknown> } | null)?.BTC;
  const out: Rates = {};
  if (!table || typeof table !== 'object') return out;
  for (const [code, value] of Object.entries(table)) {
    if (/^[A-Z]{3}$/.test(code) && typeof value === 'number' && Number.isFinite(value) && value > 0) out[code] = value;
  }
  return out;
}

export const RATES_URL = 'https://api.yadio.io/exrates/BTC';

/** When the rates were made (Unix seconds), if the answer says so (yadio: `timestamp` in ms). */
export function ratesTime(json: unknown): number | null {
  const ms = (json as { timestamp?: unknown } | null)?.timestamp;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms / 1000 : null;
}

export async function fetchRates(fetchFn: typeof fetch = fetch, now: () => number = () => Date.now() / 1000): Promise<{ rates: Rates; at: number }> {
  const asked = now();
  const res = await fetchFn(RATES_URL, { referrerPolicy: 'no-referrer', credentials: 'omit' });
  if (!res.ok) throw new Error(`Rates: HTTP ${res.status}`);
  const json = await res.json() as unknown;
  // As old as they say they are, and never newer than the moment we asked.
  return { rates: parseYadioRates(json), at: Math.min(asked, ratesTime(json) ?? asked) };
}
