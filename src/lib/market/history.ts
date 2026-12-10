/**
 * Orders placed from this TV, kept in its browser storage. This is also what makes ordering
 * survive a restart: everything still to be sent is in here (`outbox`), already encrypted, so
 * sending again always sends the very same message and can never place a second order.
 *
 * NEVER in here in readable form: the delivery name, address, email or phone, the buyer's note,
 * or what the shop wrote. Only the listed fields are accepted (see `assertSafe`). What was bought,
 * the amounts and the invoices ARE readable, and stay until the browser's storage is cleared.
 *
 * Four different things are kept apart, because only the last one is proof:
 *  - what the shop says      orderStatus, shippingStatus
 *  - what the buyer says     an invoice's `saidPaidAt`, `notPaid`
 *  - what the provider says  an invoice's `settledAt`
 *  - what is proven          an invoice's `provenAt`: we hold the preimage of that very invoice
 *
 * What an order is waiting for is never stored: `stepOf` works it out from the above.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { GIFT_WRAP_KIND, looksLikeNip44 } from '../nostr/giftwrap';
import { statusLabel, type OrderStatus, type ShippingStatus } from './gamma';
import { OTHER_WINDOW } from './lock';
import type { Price } from './model';
import type { OrderDraft } from './order';

/** A sealed, gift-wrapped message on its way out. */
export interface Outgoing {
  what: 'order' | 'payment-request' | 'receipt' | 'paid' | 'unpaid' | 'cancel' | 'message';
  to: 'shop' | 'me';
  wrap: NostrEvent;
  /** The invoice it is about (its payment hash). */
  hash?: string;
  /** Saved right before its first try at a relay: from then on the shop may have it, answer or not. */
  tried?: true;
  /** A buyer's copy: the id of the shop's wrap it is a copy of. It goes or stays with that wrap, wherever it is queued. */
  of?: string;
}

/**
 * The buyer's copy of a notice whose shop wrap is signed and saved, still to be signed itself. Only the
 * ids are kept, never the message: it is made again from the order's own saved facts (see orders.ts),
 * and `rumor` says it is the very message the shop got. It goes once the buyer's wrap is saved in its
 * place, and only then; or with a shop wrap that is let go before it was ever tried.
 */
export interface CopyOwed {
  what: 'receipt' | 'paid' | 'unpaid' | 'cancel';
  hash?: string;
  /** When the message was written: the buyer's copy carries the same time, so the two are one message. */
  at: number;
  /** The inner (unsigned) message's id, the same in both copies. */
  rumor: string;
  /** The shop's wrap it goes with. */
  shopWrap: string;
}

/** When a message was written, and its id to break a tie: tells newer from older for good. */
export type Mark = [at: number, id: string];
export const isNewer = (a: Mark, b: Mark | undefined): boolean => !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** The shop's newest payment request (type 2), whatever is on screen. Only a newer one replaces it. */
export interface ShopRequest {
  /** The message's id, and when it was written. */
  id: string;
  at: number;
  amountSats: number;
  /** An invoice or a lightning address; '' if the shop only offers something else. */
  lightning: string;
  expiresAt: number | null;
  /** The buyer's word on this amount; 'agreed' by itself if it is the one they agreed to last. */
  answer?: 'agreed' | 'declined';
}

