/**
 * The order messages of the Gamma market spec (GammaMarkets/market-spec, "4. Order Communication
 * Flow and Payment Processing"), and nothing else:
 *
 *   kind 16, type 1   order              buyer -> shop
 *   kind 16, type 2   payment request    shop -> buyer, or buyer -> shop ("automatic processing")
 *   kind 16, type 3   status             shop -> buyer, or buyer -> shop to cancel
 *   kind 16, type 4   shipping           shop -> buyer
 *   kind 17           payment receipt    buyer -> shop, only with the proof of payment
 *   kind 14           general message    either way
 *
 * What is built here is only ever the unsigned inside of a gift wrap (see ../nostr/giftwrap and
 * ./dispatch): none of these kinds is ever signed or published as an event of its own.
 */
import type { EventTemplate } from 'nostr-tools/core';
import { cleanBlock, clean } from './parse';
import { KIND } from './model';
import type { Delivery, OrderDraft } from './order';

export const TYPE = { ORDER: '1', PAYMENT_REQUEST: '2', STATUS: '3', SHIPPING: '4' } as const;

/** Tags that carry personal details, so previews can hide them. */
export const PERSONAL_TAGS: ReadonlySet<string> = new Set(['address', 'email', 'phone']);

// --- what the buyer sends ---------------------------------------------------------------------

/** The spec has one free-text `address` tag and no tag for a name, so it is laid out like a parcel label. */
export const addressLabel = (d: Delivery): string =>
  [d.name, d.street, d.extra, d.city, d.state, d.postcode, d.country].filter(Boolean).join('\n');

export function orderMessage(d: OrderDraft): EventTemplate {
  const tags: string[][] = [
    ['p', d.merchant], ['subject', 'order-info'], ['type', TYPE.ORDER], ['order', d.orderId], ['amount', String(d.totalSats)],
    ...d.lines.map((l) => ['item', l.address, String(l.quantity)]),
  ];
  if (d.shipping) tags.push(['shipping', d.shipping.coord]);
  if (d.delivery) {
    if (d.physical) tags.push(['address', addressLabel(d.delivery)]);
    if (d.delivery.email) tags.push(['email', d.delivery.email]);
    if (d.delivery.phone) tags.push(['phone', d.delivery.phone]);
  }
  return { kind: KIND.ORDER, created_at: d.createdAt, content: d.note, tags };
}

/** "Automatic processing": the buyer got the invoice from the shop's lightning address, and tells the shop which one. */
export function paymentRequestMessage(m: { shop: string; orderId: string; amountSats: number; invoice: string; expiresAt: number; at: number }): EventTemplate {
  return {
    kind: KIND.ORDER, created_at: Math.floor(m.at), content: '',
    tags: [['p', m.shop], ['subject', 'order-payment'], ['type', TYPE.PAYMENT_REQUEST], ['order', m.orderId], ['amount', String(m.amountSats)], ['payment', 'lightning', m.invoice], ['expiration', String(m.expiresAt)]],
  };
}

export function cancelMessage(m: { shop: string; orderId: string; at: number }): EventTemplate {
  return {
    kind: KIND.ORDER, created_at: Math.floor(m.at), content: 'Cancelled by the buyer.',
    tags: [['p', m.shop], ['subject', 'order-info'], ['type', TYPE.STATUS], ['order', m.orderId], ['status', 'cancelled']],
  };
}

/**
 * A receipt is a claim the shop may act on, so it is only ever made with the proof: the preimage
 * of this very invoice (checked by the caller). Anything less is said in `paidMessage`.
 */
export function receiptMessage(m: { shop: string; orderId: string; amountSats: number; invoice: string; preimage: string; at: number }): EventTemplate {
  return {
    kind: KIND.RECEIPT, created_at: Math.floor(m.at), content: '',
    tags: [['p', m.shop], ['subject', 'order-receipt'], ['order', m.orderId], ['payment', 'lightning', m.invoice, m.preimage], ['amount', String(m.amountSats)]],
  };
}

