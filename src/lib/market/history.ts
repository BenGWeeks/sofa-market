/**
 * Orders placed from this TV, kept in its browser storage. This is also what makes ordering
 * survive a restart: everything still to be sent is in here (`outbox`), already encrypted, so
 * sending again always sends the very same message and can never place a second order.
 *
 * NEVER in here in readable form: the delivery name, address, email or phone, the buyer's note,
 * or what the shop wrote. Only the listed fields are accepted (see `assertSafe`).
 *
 * Three different things are kept apart, because only the last one is proof:
 *  - what the shop says      orderStatus, shippingStatus
 *  - what somebody reports   an attempt's `saidPaidAt` (the buyer), `settledAt` (the provider)
 *  - what is proven          an attempt's `provenAt`: we hold the preimage of that very invoice
 */
import type { NostrEvent } from 'nostr-tools/core';
import { GIFT_WRAP_KIND, looksLikeNip44 } from '../nostr/giftwrap';
import { statusLabel, type OrderStatus, type ShippingStatus } from './gamma';
import type { Price } from './model';
import type { OrderDraft } from './order';

/** A sealed, gift-wrapped message on its way out. */
export interface Outgoing {
  what: 'order' | 'payment-request' | 'receipt' | 'paid' | 'cancel' | 'message';
  to: 'shop' | 'me';
  wrap: NostrEvent;
  /** The invoice it is about (its payment hash). */
  hash?: string;
}

/** When a message was written, and its id to break a tie: tells newer from older for good. */
export type Mark = [at: number, id: string];
export const isNewer = (a: Mark, b: Mark | undefined): boolean => !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** The shop's own payment request (type 2). */
export interface ShopRequest {
  /** The message's id, and when it was written. */
  id: string;
  at: number;
  amountSats: number;
  /** An invoice or a lightning address; '' if the shop only offers something else. */
  lightning: string;
  expiresAt: number | null;
  /** The buyer has agreed to this amount: at checkout, or since. */
  agreed: boolean;
}

/** One invoice that passed every check and was offered for payment. Never forgotten while it might still be paid. */
export interface PaymentAttempt {
  /** Its payment hash: what ties a proof to this invoice and no other. */
  hash: string;
  source: 'shop-request' | 'lightning-address';
  invoice: string;
  amountSats: number;
  /** Unix seconds. */
  expiresAt: number;
  offeredAt: number;
  /** The node that signed the invoice. */
  payee: string;
  /** For an invoice from a lightning address: whose, and what they say it is for. */
  provider?: { host: string; description: string };
  verifyUrl?: string;
  /** The buyer says they haven't paid it. Their word: it is still checked. */
  notPaid?: true;
  saidPaidAt?: number;
  /** The provider says it was paid, without a proof. */
  settledAt?: number;
  provenAt?: number;
  /** Kept only until the receipt has gone out. */
  preimage?: string;
  /** The proof-bearing receipt (kind 17), only ever after `provenAt`. */
  receipt?: 'pending' | 'sent';
  /** The ordinary message saying "I've paid" (kind 14). */
  notice?: 'pending' | 'sent';
}

export interface OrderRecord {
  orderId: string;
  merchant: string;
  buyer: string;
  createdAt: number;
  /** What the buyer agreed to at checkout, and the amount they have agreed to since. */
  totalSats: number;
  agreedSats?: number;
  /** Delivery couldn't be priced here: the shop has to say what the order costs. */
  quote?: true;
  /** `listed` is the listing's own price when ordered (for "Buy again"; older records lack it). */
  lines: { address: string; title: string; quantity: number; listed?: Price }[];
  /** 'dry-run' records are kept so the flow can be practised; they were never sent. */
  mode: 'dry-run' | 'live';
  /** The cart it was made from (see cart.ts). */
  cartRev?: string;
  /** 'sending' until a relay in the shop's inbox list has taken the order. */
  stage: 'sending' | 'sent';
  /** Who makes the invoice, from the shop's `payment_preference`. */
  pays: 'shop-request' | 'lightning-address';
  outbox: Outgoing[];
  /** The shop has answered something about this order. */
  answered?: true;
  /** The newest message of each sort that was acted on. An older one never is, not even after a restart. */
  heard?: { request?: Mark; status?: Mark; shipping?: Mark };
  orderStatus?: OrderStatus;
  shippingStatus?: ShippingStatus;
  request?: ShopRequest;
  attempts: PaymentAttempt[];
  /** The attempt on screen (its hash). */
  current?: string;
  /** Why the latest payment request can't be paid here. Our own words, never the shop's. */
  problem?: string;
  cancelled?: 'buyer' | 'shop';
  cancelledAt?: number;
  cancelNotice?: 'pending' | 'sent';
}