/** One invoice that passed every check and was offered for payment. Never changed, and never forgotten. */
export interface PaymentAttempt {
  /** Its payment hash: what ties a proof to this invoice. It belongs to this one, on this order, for good. */
  hash: string;
  invoice: string;
  amountSats: number;
  /** The invoice's own expiry (Unix seconds): until then a wallet can pay it, whatever the shop has said since. */
  expiresAt: number;
  offeredAt: number;
  /** The shop's request (its message id) that this is for. None if it was made from the shop's lightning address without one. */
  requestId?: string;
  /** The node that signed the invoice. */
  payee: string;
  /** For an invoice from a lightning address: whose, and what they say it is for. */
  provider?: { host: string; description: string };
  verifyUrl?: string;
  /** The buyer says, after it ran out, that they didn't pay it. */
  notPaid?: true;
  saidPaidAt?: number;
  /** The provider says it was paid, without a proof. */
  settledAt?: number;
  provenAt?: number;
  /** Kept only until the receipt has gone out, to the shop and the buyer's own copy. */
  preimage?: string;
  /** The proof-bearing receipt (kind 17), only ever after `provenAt`. */
  receipt?: 'pending' | 'sent';
  /** The ordinary message saying "I've paid" (kind 14). "tried": a relay may have it, without saying so. */
  notice?: 'pending' | 'tried' | 'sent';
  /** "I didn't pay it" after "I've paid" may have reached the shop: the message that puts it right (kind 14). */
  correction?: 'pending' | 'sent';
  /** "I didn't pay it" is waiting for the provider's last word: no correction goes out before it. */
  verifying?: true;
  /**
   * "I've paid" reached the shop, or may have (`notice` says so until then). Saved when the buyer takes the claim
   * back, it stays through whatever the provider says next: only a correction the shop's relay took clears it.
   */
  toldPaid?: true;
  /** The provider has said it was paid since the buyer said it wasn't: the correction waits for the buyer's answer. */
  reopened?: true;
  /**
   * A shop relay took "I've paid", and no correction has been tried since: the shop's latest word from the buyer
   * on this invoice is, for sure, that it was paid.
   */
  paidAccepted?: true;
}

export interface OrderRecord {
  orderId: string;
  merchant: string;
  buyer: string;
  createdAt: number;
  /** What the buyer agreed to at checkout, and the amount they have agreed to since. */
  totalSats: number;
  agreedSats?: number;
  /** `listed` is the listing's own price when ordered (for "Buy again"; older records lack it). */
  lines: { address: string; title: string; quantity: number; listed?: Price }[];
  /** 'dry-run': practice, never sent. 'unclear': made live by an older version that didn't keep enough to go on with. */
  mode: 'dry-run' | 'live' | 'unclear';
  /** The cart it was made from (see cart.ts). */
  cartRev?: string;
  /** 'sending' until a relay in the shop's inbox list has taken the order. */
  stage: 'sending' | 'sent';
  /** Who makes the invoice, from the shop's `payment_preference`. */
  pays: 'shop-request' | 'lightning-address';
  outbox: Outgoing[];
  /** The shop has answered something about this order. */
  answered?: true;
  /** The newest status messages acted on. An older one never is, not even after a restart. */
  heard?: { status?: Mark; shipping?: Mark };
  orderStatus?: OrderStatus;
  shippingStatus?: ShippingStatus;
  request?: ShopRequest;
  /** Every invoice ever offered for this order, oldest first. */
  attempts: PaymentAttempt[];
  /** Why there is no invoice to show. Our own words, never the shop's. */
  problem?: string;
  cancelled?: 'buyer' | 'shop';
  cancelledAt?: number;
  cancelNotice?: 'pending' | 'sent';
  /** When the buyer said "I've received it" (their word, kept on this TV only). */
  receivedAt?: number;
  /** When the buyer closed it on this TV, unable to cancel it (their choice, kept here, sent nowhere). */
  closedAt?: number;
  /** When this TV first read the shop's "completed". It stays completed, whatever the shop says after. */
  completedAt?: number;
  /** Buyer's copies still to be signed (see CopyOwed). */
  copiesOwed?: CopyOwed[];
}

/** A checkout under way: the order id it will have, so starting again doesn't make another order. */
export interface Intent { merchant: string; cartRev: string; orderId: string }

export interface Saved { v: 3; orders: OrderRecord[]; intents: Intent[] }
export interface HistoryStore {
  load(): unknown;
  save(all: Saved): void;
  /** Keep a copy of what is stored now, as it is: it is in a form this version doesn't fully read. */
  setAside?(): void;
}

export const localHistoryStore = (key = 'sofa-market:orders'): HistoryStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  save: (all) => localStorage.setItem(key, JSON.stringify(all)),
  setAside: () => {
    const raw = localStorage.getItem(key);
    if (raw !== null && localStorage.getItem(`${key}-old`) === null) localStorage.setItem(`${key}-old`, raw);
  },
});

// --- where an order is ----------------------------------------------------------------------------