/** "I've paid", without the proof: an ordinary message (kind 14), so nobody takes it for a receipt. */
export const paidMessage = (m: { shop: string; orderId: string; amountSats: number; paymentHash: string; at: number }): EventTemplate =>
  generalMessage({ ...m, text: `I’ve paid your invoice for order ${m.orderId}: ${m.amountSats} sats, payment hash ${m.paymentHash}. I have no proof to send from this TV, so please check your own wallet.` });

/** Takes `paidMessage` back. */
export const unpaidMessage = (m: { shop: string; orderId: string; paymentHash: string; at: number }): EventTemplate =>
  generalMessage({ ...m, text: `I haven’t paid the invoice with payment hash ${m.paymentHash} for order ${m.orderId} after all. If you got a message that I had, please ignore it.` });

export function generalMessage(m: { shop: string; orderId: string; text: string; at: number }): EventTemplate {
  return { kind: KIND.DM_CHAT, created_at: Math.floor(m.at), content: m.text, tags: [['p', m.shop], ['subject', m.orderId]] };
}

/** A copy safe to show on screen: delivery details replaced, and the note (it may have a phone number in it). */
export const REDACTED = '‹only the shop can read this›';
export const redact = (t: EventTemplate): EventTemplate => ({ ...t, content: t.content ? REDACTED : '', tags: t.tags.map((tag) => (PERSONAL_TAGS.has(tag[0] ?? '') ? [tag[0]!, REDACTED] : [...tag])) });

// --- reading ----------------------------------------------------------------------------------