/** A checkout under way: the order id it will have, so starting again doesn't make another order. */
export interface Intent { merchant: string; cartRev: string; orderId: string }

export interface Saved { v: 2; orders: OrderRecord[]; intents: Intent[] }
export interface HistoryStore { load(): unknown; save(all: Saved): void }

export const localHistoryStore = (key = 'sofa-market:orders'): HistoryStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (all) => localStorage.setItem(key, JSON.stringify(all)),
});

// --- what an order's payments add up to ---------------------------------------------------------

/** An invoice can be paid in its last second and settle later. It is watched for this long after it runs out. */
export const WATCH_S = 24 * 3600;

export const currentOf = (r: OrderRecord): PaymentAttempt | undefined => r.attempts.find((a) => a.hash === r.current);
export const provenOf = (r: OrderRecord): PaymentAttempt[] => r.attempts.filter((a) => a.provenAt);
/** Somebody says it has been paid, and nothing proves it. (Not if the buyer has heard that and says otherwise.) */
export const reportedOf = (r: OrderRecord): PaymentAttempt[] => r.attempts.filter((a) => !a.provenAt && !a.notPaid && (a.settledAt || a.saidPaidAt));
export const mightSettle = (a: PaymentAttempt, now: number): boolean => !a.provenAt && now < a.expiresAt + WATCH_S;
/** Invoices that may have been paid, as far as anybody here knows: no other is shown until the buyer says. */
export const inDoubt = (r: OrderRecord, now: number, except = ''): PaymentAttempt[] =>
  r.attempts.filter((a) => a.hash !== except && !a.notPaid && !a.provenAt && (a.settledAt || a.saidPaidAt || mightSettle(a, now)));

const SAYS_PAID: ReadonlySet<OrderStatus> = new Set(['confirmed', 'processing', 'completed']);
/** The shop's status says it has its money, and it hasn't asked for any since. Its word, not proof. */
export function shopSaysPaid(r: OrderRecord): boolean {
  if (!r.orderStatus || !SAYS_PAID.has(r.orderStatus)) return false;
  return r.heard!.status![0] >= Math.max(r.request?.at ?? 0, currentOf(r)?.offeredAt ?? 0);
}

/** Is this order still to be paid, as far as anybody says? */
export const isOpen = (r: OrderRecord): boolean => r.mode === 'live' && !r.cancelled && !provenOf(r).length && !shopSaysPaid(r);

/** The message that has to reach the shop before its invoice may be shown. */
export const untold = (r: OrderRecord, hash: string): boolean => r.outbox.some((o) => o.what === 'payment-request' && o.to === 'shop' && o.hash === hash);

/** The one invoice that may be on screen as something to pay, or null. Every reason not to is here. */
export function payable(r: OrderRecord, now: number): PaymentAttempt | null {
  const a = currentOf(r);
  if (!a || !isOpen(r) || r.stage !== 'sent' || a.expiresAt <= now || a.saidPaidAt || a.settledAt) return null;
  return untold(r, a.hash) || inDoubt(r, now, a.hash).length ? null : a;
}