export const agreedOf = (r: OrderRecord): number => r.agreedSats ?? r.totalSats;
export const provenOf = (r: OrderRecord): PaymentAttempt[] => r.attempts.filter((a) => a.provenAt);
/** Invoices nobody can say are done with: not proven paid, and the buyer hasn't said they weren't. Time alone never ends this. */
export const unresolvedOf = (r: OrderRecord): PaymentAttempt[] => r.attempts.filter((a) => !a.provenAt && !a.notPaid);

/** The shop's status says it has gone on from waiting for payment, and it hasn't asked for any since. Its word, not proof. */
function movedOn(r: OrderRecord): boolean {
  return !!r.orderStatus && ['confirmed', 'processing', 'completed'].includes(r.orderStatus) && r.heard!.status![0] >= (r.request?.at ?? 0);
}

/**
 * Is this invoice what the shop wants paid now, and what the buyer agreed to? Any newer request
 * replaces it, also one for the same amount, as that may want it paid elsewhere. Only a request
 * that names this very invoice once more changes nothing.
 */
export function wanted(r: OrderRecord, a: PaymentAttempt): boolean {
  const { request } = r;
  if (a.amountSats !== agreedOf(r)) return false;
  return request ? request.answer === 'agreed' && (a.requestId === request.id || a.invoice === request.lightning) : !a.requestId;
}

/** The message that has to reach the shop before its invoice may be shown. */
export const untold = (r: OrderRecord, hash: string): boolean => r.outbox.some((o) => o.what === 'payment-request' && o.to === 'shop' && o.hash === hash);

export type Step =
  | 'practice' | 'unclear'
  | 'cancelled' | 'cancelled-reported' | 'cancelled-paid'
  | 'paid' | 'paid-other' | 'closed' | 'received' | 'completed'
  | 'sending' | 'moved-on' | 'reported'
  // There is an unresolved invoice, and no other is offered until it is resolved:
  | 'ran-out' | 'telling' | 'superseded' | 'pay'
  // There is none:
  | 'new-price' | 'declined' | 'stuck' | 'answered' | 'waiting';

/**
 * What an order is waiting for: one answer, in order of importance. A code to pay can be shown in
 * exactly one of them, 'pay', and then only right after the inbox has been read (orders.show).
 */
export function stepOf(r: OrderRecord, now: number): Step {
  if (r.mode !== 'live') return r.mode === 'unclear' ? 'unclear' : 'practice';
  const proven = provenOf(r), a = unresolvedOf(r)[0], reported = !!a && !!(a.saidPaidAt || a.settledAt);
  if (r.cancelled) return proven.length ? 'cancelled-paid' : reported ? 'cancelled-reported' : 'cancelled';
  if (proven.length) return sumOf(proven) === agreedOf(r) ? 'paid' : 'paid-other';
  // Finished, for good: whatever the shop says next is shown, but changes nothing here, and nothing is paid any more.
  if (when(r.closedAt)) return 'closed';
  if (when(r.receivedAt)) return 'received';
  if (completed(r)) return 'completed';
  if (r.stage === 'sending') return 'sending';
  if (movedOn(r)) return 'moved-on';
  if (a) {
    if (reported) return 'reported';
    if (a.expiresAt <= now) return 'ran-out';
    if (untold(r, a.hash)) return 'telling';
    if (!wanted(r, a) || (r.request?.expiresAt ?? Infinity) <= now) return 'superseded';
    return 'pay';
  }
  if (r.request && r.request.answer !== 'agreed') return r.request.answer ? 'declined' : 'new-price';
  if (r.problem) return 'stuck';
  return r.answered ? 'answered' : 'waiting';
}
export const sumOf = (list: PaymentAttempt[]): number => list.reduce((n, a) => n + a.amountSats, 0);

