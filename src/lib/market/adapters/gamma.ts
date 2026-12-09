/**
 * The Gamma market-spec dialect, as Plebeian Market actually speaks it (PlebeianApp/market):
 *
 *  1. Delivery details: a kind 16 type "1" rumor with name/address/email/phone tags, gift-wrapped
 *     to the merchant (src/lib/orders/privateOrderMessage.ts, createPrivateOrderDetailsRumor).
 *     The address is ONE tag, five newline-separated fields (serializeBuyerAddress).
 *  2. Public order marker: kind 16 type "1", no personal data (src/publish/orders.tsx,
 *     createOrderCreationEventWithOrderId), content "Order created".
 *  3. Public payment request, written by the BUYER's client: kind 16 type "2" with the payee's
 *     lightning address (orders.tsx ~line 490).
 *  4. After paying: public kind 17 receipt with ["payment","lightning",bolt11,preimage]
 *     (src/publish/payment.tsx).
 *
 * Status updates come back as public kind 16 type "3" (status) and "4" (shipping).
 */
import { KIND } from '../model';
import type { OrderDraft } from '../order';
import type { MarketAdapter, OrderUpdate, PaymentProof, PlannedEvent } from './types';

const itemTags = (d: OrderDraft): string[][] => d.lines.map((l) => ['item', l.address, String(l.quantity)]);

/** Plebeian's five positional address fields: line 1, line 2, city, postcode, country. */
export function serialiseAddress(d: NonNullable<OrderDraft['delivery']>): string {
  const extra = [d.extra, d.state].filter(Boolean).join(', ');
  return [d.street, extra, d.city, d.postcode, d.country].join('\n');
}

export function privateDetailsRumor(d: OrderDraft): PlannedEvent['template'] {
  const tags: string[][] = [
    ['p', d.merchant], ['subject', 'order-info'], ['type', '1'], ['order', d.orderId], ['amount', String(d.totalSats)],
    ...itemTags(d),
  ];
  if (d.shipping) tags.push(['shipping', d.shipping.coord]);
  const del = d.delivery;
  if (del) {
    if (del.name) tags.push(['name', del.name]);
    tags.push(['address', serialiseAddress(del)]);
    if (del.email) tags.push(['email', del.email]);
    if (del.phone) tags.push(['phone', del.phone]);
  }
  return { kind: KIND.ORDER, created_at: d.createdAt, content: d.note, tags };
}

export function publicOrder(d: OrderDraft): PlannedEvent['template'] {
  const tags: string[][] = [
    ['p', d.merchant], ['subject', 'order-info'], ['type', '1'], ['order', d.orderId], ['amount', String(d.totalSats)],
    ...itemTags(d),
  ];
  if (d.shipping) tags.push(['shipping', d.shipping.coord]);
  return { kind: KIND.ORDER, created_at: d.createdAt, content: 'Order created', tags };
}

export function paymentRequest(d: OrderDraft, lud16: string): PlannedEvent['template'] {
  const tags: string[][] = [
    ['p', d.buyer], ['recipient', d.merchant], ['subject', 'order-payment'], ['type', '2'], ['order', d.orderId], ['amount', String(d.totalSats)],
  ];
  if (lud16) tags.push(['payment', 'lightning', lud16]);
  return { kind: KIND.ORDER, created_at: d.createdAt, content: `Payment for order ${d.orderId}`, tags };
}

export function receipt(d: OrderDraft, proof: PaymentProof, now = Math.floor(Date.now() / 1000)): PlannedEvent['template'] {
  return {
    kind: KIND.RECEIPT,
    created_at: Math.max(now, d.createdAt),
    content: `Payment for order ${d.orderId}`,
    tags: [
      ['p', d.merchant], ['subject', 'order-receipt'], ['order', d.orderId],
      ['payment', 'lightning', proof.invoice, proof.preimage], ['amount', String(proof.amountSats)],
    ],
  };
}

const tag = (tags: string[][], name: string): string | undefined => tags.find((t) => t[0] === name)?.[1];

const STATUS_TYPES: Record<string, OrderUpdate['type']> = { '1': 'order', '2': 'payment_request', '3': 'status', '4': 'shipping' };

export const gammaAdapter: MarketAdapter = {
  market: 'gamma',
  label: 'Gamma market spec (Plebeian Market)',
  orderEvents(d, lud16) {
    const events: PlannedEvent[] = [];
    if (d.delivery) {
      events.push({ label: 'Delivery details, encrypted to the shop', audience: 'private', recipient: d.merchant, template: privateDetailsRumor(d), personal: true });
    }
    events.push({ label: 'Order (public, no personal details)', audience: 'public', template: publicOrder(d), personal: false });
    events.push({ label: 'Payment request (public)', audience: 'public', template: paymentRequest(d, lud16), personal: false });
    return events;
  },
  paymentEvents(d, proof) {
    return [{ label: 'Payment receipt (public)', audience: 'public', template: receipt(d, proof), personal: false }];
  },
  parse(ev) {
    const orderId = tag(ev.tags, 'order');
    if (!orderId || orderId.length > 128) return null;
    const amount = Number(tag(ev.tags, 'amount'));
    const base = { orderId, from: ev.pubkey, at: ev.created_at, ...(Number.isFinite(amount) && amount > 0 ? { amountSats: Math.round(amount) } : {}) };
    if (ev.kind === KIND.RECEIPT) return { ...base, type: 'receipt' };
    if (ev.kind === KIND.DM_CHAT) return { ...base, type: 'message', note: ev.content.slice(0, 500) };
    if (ev.kind !== KIND.ORDER) return null;
    const type = STATUS_TYPES[tag(ev.tags, 'type') ?? ''];
    if (!type) return null; // not numeric: another dialect
    const update: OrderUpdate = { ...base, type };
    const status = tag(ev.tags, 'status');
    if (status) update.status = status.slice(0, 40);
    const payment = ev.tags.find((t) => t[0] === 'payment' && t[1] === 'lightning')?.[2];
    if (payment && /^(lnbc|lntb|lnbcrt)[0-9a-z]+$/i.test(payment)) update.invoice = payment.toLowerCase();
    else if (payment && payment.includes('@')) update.lightningAddress = payment.slice(0, 120);
    const tracking = tag(ev.tags, 'tracking');
    if (tracking) update.tracking = tracking.slice(0, 120);
    const carrier = tag(ev.tags, 'carrier');
    if (carrier) update.carrier = carrier.slice(0, 60);
    if (ev.content && type !== 'order') update.note = ev.content.slice(0, 500);
    return update;
  },
};