/** Where an order is, in a few words for the list and the order's own page. */
export function progress(r: OrderRecord, now = Date.now() / 1000): string {
  if (r.mode !== 'live') return 'Not sent';
  if (r.cancelled) return r.cancelled === 'shop' ? 'Cancelled by the shop' : 'Cancelled';
  if (r.stage === 'sending') return 'Not delivered yet';
  if (r.shippingStatus) return statusLabel(r.shippingStatus);
  if (r.orderStatus && r.orderStatus !== 'pending') return statusLabel(r.orderStatus);
  if (provenOf(r).length) return 'Paid';
  const said = reportedOf(r);
  if (said.length) return said.some((a) => a.settledAt) ? 'Reported paid' : 'You said it’s paid';
  if (payable(r, now)) return 'Ready to pay';
  const a = currentOf(r);
  if (a && a.expiresAt <= now) return 'The invoice has run out';
  return r.answered ? 'The shop has answered' : 'Waiting for the shop';
}

/** Something is still to be sent, without the buyer doing anything. */
export const hasWork = (r: OrderRecord): boolean => r.mode === 'live' && (r.outbox.length > 0 || r.cancelNotice === 'pending' || r.attempts.some((a) => a.receipt === 'pending' || a.notice === 'pending'));

/** Nothing more is expected for three months: long enough for any parcel. */
const SETTLED_AFTER_S = 90 * 24 * 3600;
/** Nothing is waited for any more, so it may make room for a new one. */
export const isFinished = (r: OrderRecord, now: number): boolean => r.mode !== 'live'
  || (!hasWork(r) && !r.attempts.some((a) => mightSettle(a, now)) && (!!r.cancelled || r.shippingStatus === 'delivered' || r.orderStatus === 'completed' || now - r.createdAt > SETTLED_AFTER_S));

/** Orders belong to the key that placed them. Practice orders made before signing in are everybody's. */
export const ordersOf = (records: OrderRecord[], pubkey: string, preview: string): OrderRecord[] =>
  records.filter((r) => r.buyer === (pubkey || preview) || (r.mode !== 'live' && r.buyer === preview));

// --- storage ------------------------------------------------------------------------------------

const FIELDS = new Set<string>([
  'orderId', 'merchant', 'buyer', 'createdAt', 'totalSats', 'agreedSats', 'quote', 'lines', 'mode', 'cartRev', 'stage', 'pays', 'outbox', 'answered', 'heard',
  'orderStatus', 'shippingStatus', 'request', 'attempts', 'current', 'problem', 'cancelled', 'cancelledAt', 'cancelNotice',
] satisfies (keyof OrderRecord)[]);
const ATTEMPT_FIELDS = new Set<string>([
  'hash', 'source', 'invoice', 'amountSats', 'expiresAt', 'offeredAt', 'payee', 'provider', 'verifyUrl', 'notPaid', 'saidPaidAt', 'settledAt', 'provenAt', 'preimage', 'receipt', 'notice',
] satisfies (keyof PaymentAttempt)[]);

function assertSafe(r: OrderRecord): void {
  for (const k of Object.keys(r)) if (!FIELDS.has(k)) throw new Error(`Order records must not store ${k}`);
  for (const a of r.attempts) {
    for (const k of Object.keys(a)) if (!ATTEMPT_FIELDS.has(k)) throw new Error(`Order records must not store ${k}`);
    if (a.receipt && !a.provenAt) throw new Error('There is no receipt without proof of payment');
  }
  for (const o of r.outbox) if (o.wrap.kind !== GIFT_WRAP_KIND || !looksLikeNip44(o.wrap.content)) throw new Error('Order records must not store a message that isn’t encrypted');
}

export function recordFromDraft(d: OrderDraft, mode: OrderRecord['mode'], pays: OrderRecord['pays'], cartRev: string, outbox: Outgoing[] = []): OrderRecord {
  return {
    orderId: d.orderId, merchant: d.merchant, buyer: d.buyer, createdAt: d.createdAt, totalSats: d.totalSats, ...(d.quote ? { quote: true as const } : {}),
    lines: d.lines.map((l) => ({ address: l.address, title: l.title, quantity: l.quantity, listed: { amount: l.listed.amount, currency: l.listed.currency } })),
    mode, cartRev, stage: 'sending', pays, outbox, attempts: [],
  };
}