const LABELS: Record<Step, string> = {
  practice: 'Not sent', unclear: 'Needs checking',
  cancelled: 'Cancelled', 'cancelled-reported': 'Payment reported after cancellation', 'cancelled-paid': 'Cancelled, but paid',
  paid: 'Paid', 'paid-other': 'Paid, but not the agreed amount', closed: 'Closed on this TV', received: 'Received', completed: 'Completed',
  sending: 'Not delivered yet', 'moved-on': 'The shop has answered', reported: 'Payment reported',
  'ran-out': 'The invoice has run out', telling: 'Telling the shop', superseded: 'Don’t pay now', pay: 'Waiting for payment',
  'new-price': 'New price from the shop', declined: 'Waiting for new terms', stuck: 'No invoice yet', answered: 'The shop has answered', waiting: 'Waiting for the shop',
};
/** Where an order is, in a few words for the list and the order's own page. */
export function progress(r: OrderRecord, now = Date.now() / 1000): string {
  const step = stepOf(r, now);
  // Once it is paid, or the shop has gone on, what the shop says about it is the news.
  const said = r.shippingStatus ?? (r.orderStatus === 'pending' ? undefined : r.orderStatus);
  const label = step === 'cancelled' && r.cancelled === 'shop' ? 'Cancelled by the shop'
    : when(r.closedAt) ? 'Closed on this TV' : when(r.receivedAt) ? 'Received'
    : (step === 'paid' || step === 'moved-on') && said ? statusLabel(said)
      // Tried, with no answer: it may well be with the shop.
      : step === 'sending' && deliveryOf(r, 'order') === 'unconfirmed' ? 'Delivery not confirmed' : LABELS[step];
  // Finished here, and then the shop cancels: said beside it, and it changes nothing.
  return finished(r) && !r.cancelled && r.orderStatus === 'cancelled' ? `${label} · shop now says: cancelled` : label;
}

/** One live order is open at a time: from placing until it is cancelled, completed, or the buyer has received it. */
/** A time this TV wrote down: anything else stored there is ignored. */
const when = (t: unknown): t is number => Number.isInteger(t) && (t as number) > 0;
/** Kept only as times this TV wrote: anything else is dropped, on loading and on writing. */
const END_FIELDS = ['receivedAt', 'closedAt', 'completedAt'] as const;
const withValidEnds = <T extends Partial<OrderRecord>>(r: T): T => {
  const out = { ...r };
  for (const k of END_FIELDS) if (k in out && !when(out[k])) delete out[k];
  return out;
};
const completed = (r: OrderRecord): boolean => when(r.completedAt) || r.orderStatus === 'completed';
/** Cancelled, completed, received or closed on this TV: for good, whatever comes after. */
export const finished = (r: OrderRecord): boolean => !!r.cancelled || completed(r) || when(r.receivedAt) || when(r.closedAt);
export const isOpen = (r: OrderRecord): boolean => r.mode === 'live' && !finished(r);
/** "Close this order on this TV": for an open order that can no longer be cancelled, such as a paid one. */
export const canClose = (r: OrderRecord, now: number): boolean => isOpen(r) && !canCancel(r, now);
/** "I've received it" is there once the shop has sent it. */
export const canReceive = (r: OrderRecord): boolean => isOpen(r) && (r.shippingStatus === 'shipped' || r.shippingStatus === 'delivered');

/** May an invoice be fetched now? Only if none is unresolved and the shop's latest word is agreed to. */
export const wantsInvoice = (r: OrderRecord, now: number, unasked: boolean): boolean =>
  // And not before the shop has been told that the buyer didn't pay the last one after all.
  !r.attempts.some((a) => a.correction === 'pending') && ['answered', 'waiting'].includes(stepOf(r, now)) && (!!r.request || (r.pays === 'lightning-address' && (!!r.answered || unasked)));

/** Not once it is paid or may have been, or the shop has gone on with an order it sent an invoice for. */
export const canCancel = (r: OrderRecord, now: number): boolean => {
  const step = stepOf(r, now);
  return r.mode === 'live' && !finished(r) && !['paid', 'paid-other', 'reported'].includes(step) && !(step === 'moved-on' && r.attempts.length > 0);
};

