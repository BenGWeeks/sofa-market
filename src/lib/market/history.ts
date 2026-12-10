/**
 * Orders placed from this TV, kept in its browser storage. This is also what makes ordering
 * survive a restart: everything still to be sent is in here (`outbox`), already encrypted, so
 * sending again always sends the very same message and can never place a second order.
 *
 * NEVER in here in readable form: the delivery name, address, email or phone, the buyer's note,
 * or what the shop wrote. Only the listed fields are accepted (see `assertSafe`).
 */
import type { NostrEvent } from 'nostr-tools/core';
import { GIFT_WRAP_KIND, looksLikeNip44 } from '../nostr/giftwrap';
import { statusLabel, type OrderStatus, type ShippingStatus } from './gamma';
import type { Price } from './model';
import type { OrderDraft } from './order';

/** A sealed, gift-wrapped message on its way out. */
export interface Outgoing {
  what: 'order' | 'payment-request' | 'receipt' | 'cancel' | 'message';
  to: 'shop' | 'me';
  wrap: NostrEvent;
}

/** The shop's own payment request (type 2). */
export interface ShopRequest {
  /** The message's id. */
  id: string;
  amountSats: number;
  /** An invoice or a lightning address; '' if the shop only offers something else. */
  lightning: string;
  expiresAt: number | null;
  /** The amount is the one agreed at checkout, or the buyer has said yes to the new one. */
  agreed: boolean;
}

/** An invoice that passed every check, for the QR code. */
export interface PaymentDue {
  source: 'shop-request' | 'lightning-address';
  invoice: string;
  paymentHash: string;
  amountSats: number;
  /** Unix seconds. */
  expiresAt: number;
  offeredAt: number;
  verifyUrl?: string;
}

export interface OrderRecord {
  orderId: string;
  merchant: string;
  buyer: string;
  createdAt: number;
  /** What the buyer agreed to at checkout. */
  totalSats: number;
  /** `listed` is the listing's own price when ordered (for "Buy again"; older records lack it). */
  lines: { address: string; title: string; quantity: number; listed?: Price }[];
  /** 'dry-run' records are kept so the flow can be practised; they were never sent. */
  mode: 'dry-run' | 'live';
  /** 'sending' until a relay in the shop's inbox list has taken the order. */
  stage: 'sending' | 'sent';
  /** Who makes the invoice, from the shop's `payment_preference`. */
  pays: 'shop-request' | 'lightning-address';
  outbox: Outgoing[];
  /** The shop has answered something about this order. */
  answered?: boolean;
  request?: ShopRequest;
  /** Requests the buyer said no to. */
  declined?: string[];
  payment?: PaymentDue;
  /** Why the latest payment request can't be paid here. Our own words, never the shop's. */
  problem?: string;
  paidAt?: number;
  paidHow?: 'proof' | 'provider' | 'shop' | 'buyer';
  /** Kept only until the receipt has gone out. */
  preimage?: string;
  receipt?: 'pending' | 'sent';
  cancelled?: 'buyer' | 'shop';
  cancelledAt?: number;
  cancelNotice?: 'pending' | 'sent';
  status?: OrderStatus | ShippingStatus;
}

export interface HistoryStore { load(): unknown; save(records: OrderRecord[]): void }

export const localHistoryStore = (key = 'sofa-market:orders'): HistoryStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; } },
  save: (r) => localStorage.setItem(key, JSON.stringify(r)),
});

const FIELDS = new Set<string>([
  'orderId', 'merchant', 'buyer', 'createdAt', 'totalSats', 'lines', 'mode', 'stage', 'pays', 'outbox', 'answered', 'request', 'declined', 'payment',
  'problem', 'paidAt', 'paidHow', 'preimage', 'receipt', 'cancelled', 'cancelledAt', 'cancelNotice', 'status',
] satisfies (keyof OrderRecord)[]);

function assertSafe(r: OrderRecord): void {
  for (const k of Object.keys(r)) if (!FIELDS.has(k)) throw new Error(`Order records must not store ${k}`);
  for (const o of r.outbox) if (o.wrap.kind !== GIFT_WRAP_KIND || !looksLikeNip44(o.wrap.content)) throw new Error('Order records must not store a message that isn’t encrypted');
}