export const ORDER_STATUSES = ['pending', 'confirmed', 'processing', 'completed', 'cancelled'] as const;
export const SHIPPING_STATUSES = ['processing', 'shipped', 'delivered', 'exception'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type ShippingStatus = (typeof SHIPPING_STATUSES)[number];

interface Base {
  /** The message's own id, the same in every copy of it. */
  id: string;
  from: string;
  to: string;
  /** Unix seconds, as the sender wrote it. */
  at: number;
  orderId: string;
  /** NIP-40: not to be acted on after this (Unix seconds), or null. */
  expiresAt: number | null;
  /** The human-readable content. */
  note: string;
}
export interface Payment { medium: string; reference: string; proof?: string }
export type OrderMessage = Base & (
  | { type: 'order'; amountSats: number; items: { address: string; quantity: number }[]; shipping: string; address: string; email: string; phone: string }
  | { type: 'payment-request'; amountSats: number; payments: Payment[] }
  | { type: 'status'; status: OrderStatus }
  | { type: 'shipping'; status: ShippingStatus; tracking: string; carrier: string; eta: number | null }
  | { type: 'receipt'; amountSats: number; payments: Payment[] }
  | { type: 'message' }
);
export type MessageOf<T extends OrderMessage['type']> = Extract<OrderMessage, { type: T }>;

const wholeNumber = (v: string | undefined): number | null => {
  if (!v || !/^\d{1,15}$/.test(v)) return null;
  return Number(v);
};

/**
 * Read one opened message, or null if it isn't a well-formed message of the spec's. Strict on
 * purpose: a message with a required tag missing, doubled or unreadable is not guessed at. The
 * caller has already checked that `pubkey` is whoever sealed it (giftwrap.openSeal).
 */
export function parseMessage(ev: { id: string; kind: number; pubkey: string; created_at: number; tags: string[][]; content: string }): OrderMessage | null {
  const all = (name: string) => ev.tags.filter((t) => t[0] === name);
  /** '' if it isn't there, null if it is there twice. */
  const value = (name: string): string | null => { const t = all(name); return t.length > 1 ? null : t[0]?.[1] ?? ''; };
  const to = value('p');
  if (!to || !/^[0-9a-f]{64}$/.test(to)) return null;
  const expiration = value('expiration');
  const expiresAt = all('expiration').length ? wholeNumber(expiration ?? undefined) : null;
  if (all('expiration').length && !expiresAt) return null;
  const base = { id: ev.id, from: ev.pubkey, to, at: ev.created_at, expiresAt, note: cleanBlock(ev.content, 500) };
  const subject = value('subject');
  // A general message names its order in `subject`, or nothing at all.
  if (ev.kind === KIND.DM_CHAT) return subject === null ? null : { ...base, type: 'message', orderId: subject.slice(0, 128) };

  const orderId = value('order');
  if (!subject?.trim() || !orderId || orderId.length > 128) return null;
  const amountSats = wholeNumber(value('amount') ?? undefined);
  const payments = ev.tags.filter((t) => t[0] === 'payment' && t[1] && t[2] !== undefined).slice(0, 10)
    .map((t): Payment => ({ medium: t[1]!.toLowerCase(), reference: t[2]!.slice(0, 4096), ...(t[3] !== undefined ? { proof: t[3].slice(0, 4096) } : {}) }));
  if (ev.kind === KIND.RECEIPT) return amountSats === null || !payments.length ? null : { ...base, type: 'receipt', orderId, amountSats, payments };
  if (ev.kind !== KIND.ORDER) return null;

  const said = value('status');
  switch (value('type')) {
    case TYPE.ORDER: {
      const items = all('item').map((t) => ({ address: t[1] ?? '', quantity: wholeNumber(t[2]) ?? 0 }));
      if (amountSats === null || !items.length || items.some((i) => !/^30402:[0-9a-f]{64}:.+$/.test(i.address) || i.quantity < 1)) return null;
      return { ...base, type: 'order', orderId, amountSats, items, shipping: value('shipping') ?? '', address: value('address') ?? '', email: value('email') ?? '', phone: value('phone') ?? '' };
    }
    case TYPE.PAYMENT_REQUEST:
      return amountSats ? { ...base, type: 'payment-request', orderId, amountSats, payments } : null;
    case TYPE.STATUS: {
      const status = ORDER_STATUSES.find((s) => s === said);
      return status ? { ...base, type: 'status', orderId, status } : null;
    }
    case TYPE.SHIPPING: {
      const status = SHIPPING_STATUSES.find((s) => s === said);
      return status ? { ...base, type: 'shipping', orderId, status, tracking: clean(value('tracking'), 120), carrier: clean(value('carrier'), 60), eta: wholeNumber(value('eta') ?? undefined) } : null;
    }
    default:
      return null;
  }
}

/** How far ahead a message's clock may be, and how far before the order itself, before it is not believed. */
export const MAX_AHEAD_S = 10 * 60, MAX_BEFORE_S = 60 * 60;

/**
 * Is this something the shop may say about this order now? The one gate in front of everything a
 * shop's message can change: from the shop, to this buyer, about this order by name, of a kind
 * shops send, not expired (NIP-40), and dated between the order and now.
 */
export function fromShop(m: OrderMessage, order: { orderId: string; merchant: string; buyer: string; createdAt: number }, now: number): boolean {
  return m.from === order.merchant && m.to === order.buyer && m.orderId === order.orderId && m.type !== 'order' && m.type !== 'receipt'
    && (m.expiresAt === null || m.expiresAt > now) && m.at <= now + MAX_AHEAD_S && m.at >= order.createdAt - MAX_BEFORE_S;
}

const LABELS: Record<OrderStatus | ShippingStatus, string> = {
  pending: 'The shop has it', confirmed: 'Payment confirmed by the shop', processing: 'Being prepared', completed: 'Completed', cancelled: 'Cancelled',
  shipped: 'Shipped', delivered: 'Delivered', exception: 'Delivery problem',
};
export const statusLabel = (s: OrderStatus | ShippingStatus): string => LABELS[s];