/** Something is still to be sent, without the buyer doing anything. */
export const hasWork = (r: OrderRecord): boolean => r.mode === 'live' && (r.outbox.length > 0 || !!r.copiesOwed?.length || r.cancelNotice === 'pending' || r.attempts.some((a) => a.receipt === 'pending' || a.notice === 'pending' || a.correction === 'pending'));
/** Each message the buyer sends the shop about an order. A chat ('message') is named by its shop wrap's id. */
export type ToShop = 'order' | 'payment-request' | 'paid' | 'receipt' | 'unpaid' | 'cancel' | 'message';
/** An order that still hasn't got through by then needs the buyer to say "go on": prices and plans change. */
export const KEEP_TRYING_S = 24 * 3600;
/** Past that, nothing for this order is tried again by itself: only "Send again now" does. */
export const stoppedRetrying = (r: OrderRecord, now: number): boolean => r.stage === 'sending' && !r.cancelled && now - r.createdAt > KEEP_TRYING_S;
export const STOPPED = 'This TV has stopped retrying. Press Send again now.';
/** "This TV keeps trying", or, once it has stopped by itself, that it has. */
export const retrying = (text: string, stopped: boolean): string => (stopped ? text.replace(/This TV keeps trying( for a day)?\./g, STOPPED) : text);
/**
 * Where one message to the shop is: a relay took it ('sent'); tried at a relay that never answered, so it may
 * well be there ('unconfirmed'); or never tried, or clearly refused by every relay, so it isn't ('waiting').
 * Null: there is no such message to send. Every status the buyer reads about a message to the shop comes from
 * here: only 'waiting' may be said not to have arrived.
 */
export function deliveryOf(r: OrderRecord, what: ToShop, hash = ''): 'sent' | 'unconfirmed' | 'waiting' | null {
  const a = r.attempts.find((x) => x.hash === hash);
  const queued = r.outbox.find((o) => o.to === 'shop' && o.what === what && (what === 'cancel' || what === 'order' || (what === 'message' ? o.wrap.id === hash : o.hash === hash)));
  const state = what === 'order' ? (r.stage === 'sent' ? 'sent' : 'pending') : what === 'payment-request' || what === 'message' ? (queued ? 'pending' : undefined)
    : what === 'paid' ? a?.notice : what === 'receipt' ? a?.receipt : what === 'unpaid' ? a?.correction : r.cancelNotice;
  if (!state) return null;
  if (state === 'sent') return 'sent';
  return state === 'tried' || queued?.tried ? 'unconfirmed' : 'waiting';
}
export const UNCONFIRMED = 'Delivery hasn’t been confirmed. This TV keeps trying.';
/**
 * Where each message for the shop that hasn't been taken is, one by one: also one not signed yet (a receipt
 * the phone hasn't signed is 'waiting'). `skip`: one the buyer must answer for first.
 */
export function undelivered(r: OrderRecord, skip: (what: ToShop, hash: string) => boolean = () => false): ('unconfirmed' | 'waiting')[] {
  // A finished order sends only what it still owes (see isOwedNotice): its order, announcements and claims are done
  // with, whatever their last word was. A claim's 'tried' stays, as evidence for a correction, but isn't to come.
  const over = finished(r), retired = (what: ToShop) => over && (what === 'payment-request' || what === 'paid');
  const all = [r.stage === 'sending' && !over ? deliveryOf(r, 'order') : null, deliveryOf(r, 'cancel')];
  for (const a of r.attempts) for (const what of ['payment-request', 'paid', 'receipt', 'unpaid'] as const) if (!retired(what) && !skip(what, a.hash)) all.push(deliveryOf(r, what, a.hash));
  for (const o of r.outbox) if (o.to === 'shop' && o.what === 'message') all.push(deliveryOf(r, 'message', o.wrap.id));
  return all.filter((d): d is 'unconfirmed' | 'waiting' => d === 'unconfirmed' || d === 'waiting');
}
/** What "I've paid" says when it only withdraws a held correction here (see quietWithdrawal). */
export const WITHDRAWN_SURE = 'The shop already has your message that you’ve paid, so pressing this sends nothing new.';
export const WITHDRAWN_UNSURE = 'Withdrawn here, and nothing was sent: this order is finished. The shop may not have your latest answer: enter the proof, or tell them from your Nostr app.';

/**
 * What to say after the buyer's action, from that message's own saved status, read when it is done: never
 * from the rest of the queue. `ok`: the shop's inbox relay took it. null: nothing of its own to say.
 */
