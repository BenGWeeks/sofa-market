/**
 * An order before it is sent: one merchant, integer sats throughout (the Gamma spec's `amount`
 * is in sats), converted from listed prices with a current rate.
 *
 * The delivery details (name, address, email, phone) live only in the draft object in memory
 * while checkout is open. They are never written to storage in the clear (a saved address is
 * stored only as ciphertext locked to the buyer's own key, see ./addresses), and they leave
 * this app only inside a NIP-44 encrypted gift wrap addressed to the merchant.
 */
import type { CartLine } from './cart';
import { coversCountry, isCountry } from './countries';
import type { ShippingOption } from './model';
import { toSats, type Rates } from './price';

export interface Delivery {
  name: string;
  street: string;
  /** Flat, building, etc. */
  extra: string;
  city: string;
  state: string;
  postcode: string;
  /** ISO 3166-1 alpha-2, e.g. GB. */
  country: string;
  email: string;
  phone: string;
}

export const emptyDelivery = (): Delivery => ({ name: '', street: '', extra: '', city: '', state: '', postcode: '', country: '', email: '', phone: '' });

export interface DraftLine {
  address: string;
  title: string;
  quantity: number;
  /** For all of them together: rounded once, so ten cheap things don't gain or lose ten roundings. */
  sats: number;
  format: 'physical' | 'digital';
  listed: { amount: number; currency: string };
  shippingSats: number;
}

export interface OrderDraft {
  orderId: string;
  merchant: string;
  buyer: string;
  lines: DraftLine[];
  /** Something in it has to be delivered. */
  physical: boolean;
  shipping: { coord: string; title: string; sats: number } | null;
  subtotalSats: number;
  shippingSats: number;
  totalSats: number;
  /** Delivery can't be priced or promised here: the total is only what the shop lists, and the shop has the last word. */
  quote: boolean;
  /** For a digital order only `email` (and `phone`) are filled in. */
  delivery: Delivery;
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
  if (!isCountry(d.country)) problems.push('Country must be a 2-letter code, e.g. GB');
  if (d.email.trim() && !EMAIL.test(d.email.trim())) problems.push(BAD_EMAIL);
  return problems;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const BAD_EMAIL = 'That email does not look right';

/** A digital order has nowhere to go but an email address. */
export function validateContact(d: Delivery): string[] {
  if (!d.email.trim()) return ['An email address is needed: it’s where the shop sends digital items'];
  return EMAIL.test(d.email.trim()) ? [] : [BAD_EMAIL];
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
  /** `unsure`: what may make it dearer, or unavailable, that this TV can't work out (see fresh.ts). */
  shippingOption: (ShippingOption & { unsure?: string[] }) | null;
  rates: Rates;
  /** When those rates were fetched, in Unix seconds. */
  ratesAt: number;
  delivery: Delivery;
  note?: string;
  now: number;
}

/**
 * Bitcoin's price moves: an older rate than this is never used to price an order. It is the rate's
 * own age, not how long ago we fetched it; the source makes new ones every few minutes.
 */
export const MAX_RATE_AGE_S = 10 * 60;

export function buildDraft(input: DraftInput): OrderDraft {
  const { lines, rates, shippingOption } = input;
  if (!lines.length) throw new DraftError('The cart for this shop is empty.');
  if (lines.some((l) => l.merchant !== input.merchant)) throw new DraftError('An order can only go to one shop.');
  const physical = needsDelivery(lines);
  if (physical && !shippingOption) throw new DraftError('Pick a way to have it delivered.');
  // Something digital in the cart has to be sent to an email address, parcel or not.
  const digital = lines.some((l) => l.format !== 'physical');
  const problems = [...new Set([...(physical ? validateDelivery(input.delivery) : []), ...(digital ? validateContact(input.delivery) : [])])];
  if (problems.length) throw new DraftError(problems.join('. '));
  if (physical && shippingOption && coversCountry(shippingOption.countries, input.delivery.country) === 'no') throw new DraftError(`“${shippingOption.title}” doesn’t deliver to ${input.delivery.country.trim().toUpperCase()}.`);
  const needRate = [...lines.map((l) => l.price), ...(physical && shippingOption ? [shippingOption.price] : [])].some((p) => p.currency !== 'SATS' && p.currency !== 'BTC');
  if (needRate && !(input.now - input.ratesAt <= MAX_RATE_AGE_S)) throw new DraftError('The exchange rate is out of date, so the price in sats isn’t certain. Try again in a moment.');

  const draftLines: DraftLine[] = lines.map((l) => {
    const sats = toSats({ amount: l.price.amount * l.quantity, currency: l.price.currency }, rates);
    if (sats === null) throw new DraftError(`No exchange rate for ${l.price.currency}, so the price in sats is unknown.`);
    if (!sats && l.price.amount > 0) throw new DraftError(`“${l.title}” costs less than 1 sat altogether, so it can’t be ordered on its own price.`);
    // A product's per-option extra cost is charged once per unit, in the product's currency, and only for what is shipped.
    const extra = l.format === 'physical' && shippingOption ? l.shipping.find((s) => s.coord === shippingOption.coord)?.extraCost ?? 0 : 0;
    const extraSats = extra ? toSats({ amount: extra * l.quantity, currency: l.price.currency }, rates) : 0;
    if (extraSats === null) throw new DraftError(`No exchange rate for ${l.price.currency}.`);
    return { address: l.address, title: l.title, quantity: l.quantity, sats, format: l.format, listed: { ...l.price }, shippingSats: extraSats };
  });

  let shipping: OrderDraft['shipping'] = null;
  if (physical && shippingOption) {
    const base = toSats(shippingOption.price, rates);
    if (base === null) throw new DraftError(`No exchange rate for ${shippingOption.price.currency} (shipping).`);
    shipping = { coord: shippingOption.coord, title: shippingOption.title, sats: base };
  }
  const subtotalSats = draftLines.reduce((n, l) => n + l.sats, 0);
  const shippingSats = (shipping?.sats ?? 0) + draftLines.reduce((n, l) => n + l.shippingSats, 0);
  const totalSats = subtotalSats + shippingSats;
  if (!Number.isSafeInteger(totalSats) || totalSats <= 0) throw new DraftError('The order total must be more than 0 sats.');

  return {
    orderId: input.orderId,
    merchant: input.merchant,
    buyer: input.buyer,
    lines: draftLines,
    physical,
    shipping,
    subtotalSats,
    shippingSats,
    totalSats,
    quote: physical && !!shippingOption && (!!shippingOption.unsure?.length || coversCountry(shippingOption.countries, input.delivery.country) === 'unknown'),
    delivery: physical ? tidyDelivery(input.delivery) : { ...emptyDelivery(), email: tidyDelivery(input.delivery).email, phone: tidyDelivery(input.delivery).phone },
    note: (input.note ?? '').trim().slice(0, 500),
    createdAt: Math.floor(input.now),
  };
}

/** Everything about a draft that the buyer agrees to by placing it, apart from their own details. */
export const agreedTerms = (d: OrderDraft): string =>
  JSON.stringify([d.merchant, d.totalSats, d.shippingSats, d.shipping?.coord ?? '', d.quote, d.physical, d.lines.map((l) => [l.address, l.quantity, l.sats])]);
