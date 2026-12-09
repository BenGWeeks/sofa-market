/**
 * An order before it is sent: one merchant, integer sats throughout (both marketplaces put
 * sats in the order's `amount`), converted from listed prices with the current rate.
 *
 * The delivery details (name, address, email, phone) live only in the draft object in memory
 * while checkout is open. They are never written to storage in the clear (a saved address is
 * stored only as ciphertext locked to the buyer's own key, see ./addresses), and they leave
 * this app only inside a NIP-44 encrypted gift wrap addressed to the merchant.
 */
import type { CartLine } from './cart';
import type { Market, ShippingOption } from './model';
import { toSats, type Rates } from './price';

export interface Delivery {
  name: string;
  street: string;
  /** Flat, building, etc. */
  extra: string;
  city: string;
  state: string;
  postcode: string;
  /** ISO 3166-1 alpha-2, e.g. GB (Conduit requires alpha-2). */
  country: string;
  email: string;
  phone: string;
}

export const emptyDelivery = (): Delivery => ({ name: '', street: '', extra: '', city: '', state: '', postcode: '', country: '', email: '', phone: '' });

export interface DraftLine {
  address: string;
  title: string;
  quantity: number;
  unitSats: number;
  format: 'physical' | 'digital';
  listed: { amount: number; currency: string };
  shippingSats: number;
}

export interface OrderDraft {
  orderId: string;
  merchant: string;
  buyer: string;
  market: Market;
  lines: DraftLine[];
  shipping: { coord: string; title: string; sats: number } | null;
  subtotalSats: number;
  shippingSats: number;
  totalSats: number;
  delivery: Delivery | null;
  note: string;
  /** Unix seconds. */
  createdAt: number;
}

export class DraftError extends Error {}

export const needsDelivery = (lines: Pick<CartLine, 'format'>[]): boolean => lines.some((l) => l.format === 'physical');

/** Which of the merchant's shipping options apply to every physical line in the cart. */
export function commonShippingCoords(lines: CartLine[]): string[] {
  const physical = lines.filter((l) => l.format === 'physical');
  if (!physical.length) return [];
  const [first, ...rest] = physical;
  return first!.shipping.map((s) => s.coord).filter((c) => rest.every((l) => l.shipping.some((s) => s.coord === c)));
}

/** Returns a list of problems; empty means the delivery details are complete. */
export function validateDelivery(d: Delivery): string[] {
  const problems: string[] = [];
  if (!d.name.trim()) problems.push('Name is needed');
  if (!d.street.trim()) problems.push('Street address is needed');
  if (!d.city.trim()) problems.push('Town or city is needed');
  if (!d.postcode.trim()) problems.push('Postcode is needed');
  if (!/^[A-Z]{2}$/.test(d.country.trim().toUpperCase())) problems.push('Country must be a 2-letter code, e.g. GB');
  if (d.email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email.trim())) problems.push('That email does not look right');
  return problems;
}

/** Trim everything and cap lengths: what we send is exactly what the buyer saw. */
export function tidyDelivery(d: Delivery): Delivery {
  const t = (v: string, max = 120) => v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
  return { name: t(d.name), street: t(d.street), extra: t(d.extra), city: t(d.city, 80), state: t(d.state, 80), postcode: t(d.postcode, 20), country: t(d.country, 2).toUpperCase(), email: t(d.email), phone: t(d.phone, 40) };
}

export interface DraftInput {
  orderId: string;
  merchant: string;
  buyer: string;
  lines: CartLine[];
  shippingOption: ShippingOption | null;
  rates: Rates;
  delivery: Delivery | null;
  note?: string;
  now: number;
}

export function buildDraft(input: DraftInput): OrderDraft {
  const { lines, rates, shippingOption } = input;
  if (!lines.length) throw new DraftError('The cart for this shop is empty.');
  const market = lines[0]!.market;
  if (lines.some((l) => l.merchant !== input.merchant)) throw new DraftError('An order can only go to one shop.');
  const physical = needsDelivery(lines);
  if (physical && !shippingOption) throw new DraftError('Pick a shipping option.');
  if (physical && !input.delivery) throw new DraftError('Delivery details are needed.');
  if (physical && input.delivery) {
    const problems = validateDelivery(input.delivery);
    if (problems.length) throw new DraftError(problems.join('. '));
  }

  const draftLines: DraftLine[] = lines.map((l) => {
    const unitSats = toSats(l.price, rates);
    if (unitSats === null) throw new DraftError(`No exchange rate for ${l.price.currency}, so the price in sats is unknown.`);
    // A product's per-option extra cost is charged once per unit, in the product's currency.
    const extra = physical && shippingOption ? l.shipping.find((s) => s.coord === shippingOption.coord)?.extraCost ?? 0 : 0;
    const extraSats = extra ? toSats({ amount: extra * l.quantity, currency: l.price.currency }, rates) : 0;
    if (extraSats === null) throw new DraftError(`No exchange rate for ${l.price.currency}.`);
    return { address: l.address, title: l.title, quantity: l.quantity, unitSats, format: l.format, listed: { ...l.price }, shippingSats: extraSats };
  });

  let shipping: OrderDraft['shipping'] = null;
  if (physical && shippingOption) {
    const base = toSats(shippingOption.price, rates);
    if (base === null) throw new DraftError(`No exchange rate for ${shippingOption.price.currency} (shipping).`);
    shipping = { coord: shippingOption.coord, title: shippingOption.title, sats: base };
  }
  const subtotalSats = draftLines.reduce((n, l) => n + l.unitSats * l.quantity, 0);
  const shippingSats = (shipping?.sats ?? 0) + draftLines.reduce((n, l) => n + l.shippingSats, 0);
  const totalSats = subtotalSats + shippingSats;
  if (!Number.isSafeInteger(totalSats) || totalSats <= 0) throw new DraftError('The order total must be more than 0 sats.');

  return {
    orderId: input.orderId,
    merchant: input.merchant,
    buyer: input.buyer,
    market,
    lines: draftLines,
    shipping,
    subtotalSats,
    shippingSats,
    totalSats,
    delivery: physical && input.delivery ? tidyDelivery(input.delivery) : null,
    note: (input.note ?? '').trim().slice(0, 500),
    createdAt: Math.floor(input.now),
  };
}