export function ownSay(r: OrderRecord | undefined, what: Exclude<ToShop, 'order' | 'payment-request' | 'message'>, hash = ''): { text: string; ok: boolean } | null {
  if (!r) return null;
  // Tried at a relay with no answer: it may well be there. Never tried, or clearly refused: it isn't.
  const tried = deliveryOf(r, what, hash) === 'unconfirmed';
  const later = tried ? UNCONFIRMED : 'It isn’t in the shop’s inbox yet. This TV keeps trying.';
  // With the shop; the buyer's own copy may still be to be signed.
  const copyOwed = !!r.copiesOwed?.some((c) => c.what === (what === 'paid' || what === 'unpaid' || what === 'receipt' ? what : 'cancel') && (what === 'cancel' || c.hash === hash));
  const took = copyOwed ? 'Sent to the shop; your own copy will follow.' : 'The shop’s inbox relay accepted it.';
  if (what === 'cancel') {
    if (r.cancelled === 'shop') return { text: 'The shop had already cancelled this order.', ok: true };
    if (r.cancelled !== 'buyer') return null;
    if (!r.cancelNotice) return { text: 'Cancelled on this TV. The order never reached the shop, so there was nothing to tell it.', ok: true };
    return r.cancelNotice === 'sent' ? { text: `Cancelled. ${took}`, ok: true } : { text: `Cancelled. ${later}`, ok: false };
  }
  if (what === 'receipt') {
    const a = r.attempts.find((x) => x.hash === hash);
    if (!a?.receipt) return null;
    return a.receipt === 'sent' ? { text: `That’s right. ${took}`, ok: true } : { text: `That’s right. ${tried ? 'Delivery of the receipt hasn’t been confirmed. This TV keeps trying.' : 'The receipt isn’t in the shop’s inbox yet. This TV keeps trying.'}`, ok: false };
  }
  const a = r.attempts.find((x) => x.hash === hash), state = what === 'paid' ? a?.notice : a?.correction;
  if (state === 'sent') return { text: took, ok: true };
  return state ? { text: later, ok: false } : null;
}
/**
 * "I've paid" again, about an invoice the provider reopened, changes nothing at the shop: it is only taken back
 * here. On a finished order nothing more is sent; and when a relay took the claim and no correction has been
 * tried since, the shop's latest word is the claim already.
 */
export const quietWithdrawal = (r: OrderRecord, a: PaymentAttempt): boolean => !!a.reopened && (finished(r) || !!a.paidAccepted);
/** A claim of payment stands for this unproven invoice (sent, tried or queued): it can be taken back. */
export const claimStands = (a: PaymentAttempt): boolean => !a.provenAt && !!a.saidPaidAt && !a.correction;

/** "I've paid" may have reached the shop: it went to a relay, whether or not the relay said so. */
export const mayHaveTold = (a: PaymentAttempt): boolean => !!a.toldPaid || a.notice === 'tried' || a.notice === 'sent';

/** Orders belong to the key that placed them. Practice orders made before signing in are everybody's. */
export const ordersOf = (records: OrderRecord[], pubkey: string, preview: string): OrderRecord[] =>
  records.filter((r) => r.buyer === (pubkey || preview) || (r.mode === 'dry-run' && r.buyer === preview));

// --- storage ------------------------------------------------------------------------------------

const FIELDS = new Set<string>([
  'orderId', 'merchant', 'buyer', 'createdAt', 'totalSats', 'agreedSats', 'lines', 'mode', 'cartRev', 'stage', 'pays', 'outbox', 'answered', 'heard',
  'orderStatus', 'shippingStatus', 'request', 'attempts', 'problem', 'cancelled', 'cancelledAt', 'cancelNotice', 'receivedAt', 'closedAt', 'completedAt', 'copiesOwed',
] satisfies (keyof OrderRecord)[]);
const ATTEMPT_FIELDS = new Set<string>([
  'hash', 'invoice', 'amountSats', 'expiresAt', 'offeredAt', 'requestId', 'payee', 'provider', 'verifyUrl', 'notPaid', 'saidPaidAt', 'settledAt', 'provenAt', 'preimage', 'receipt', 'notice', 'correction', 'verifying', 'toldPaid', 'reopened', 'paidAccepted',
] satisfies (keyof PaymentAttempt)[]);

