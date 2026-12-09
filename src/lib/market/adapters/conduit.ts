/**
 * Conduit Market's dialect (Conduit-BTC/core-commerce, packages/core/src):
 *
 *  - Order: a kind 16 rumor, gift-wrapped (NIP-17) to the merchant, with STRING type tags and
 *    the order as JSON content (engine/shop/checkout-session/place-order.ts; schema in
 *    protocol/orders/order-schema.ts). Tags: p, type=order, order, amount, currency=SATS, item...,
 *    shipping. Item prices are per-unit sats; shippingAddress.country must be ISO alpha-2.
 *  - Payment proof: kind 16 type=payment_proof, gift-wrapped, invoice + preimage in JSON
 *    (engine/shop/order-publish.ts buildPaymentProofRumor). Conduit never sends kind 17.
 *  - Merchant replies: kind 16 type=payment_request (bolt11 in JSON `invoice`), status_update
 *    (status tag or JSON), shipping_update (tracking/carrier) — all gift-wrapped to the buyer.
 *
 * Nothing in this dialect is public: every event is a private (gift-wrapped) rumor.
 */
import { KIND } from '../model';
import type { OrderDraft } from '../order';
import type { MarketAdapter, OrderUpdate, PaymentProof, PlannedEvent } from './types';

export function orderPayload(d: OrderDraft): Record<string, unknown> {
  const physical = d.lines.some((l) => l.format === 'physical');
  const payload: Record<string, unknown> = {
    id: d.orderId,
    merchantPubkey: d.merchant,
    buyerPubkey: d.buyer,
    buyerIdentityKind: 'signed_in',
    items: d.lines.map((l) => ({
      productId: l.address,
      title: l.title.slice(0, 200),
      format: l.format,
      fulfillment: { type: l.format === 'digital' ? 'digital' : 'shipping' },
      quantity: l.quantity,
      priceAtPurchase: l.unitSats,
      currency: 'SATS',
      ...(l.format === 'physical' && d.shipping ? { shippingOptionId: d.shipping.coord } : {}),
      ...(l.listed.currency !== 'SATS' ? { sourcePrice: { amount: l.listed.amount, currency: l.listed.currency, normalizedCurrency: l.listed.currency } } : {}),
    })),
    // Conduit's checkout puts the order total (items + shipping) here.
    subtotal: d.totalSats,
    currency: 'SATS',
    shippingCostSats: physical ? d.shippingSats : 0,
    shippingCostStatus: physical ? 'priced' : 'not_required',
    createdAt: d.createdAt * 1000,
  };
  if (d.delivery) {
    payload.shippingAddress = {
      name: d.delivery.name,
      street: [d.delivery.street, d.delivery.extra].filter(Boolean).join(', '),
      city: d.delivery.city,
      ...(d.delivery.state ? { state: d.delivery.state } : {}),
      postalCode: d.delivery.postcode,
      country: d.delivery.country,
    };
  }
  const contact = [d.delivery?.email && `Email: ${d.delivery.email}`, d.delivery?.phone && `Phone: ${d.delivery.phone}`].filter(Boolean).join('\n');
  const note = [d.note, contact].filter(Boolean).join('\n');
  if (note) payload.note = note;
  return payload;
}

export function orderRumor(d: OrderDraft): PlannedEvent['template'] {
  const tags: string[][] = [
    ['p', d.merchant], ['type', 'order'], ['order', d.orderId], ['amount', String(d.totalSats)], ['currency', 'SATS'],
  ];
  for (const l of d.lines) {
    tags.push(['item', l.address, String(l.quantity)]);
    if (l.format === 'physical' && d.shipping) tags.push(['shipping', d.shipping.coord]);
  }
  return { kind: KIND.ORDER, created_at: d.createdAt, content: JSON.stringify(orderPayload(d)), tags };
}

export function paymentProofRumor(d: OrderDraft, proof: PaymentProof, now = Math.floor(Date.now() / 1000)): PlannedEvent['template'] {
  return {
    kind: KIND.ORDER,
    created_at: Math.max(now, d.createdAt),
    tags: [['p', d.merchant], ['type', 'payment_proof'], ['order', d.orderId], ['amount', String(proof.amountSats)], ['currency', 'SATS'], ['rail', 'lightning']],
    content: JSON.stringify({
      version: 1, orderId: d.orderId, rail: 'lightning', action: 'private_checkout', amount: proof.amountSats, currency: 'SATS',
      invoice: proof.invoice, preimage: proof.preimage, source: 'external',
    }),
  };
}

const tag = (tags: string[][], name: string): string | undefined => tags.find((t) => t[0] === name)?.[1];
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

const TYPES: Record<string, OrderUpdate['type']> = {
  order: 'order', payment_request: 'payment_request', status_update: 'status', shipping_update: 'shipping',
  receipt: 'receipt', payment_proof: 'receipt', message: 'message',
};

export const conduitAdapter: MarketAdapter = {
  market: 'conduit',
  label: 'Conduit Market',
  orderEvents(d) {
    return [{ label: 'Order with delivery details, encrypted to the shop', audience: 'private', recipient: d.merchant, template: orderRumor(d), personal: !!d.delivery }];
  },
  paymentEvents(d, proof) {
    return [{ label: 'Payment proof, encrypted to the shop', audience: 'private', recipient: d.merchant, template: paymentProofRumor(d, proof), personal: false }];
  },
  parse(ev) {
    if (ev.kind !== KIND.ORDER) return null;
    const type = TYPES[tag(ev.tags, 'type') ?? ''];
    if (!type) return null;
    let json: Record<string, unknown> = {};
    if (ev.content.length < 64_000) {
      try { const v = JSON.parse(ev.content) as unknown; if (v && typeof v === 'object') json = v as Record<string, unknown>; } catch { /* plain text */ }
    }
    const orderId = tag(ev.tags, 'order') ?? str(json.orderId, 128) ?? str(json.id, 128);
    if (!orderId || orderId.length > 128) return null;
    const amount = Number(tag(ev.tags, 'amount') ?? json.amount);
    const update: OrderUpdate = { orderId, type, from: ev.pubkey, at: ev.created_at };
    if (Number.isFinite(amount) && amount > 0) update.amountSats = Math.round(amount);
    const status = tag(ev.tags, 'status') ?? str(json.status, 40);
    if (status) update.status = status;
    if (type === 'payment_request') {
      const invoice = (str(json.invoice, 4096) ?? ev.content.trim()).toLowerCase().replace(/^lightning:/, '');
      if (/^(lnbc|lntb|lnbcrt)[0-9a-z]+$/.test(invoice)) update.invoice = invoice;
    }
    const tracking = tag(ev.tags, 'tracking') ?? str(json.trackingNumber, 120);
    if (tracking) update.tracking = tracking;
    const carrier = tag(ev.tags, 'carrier') ?? str(json.carrier, 60);
    if (carrier) update.carrier = carrier;
    const note = str(json.note, 500) ?? (type === 'message' ? str(ev.content, 500) : undefined);
    if (note) update.note = note;
    return update;
  },
};