export function recordFromDraft(d: OrderDraft, mode: OrderRecord['mode'], pays: OrderRecord['pays'], outbox: Outgoing[] = []): OrderRecord {
  return {
    orderId: d.orderId, merchant: d.merchant, buyer: d.buyer, createdAt: d.createdAt, totalSats: d.totalSats,
    lines: d.lines.map((l) => ({ address: l.address, title: l.title, quantity: l.quantity, listed: { amount: l.listed.amount, currency: l.listed.currency } })),
    mode, stage: 'sending', pays, outbox,
  };
}

/** Fill in what older versions didn't store, and drop what this one doesn't use. */
function revive(v: unknown): OrderRecord | null {
  const r = v as OrderRecord;
  if (!r || typeof r !== 'object' || typeof r.orderId !== 'string' || typeof r.merchant !== 'string' || !Array.isArray(r.lines) || typeof r.totalSats !== 'number') return null;
  const known = Object.fromEntries(Object.entries(r).filter(([k]) => FIELDS.has(k))) as unknown as OrderRecord;
  return { ...known, mode: r.mode === 'live' ? 'live' : 'dry-run', stage: r.stage === 'sending' ? 'sending' : 'sent', pays: r.pays ?? 'shop-request', outbox: Array.isArray(r.outbox) ? r.outbox : [] };
}

export const MAX_RECORDS = 200;

/** Where an order is, in a few words for the list and the order's own page. */
export function progress(r: OrderRecord, now = Date.now() / 1000): string {
  if (r.mode !== 'live') return 'Not sent';
  if (r.cancelled) return r.cancelled === 'shop' ? 'Cancelled by the shop' : 'Cancelled';
  if (r.stage === 'sending') return 'Not delivered yet';
  if (r.paidAt) return r.status && r.status !== 'pending' ? statusLabel(r.status) : 'Paid';
  if (r.payment) return r.payment.expiresAt > now ? 'Ready to pay' : 'The invoice has run out';
  return r.answered ? 'The shop has answered' : 'Waiting for the shop';
}

/** Something is still to be sent or found out, without the buyer doing anything. */
export const hasWork = (r: OrderRecord): boolean => r.mode === 'live' && (r.outbox.length > 0 || r.receipt === 'pending' || r.cancelNotice === 'pending');

export class OrderHistory {
  records: OrderRecord[];

  constructor(private readonly store?: HistoryStore) {
    const loaded = store?.load();
    this.records = Array.isArray(loaded) ? loaded.map(revive).filter((r): r is OrderRecord => r !== null) : [];
  }

  get(orderId: string): OrderRecord | undefined {
    return this.records.find((r) => r.orderId === orderId);
  }

  /** Saves first: if the browser can't store it, this throws and nothing has changed. */
  private commit(next: OrderRecord[]): void {
    this.store?.save(next);
    this.records = next;
  }

  add(r: OrderRecord): void {
    assertSafe(r);
    if (this.get(r.orderId)) throw new Error('That order has already been placed.');
    const all = [r, ...this.records];
    // Make room by dropping the oldest, but never one that still has something to send.
    for (let i = all.length - 1; all.length > MAX_RECORDS && i > 0; i--) if (!hasWork(all[i]!)) all.splice(i, 1);
    this.commit(all);
  }

  /** Change one record. A field set to undefined is removed. */
  update(orderId: string, patch: Partial<OrderRecord>): OrderRecord {
    const r = this.get(orderId);
    if (!r) throw new Error('That order is no longer on this TV.');
    const next = { ...r, ...patch };
    for (const k of Object.keys(next) as (keyof OrderRecord)[]) if (next[k] === undefined) delete next[k];
    assertSafe(next);
    this.commit(this.records.map((x) => (x === r ? next : x)));
    return next;
  }

  remove(orderId: string): void {
    this.commit(this.records.filter((r) => r.orderId !== orderId));
  }
}