function assertSafe(r: OrderRecord): void {
  for (const k of Object.keys(r)) if (!FIELDS.has(k)) throw new Error(`Order records must not store ${k}`);
  for (const a of r.attempts) {
    for (const k of Object.keys(a)) if (!ATTEMPT_FIELDS.has(k)) throw new Error(`Order records must not store ${k}`);
    if (a.receipt && !a.provenAt) throw new Error('There is no receipt without proof of payment');
  }
  for (const o of r.outbox) if (o.wrap.kind !== GIFT_WRAP_KIND || !looksLikeNip44(o.wrap.content)) throw new Error('Order records must not store a message that isn’t encrypted');
  for (const c of r.copiesOwed ?? []) if (!isCopyOwed(c)) throw new Error('Order records must not store a message that isn’t encrypted');
}

const ID = /^[0-9a-f]{64}$/;
/** Ids and nothing else. */
const isCopyOwed = (c: unknown): c is CopyOwed => {
  const x = c as CopyOwed;
  return !!x && typeof x === 'object' && Object.keys(x).every((k) => ['what', 'hash', 'at', 'rumor', 'shopWrap'].includes(k)) && ['receipt', 'paid', 'unpaid', 'cancel'].includes(x.what)
    && Number.isInteger(x.at) && (x.hash === undefined || ID.test(x.hash)) && ID.test(x.rumor) && ID.test(x.shopWrap);
};

export function recordFromDraft(d: OrderDraft, mode: 'dry-run' | 'live', pays: OrderRecord['pays'], cartRev: string, outbox: Outgoing[] = []): OrderRecord {
  return {
    orderId: d.orderId, merchant: d.merchant, buyer: d.buyer, createdAt: d.createdAt, totalSats: d.totalSats,
    lines: d.lines.map((l) => ({ address: l.address, title: l.title, quantity: l.quantity, listed: { amount: l.listed.amount, currency: l.listed.currency } })),
    mode, cartRev, stage: 'sending', pays, outbox, attempts: [],
  };
}

const isAttempt = (a: unknown): boolean => {
  const x = a as PaymentAttempt;
  return !!x && typeof x === 'object' && typeof x.hash === 'string' && typeof x.invoice === 'string' && typeof x.amountSats === 'number' && typeof x.expiresAt === 'number';
};

/**
 * Records of earlier versions didn't keep every invoice, so there is nothing safe to go on with. A
 * practice order stays one. A live one is kept, for the buyer to check with the shop and their wallet.
 */
function revive(v: unknown, version: number): OrderRecord | null {
  const r = v as OrderRecord;
  if (!r || typeof r !== 'object' || typeof r.orderId !== 'string' || typeof r.merchant !== 'string' || typeof r.buyer !== 'string' || !Array.isArray(r.lines) || typeof r.totalSats !== 'number') return null;
  // Anything damaged in it, and it is kept the same way: there is nothing safe to go on with.
  if (version < 3 || !Array.isArray(r.outbox) || !Array.isArray(r.attempts) || !r.attempts.every(isAttempt) || !r.outbox.every((o) => !!o?.wrap) || (r.copiesOwed !== undefined && (!Array.isArray(r.copiesOwed) || !r.copiesOwed.every(isCopyOwed)))) return { orderId: r.orderId, merchant: r.merchant, buyer: r.buyer, createdAt: Number(r.createdAt) || 0, totalSats: r.totalSats, lines: r.lines, mode: r.mode === 'dry-run' ? 'dry-run' : 'unclear', stage: 'sending', pays: 'shop-request', outbox: [], attempts: [] };
  // A test version of this one also kept a request's deadline on its invoices: without it, they are just older invoices.
  return withValidEnds({ ...Object.fromEntries(Object.entries(r).filter(([k]) => FIELDS.has(k))), attempts: r.attempts.map((a) => Object.fromEntries(Object.entries(a).filter(([k]) => ATTEMPT_FIELDS.has(k)))) } as unknown as OrderRecord);
}