/**
 * Orders from before attempts were kept (version 1) could only ever be practice: ordering has
 * been switched off in every released version. So that is what they become, with nothing to send or pay.
 */
function revive(v: unknown, version: number): OrderRecord | null {
  const r = v as OrderRecord;
  if (!r || typeof r !== 'object' || typeof r.orderId !== 'string' || typeof r.merchant !== 'string' || typeof r.buyer !== 'string' || !Array.isArray(r.lines) || typeof r.totalSats !== 'number') return null;
  if (version < 2) return { orderId: r.orderId, merchant: r.merchant, buyer: r.buyer, createdAt: Number(r.createdAt) || 0, totalSats: r.totalSats, lines: r.lines, mode: 'dry-run', stage: 'sending', pays: 'shop-request', outbox: [], attempts: [] };
  if (!Array.isArray(r.outbox) || !Array.isArray(r.attempts)) return null;
  return Object.fromEntries(Object.entries(r).filter(([k]) => FIELDS.has(k))) as unknown as OrderRecord;
}

export const MAX_RECORDS = 200;
const MAX_INTENTS = 50;

export class OrderHistory {
  records: OrderRecord[];
  private intents: Intent[];

  constructor(private readonly store?: HistoryStore, private readonly now: () => number = () => Date.now() / 1000) {
    const loaded = store?.load() as Partial<Saved> | unknown[] | null | undefined;
    const version = Array.isArray(loaded) ? 1 : Number(loaded?.v ?? 2), list = Array.isArray(loaded) ? loaded : loaded?.orders;
    this.records = Array.isArray(list) ? list.map((r) => revive(r, version)).filter((r): r is OrderRecord => r !== null) : [];
    const intents = Array.isArray(loaded) ? [] : loaded?.intents;
    this.intents = Array.isArray(intents) ? intents.filter((i) => [i?.merchant, i?.cartRev, i?.orderId].every((x) => typeof x === 'string')) : [];
  }

  get(orderId: string): OrderRecord | undefined {
    return this.records.find((r) => r.orderId === orderId);
  }

  /** Saves first, all of it in one write: if the browser can't store it, this throws and nothing has changed. */
  private commit(orders: OrderRecord[], intents = this.intents): void {
    this.store?.save({ v: 2, orders, intents });
    this.records = orders;
    this.intents = intents;
  }

  /** The order id for checking out this version of a shop's cart: the same one however often it is asked for. */
  intend(merchant: string, cartRev: string): string {
    const had = this.intents.find((i) => i.merchant === merchant && i.cartRev === cartRev);
    if (had) return had.orderId;
    const made: Intent = { merchant, cartRev, orderId: crypto.randomUUID() };
    this.commit(this.records, [made, ...this.intents.filter((i) => i.merchant !== merchant)].slice(0, MAX_INTENTS));
    return made.orderId;
  }

  /** A real order was made from this version of a cart, so that cart is spent. */
  spent(cartRev: string): boolean {
    return !!cartRev && this.records.some((r) => r.mode === 'live' && r.cartRev === cartRev);
  }

  /** Store a new order and use up its intent, in the same write. */
  add(r: OrderRecord): void {
    assertSafe(r);
    if (this.get(r.orderId)) throw new Error('That order has already been placed.');
    if (r.mode === 'live' && this.spent(r.cartRev ?? '')) throw new Error('This cart has already been ordered.');
    const all = [r, ...this.records], now = this.now();
    // Make room by dropping the oldest finished ones, and never one that anything is still expected of.
    for (let i = all.length - 1; all.length > MAX_RECORDS && i > 0; i--) if (isFinished(all[i]!, now)) all.splice(i, 1);
    this.commit(all, this.intents.filter((i) => i.orderId !== r.orderId));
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