/** Only practice orders ever make room for new ones. */
export const MAX_PRACTICE = 50;
const MAX_INTENTS = 50;

/** Empty, and refusing every change, until `open` is called by the one window that may have it (see ./lock). */
export class OrderHistory {
  records: OrderRecord[] = [];
  private intents: Intent[] = [];
  private lock: { readonly held: boolean } | null = null;

  constructor(private readonly store?: HistoryStore) {}

  /** Read what is stored, now that nobody else can change it. */
  open(lock: { readonly held: boolean }): this {
    if (!lock.held) throw new Error(OTHER_WINDOW);
    this.lock = lock;
    const loaded = this.store?.load() as Partial<Saved> | unknown[] | null | undefined;
    const version = Array.isArray(loaded) ? 1 : Number(loaded?.v) || 0, list = Array.isArray(loaded) ? loaded : loaded?.orders;
    if (version < 3) this.store?.setAside?.();
    this.records = Array.isArray(list) ? list.map((r) => revive(r, version)).filter((r): r is OrderRecord => r !== null) : [];
    const intents = Array.isArray(loaded) ? [] : loaded?.intents;
    this.intents = Array.isArray(intents) ? intents.filter((i) => [i?.merchant, i?.cartRev, i?.orderId].every((x) => typeof x === 'string')) : [];
    return this;
  }
  private assertOpen(): void { if (!this.lock?.held) throw new Error(OTHER_WINDOW); }

  get(orderId: string): OrderRecord | undefined {
    this.assertOpen();
    return this.records.find((r) => r.orderId === orderId);
  }

  /** The one place that writes. Saves first, all of it at once: if that fails, this throws and nothing has changed. */
  private commit(orders: OrderRecord[], intents = this.intents): void {
    this.assertOpen();
    this.store?.save({ v: 3, orders, intents });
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

  /** Was an invoice with this payment hash ever offered, for any order? */
  claimed(hash: string): boolean {
    return this.records.some((r) => r.attempts.some((a) => a.hash === hash));
  }

  /** Store a new order and use up its intent, in the same write. */
  add(r: OrderRecord): void {
    assertSafe(r);
    if (this.get(r.orderId)) throw new Error('That order has already been placed.');
    if (r.mode === 'live' && this.spent(r.cartRev ?? '')) throw new Error('This cart has already been ordered.');
    let practice = 0;
    this.commit([r, ...this.records].filter((x) => x.mode !== 'dry-run' || ++practice <= MAX_PRACTICE), this.intents.filter((i) => i.orderId !== r.orderId));
  }

  /** Change one record. A field set to undefined is removed. */
  update(orderId: string, patch: Partial<OrderRecord>): OrderRecord {
    const r = this.get(orderId);
    if (!r) throw new Error('That order is no longer on this TV.');
    const next = withValidEnds({ ...r, ...patch });
    for (const k of Object.keys(next) as (keyof OrderRecord)[]) if (next[k] === undefined) delete next[k];
    assertSafe(next);
    this.assertInvoicesKept(r, next);
    this.commit(this.records.map((x) => (x === r ? next : x)));
    return next;
  }

  /** An invoice once offered stays with its order, unchanged, and its payment hash is never used for another. */
  private assertInvoicesKept(before: OrderRecord, after: OrderRecord): void {
    const same = (a: PaymentAttempt, b: PaymentAttempt | undefined) => a.hash === b?.hash && a.invoice === b.invoice && a.amountSats === b.amountSats && a.expiresAt === b.expiresAt;
    const added = after.attempts.slice(before.attempts.length);
    if (!before.attempts.every((a, i) => same(a, after.attempts[i])) || added.some((a, i) => this.claimed(a.hash) || added.findIndex((b) => b.hash === a.hash) !== i)) throw new Error('An invoice belongs to one order, for good.');
  }

  remove(orderId: string): void {
    if (this.get(orderId)?.mode !== 'dry-run') throw new Error('Only practice orders can be deleted.');
    this.commit(this.records.filter((r) => r.orderId !== orderId));
  }
}
