/**
 * An order from start to finish, with the shop directly and to the Gamma market spec. Every side
 * effect is injected, so tests run the whole thing against fake relays.
 *
 *   place     check everything again, have the phone seal the order, SAVE it, then send it
 *   work      finish whatever a timeout or a restart left half-done (safe to call at any time)
 *   check     read the shop's answers, then fetch an invoice if history.wantsInvoice says so: the
 *             only place that does, so there never is one without the shop's latest word
 *   show      read everything, then show the code to pay for a short while, and never otherwise
 *   prove     a receipt to the shop, only with the proof, retried until a relay in its inbox list has it
 *   cancel    a `cancelled` status; an invoice that was shown is still watched, and can still be proven
 *
 * Why a retry can't order twice: the encrypted message is saved before its first send, and every
 * later attempt sends those same bytes. A relay that already has them keeps one copy, and the
 * order id inside never changes. And a cart can't become two orders: the write that saves the
 * order is also what marks that version of the cart as ordered.
 *
 * Why nobody is shown two things to pay: an order has one unresolved invoice at most, and what to
 * do about it is worked out in one place (history.stepOf).
 *
 * Every order belongs to the key that placed it. `own` is the first thing every action does, and
 * `update` does it again before every write, as somebody may sign out while we wait for a relay.
 */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { createRumor } from '../nostr/giftwrap';
import { buyerInboxProblem, findInbox, inboxFrom, inboxOf, isKnownList, DM_RELAYS_KIND, relayNames, SHOP_INBOX_PROBLEM, type Inbox, type KnownList, type ListStore } from '../nostr/inbox';
import type { Ear, Mailbox } from '../nostr/mailbox';
import { isSignerTimeout, type RemoteSigner } from '../nostr/signer';
import { checkInvoice, InvoiceError, looksLikeInvoice, preimageMatches, tidyInvoice } from '../pay/bolt11';
import { checkSettled, payParams, requestInvoice, type FetchDeps } from '../pay/lnurl';
import { invoiceCode, qrOf } from '../qr';
import type { CartLine } from './cart';
import { Dispatcher, type Mode } from './dispatch';
import { checkUp, freshPreferences, linesAs, optionsFor, type Checkup, type FreshDeps } from './fresh';
import { cancelMessage, generalMessage, orderMessage, paidMessage, paymentRequestMessage, receiptMessage, redact, unpaidMessage, type MessageOf, type OrderMessage } from './gamma';
import { agreedOf, canCancel, canClose, canReceive, deliveryOf, finished, stoppedRetrying, UNCONFIRMED, WITHDRAWN_SURE, WITHDRAWN_UNSURE, hasWork, isOpen, isNewer, mayHaveTold, quietWithdrawal, provenOf, recordFromDraft, stepOf, unresolvedOf, untold, wantsInvoice, type CopyOwed, type Mark, type OrderHistory, type OrderRecord, type Outgoing, type PaymentAttempt } from './history';
import { agreedTerms, buildDraft, DraftError, MAX_RATE_AGE_S, type Delivery, type OrderDraft } from './order';
import { supersedes } from './parse';
import { LUD16_PAYMENT, paysFor } from './preferences';
import type { Rates } from './price';
import { ReplyReader, type SkipStore } from './updates';

export interface RatesNow { rates: Rates; at: number }

export interface OrderDeps extends FreshDeps {
  dispatcher: Dispatcher;
  history: OrderHistory;
  fetch: typeof fetch;
  account(): { signer: RemoteSigner; pubkey: string } | null;
  /** The last rates fetched, and a way to fetch new ones. */
  rates(): RatesNow;
  refreshRates(): Promise<RatesNow>;
  skipStore?: SkipStore;
  listStore?: ListStore;
  /** Unix seconds. */
  now?: () => number;
  lud16Payment?: typeof LUD16_PAYMENT;
  onChange?: () => void;
}

/** What checkout fills in. */
export interface OrderForm {
  orderId: string;
  merchant: string;
  shipping: string | null;
  delivery: Delivery;
  note: string;
  /** For listings that don't say: is it something to be posted (true) or digital (false)? null = not asked or not answered. */
  posted: boolean | null;
}

export type PlaceResult =
  /** The order has been saved and (unless `waiting`) is in the shop's inbox. */
  | { state: 'placed'; waiting: string }
  | { state: 'practice'; messages: ReturnType<typeof redact>[] }
  /** Something differs from what the buyer agreed to: show it and ask again. Nothing was sent. */
  | { state: 'changed'; checkup: Checkup }
  /** Nothing was sent. */
  | { state: 'refused'; reason: string };

const INBOX_CACHE_S = 3600;
/** After the phone said no (or nothing), don't ask it again by ourselves for a while. */
const PHONE_REST_S = 15 * 60;
/** The inbox is read back to the oldest order that is still young enough to be answered. */
const FOLLOW_S = 90 * 24 * 3600;
/** An invoice can be paid in its last second and settle later. Its provider is asked by ourselves for this long after. */
export const WATCH_S = 24 * 3600;
/** How long a code to pay stays on screen after the inbox was read. Nothing is read while it does. */
export const SHOW_S = 90;
/** Less than this left, and the code isn't worth showing. */
const MIN_SHOW_S = 10;
type Shown = { hash: string; until: number; seconds: number };
const FINISHED = 'This order is finished, so this isn’t sent. Write to the shop from your Nostr app if you need to.';
/** "I've paid" on an order that finished meanwhile: nothing goes now, but a later proof's receipt still does. */
const PAID_FINISHED = 'This order is finished. Pressing this sends the shop nothing. If a payment proof arrives later, its receipt still goes.';
/** Notices made the same way on every try: their two wraps can be signed and saved one at a time. */
const AGAIN: Outgoing['what'][] = ['receipt', 'paid', 'unpaid', 'cancel'];
const FINISH_FIRST = 'Finish your current order first: this TV takes one open order at a time.';
const CANCEL_FIRST = 'Your cancellation of the last order hasn’t reached the shop yet. Open that order to send it again.';
const CANCEL_UNCONFIRMED = `Your cancellation of the last order went out. ${UNCONFIRMED} Until it is confirmed, open that order to send it again.`;
const TRY_AGAIN = 'Something new came in while this TV was reading. Try again.';
const without = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k as K))) as Omit<T, K>;
/** What only the buyer fills in: sent exactly as they confirmed it, or not at all. */
const personal = (d: OrderDraft): string => JSON.stringify([d.delivery, d.note, d.shipping?.coord ?? '']);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const phoneProblem = (e: unknown): string => (isSignerTimeout(e) ? 'Your phone did not answer.' : 'Your phone said no, or couldn’t do it.');
/** The order itself may be with the shop: a relay took it, the shop answered, or it was tried without a clear no. */
const mayHaveArrived = (r: OrderRecord): boolean => r.stage === 'sent' || !!r.answered || r.outbox.some((o) => o.what === 'order' && o.to === 'shop' && o.tried);
/**
 * What the shop is owed whatever happens, also once the order is finished, and what never waits
 * behind a message no relay takes: the buyer's cancellation, the correction of an "I've paid" it may
 * have, and a receipt with its proof (which carries its own invoice).
 */
const isOwedNotice = (r: OrderRecord, o: Outgoing): boolean =>
  o.to === 'shop' && (o.what === 'cancel' || o.what === 'unpaid' || (o.what === 'receipt' && r.attempts.some((a) => a.hash === o.hash && a.provenAt)));
/** The shop's wrap a buyer's copy is a copy of (by its id, see `Outgoing.of`), while that is still queued. */
const twinOf = (outbox: Outgoing[], mine: Outgoing): Outgoing | undefined =>
  mine.of ? outbox.find((o) => o.to === 'shop' && o.wrap.id === mine.of) : undefined;
/**
 * Takes the shop's messages that `gone` picks out of the queue for good. A buyer's copy of one goes
 * with it, unless the shop may have it (it was tried), and then the copy is still sent. Copies are
 * matched by the id of their own shop wrap, never by where they are queued.
 */
const retire = (outbox: Outgoing[], gone: (o: Outgoing) => boolean): Outgoing[] => {
  const dropped = outbox.filter((o) => o.to === 'shop' && gone(o)), ids = new Set(dropped.map((o) => o.wrap.id));
  const neverTried = new Set(dropped.filter((o) => !o.tried).map((o) => o.wrap.id));
  return outbox.filter((o) => (o.to === 'shop' ? !ids.has(o.wrap.id) : !(o.of && neverTried.has(o.of))));
};
/**
 * Finished (cancelled, completed, received, closed here): everything still queued for the shop is
 * retired, tried or not, but the owed notices (see `isOwedNotice`). "I've paid" is told no more, and
 * whether it may have reached the shop is kept, for its correction. An invoice the shop never heard
 * of was never shown, and is done with.
 */
const finishing = (r: OrderRecord): Pick<OrderRecord, 'outbox' | 'attempts'> => {
  const untried = new Set(r.outbox.filter((o) => o.to === 'shop' && o.what === 'payment-request' && !o.tried).map((o) => o.hash!));
  return {
    outbox: retire(r.outbox, (o) => !isOwedNotice(r, o)),
    attempts: r.attempts.map(({ notice, ...a }) => ({ ...a, ...(untried.has(a.hash) ? { notPaid: true as const } : {}), ...(notice && notice !== 'pending' ? { notice } : {}) })),
  };
};
/** An invoice the shop hasn't heard of yet, for terms that no longer hold: it isn't told any more, and was never shown. */
const withoutUntold = (r: OrderRecord): Pick<OrderRecord, 'outbox' | 'attempts'> => ({
  outbox: retire(r.outbox, (o) => o.what === 'payment-request'),
  attempts: r.attempts.map((a) => (untold(r, a.hash) ? { ...a, notPaid: true } : a)),
});

export class Orders {
  private reader: ReplyReader | null = null;
  private readonly now: () => number;
  private readonly net: FetchDeps;
  private busy = new Map<string, Promise<unknown>>();
  private phoneRest = new Map<string, number>();
  private pagesOpen = 0;
  /** Orders being placed right now, by shop: one at a time with each. */
  private placing = new Map<string, { orderId: string; buyer: string }>();
  private ownInbox: { pubkey: string; at: number; inbox: Inbox } | null = null;
  /** The newest inbox list seen of each buyer's: kept through a failed read and a restart. */
  private lists = new Map<string, { list: KnownList; saved: boolean }>();
  /** The reveal under way: leaving the page stops it. */
  private reveals = new Set<{ stopped: boolean }>();
  /** The buyer's own copies, sent from here: when they turn up in the inbox, that's no news. */
  private ownWraps = new Set<string>();

  constructor(private readonly d: OrderDeps) {
    this.now = d.now ?? (() => Date.now() / 1000);
    this.net = { fetch: d.fetch, now: this.now };
  }

  /** One thing at a time per order, so a retry in the background can't cross a button press. */
  private locked<T>(orderId: string, job: () => Promise<T>): Promise<T> {
    const next = (this.busy.get(orderId) ?? Promise.resolve()).then(job, job);
    const tail = next.catch(() => {});
    this.busy.set(orderId, tail);
    void tail.then(() => { if (this.busy.get(orderId) === tail) this.busy.delete(orderId); });
    return next;
  }

  // --- whose order is it ------------------------------------------------------------------------

  /** A live order of the signed-in buyer's, as it is right now. Everything else is refused here. */
  private own(orderId: string): OrderRecord {
    const r = this.d.history.get(orderId);
    if (!r) throw new Error('That order is no longer on this TV.');
    if (r.mode !== 'live') throw new Error(r.mode === 'unclear' ? 'This order was made by an older version: nothing can be sent for it.' : 'This is a practice order: nothing is sent for it.');
    const a = this.d.account();
    if (!a) throw new Error('Sign in with your phone first.');
    if (a.pubkey !== r.buyer) throw new Error('This order belongs to another Nostr account. Sign in with that one.');
    return r;
  }

  private update(orderId: string, patch: Partial<OrderRecord>): OrderRecord {
    const before = this.own(orderId);
    // A buyer's copy is owed only while its shop wrap may still reach, or may have reached, the shop:
    // one let go before its first try never did. Delivered or not, a shop wrap that was tried keeps it.
    const owed = patch.copiesOwed ?? before.copiesOwed;
    if (patch.outbox && owed?.length) {
      const kept = owed.filter((c) => patch.outbox!.some((o) => o.wrap.id === c.shopWrap) || !before.outbox.some((o) => o.wrap.id === c.shopWrap && !o.tried));
      if (kept.length !== owed.length || patch.copiesOwed) patch = { ...patch, copiesOwed: kept.length ? kept : undefined };
    } else if (patch.copiesOwed && !patch.copiesOwed.length) patch = { ...patch, copiesOwed: undefined };
    const r = this.d.history.update(orderId, patch);
    this.d.onChange?.();
    return r;
  }
  private patchAttempt(orderId: string, hash: string, patch: Partial<PaymentAttempt>, also: Partial<OrderRecord> = {}): OrderRecord {
    const tidy = (a: PaymentAttempt) => Object.fromEntries(Object.entries({ ...a, ...patch }).filter(([, v]) => v !== undefined)) as unknown as PaymentAttempt;
    return this.update(orderId, { ...also, attempts: this.own(orderId).attempts.map((a) => (a.hash === hash ? tidy(a) : a)) });
  }

  /** Forget what was read for the last account. Called when somebody signs out, or another signs in. */
  forget(): void {
    this.reader?.inbox.close();
    this.reader = null;
    this.ownInbox = null;
    this.phoneRest.clear();
  }
  private readerFor(pubkey: string): ReplyReader {
    if (this.reader?.buyer !== pubkey) {
      this.reader?.inbox.close();
      this.reader = new ReplyReader(this.d.mailbox, pubkey, this.d.skipStore);
    }
    return this.reader;
  }
  /** While an order's page is open, so are the connections to the buyer's inbox: one login is enough. Returns what to call when it closes. */
  pageOpen(): () => void {
    this.pagesOpen++;
    return () => {
      this.pagesOpen--;
      if (!this.pagesOpen) for (const reveal of this.reveals) reveal.stopped = true;
      this.rest();
    };
  }
  private rest(): void { if (!this.pagesOpen) this.reader?.inbox.rest(); }
  /** What the shop has said about one of the signed-in buyer's orders, as far as it has been read, and not run out. */
  conversation(orderId: string): OrderMessage[] {
    const r = this.own(orderId), now = this.now();
    return this.readerFor(r.buyer).about(r, now).filter((m) => m.expiresAt === null || m.expiresAt > now);
  }

  // --- the buyer's own inbox ------------------------------------------------------------------

  /**
   * Where the buyer receives private messages. Looked up by itself and remembered for an hour,
   * not asked together with a shop's: relays needn't see the two names side by side.
   */
  async myInbox(pubkey: string, fresh = false): Promise<Inbox> {
    const c = this.ownInbox;
    if (!fresh && c && c.pubkey === pubkey && c.inbox.state === 'ok' && this.now() - c.at < INBOX_CACHE_S) return c.inbox;
    let inbox = await findInbox(this.d.mailbox, [...new Set([...this.d.directories, ...this.d.relays])], pubkey);
    const known = this.knownList(pubkey), found = inbox.state === 'ok' || inbox.state === 'unusable' ? inbox.list : undefined;
    if (found && (!known || found.id === known.id || supersedes(found, known))) {
      if (found.id !== known?.id) { this.lists.set(pubkey, { list: found, saved: false }); this.listSaved(pubkey); }
    } else if (known && inbox.state !== 'unreadable') {
      // An older list, or none, from relays that haven't heard of the newer one: only a newer list takes a relay off.
      inbox = inboxOf(known);
    }
    if (this.d.account()?.pubkey === pubkey) this.ownInbox = { pubkey, at: this.now(), inbox };
    return inbox;
  }

  private knownList(pubkey: string): KnownList | undefined {
    if (!this.lists.has(pubkey)) {
      const stored = this.d.listStore?.load(pubkey);
      if (isKnownList(stored)) this.lists.set(pubkey, { list: stored, saved: true });
    }
    return this.lists.get(pubkey)?.list;
  }
  /** Is the newest list on disk, so that it holds after a restart too? Tried again every time it is asked. */
  private listSaved(pubkey: string): boolean {
    const k = this.lists.get(pubkey);
    if (!k || k.saved || !this.d.listStore) return true;
    try { this.d.listStore.save(pubkey, k.list); k.saved = true; } catch { /* asked again next time */ }
    return k.saved;
  }

  // --- checkout -------------------------------------------------------------------------------

  /** Fresh rates if there is anything to convert; throws in words if they can't be had. */
  async ratesFor(priced: { price: { currency: string } }[]): Promise<RatesNow> {
    const have = this.d.rates();
    if (priced.every((p) => p.price.currency === 'SATS' || p.price.currency === 'BTC')) return have;
    if (this.now() - have.at <= MAX_RATE_AGE_S) return have;
    try { return await this.d.refreshRates(); } catch { throw new Error('Couldn’t get today’s exchange rate, so the price in sats isn’t certain. Try again in a moment.'); }
  }

  checkUp(merchant: string, cart: CartLine[]): Promise<Checkup> {
    return checkUp(merchant, cart, this.d);
  }

  /** The order id for this checkout: the same one if it was started before and never finished. */
  intend(merchant: string, cart: CartLine[]): string {
    return this.d.history.intend(merchant, cart[0]?.rev ?? '');
  }

  draft(form: OrderForm, checkup: Checkup, r: RatesNow, buyer: string): OrderDraft {
    const lines = linesAs(checkup, form.posted);
    if (!lines) throw new DraftError('First say whether it has to be posted.');
    const options = optionsFor(checkup, form.posted);
    if (!options.length && lines.some((l) => l.format === 'physical')) throw new DraftError('This shop lists no way to post everything in your cart, so it can’t be ordered from here.');
    return buildDraft({ orderId: form.orderId, merchant: form.merchant, buyer, lines, shippingOption: options.find((o) => o.coord === form.shipping) ?? null, rates: r.rates, ratesAt: r.at, delivery: form.delivery, note: form.note, now: this.now() });
  }

  /**
   * Place the order the buyer agreed to (`agreed`, built from `cart` as it was then). Everything
   * is read again first. `orHere`: the buyer chose to go on although the shop recommends an app.
   */
  async place(form: OrderForm, agreed: OrderDraft, cart: CartLine[], orHere = false): Promise<PlaceResult> {
    const under = this.placing.get(form.merchant);
    // Somebody else's order is nobody's business: they only hear "not now".
    if (under) return { state: 'refused', reason: under.buyer === agreed.buyer ? 'An order with this shop is already being placed. Wait for that one.' : 'Try again in a moment.' };
    if (this.d.dispatcher.mode === 'live' && [...this.placing.values()].some((p) => p.buyer === agreed.buyer)) return { state: 'refused', reason: `${FINISH_FIRST} Nothing was sent.` };
    this.placing.set(form.merchant, { orderId: form.orderId, buyer: agreed.buyer });
    this.d.onChange?.();
    try { return await this.placeNow(form, agreed, cart, orHere); } finally {
      this.placing.delete(form.merchant);
      this.d.onChange?.();
    }
  }
  /** This buyer's open order, or ''. There is only ever one: see isOpen. */
  openOrder(buyer: string): string {
    return this.d.history.records.find((r) => r.buyer === buyer && isOpen(r))?.orderId ?? '';
  }
  /** This buyer's order with this shop whose cancellation the shop hasn't had yet, or ''. Until it has, the shop may act on it: no other order goes to that shop. */
  cancelling(buyer: string, merchant: string): string {
    return this.d.history.records.find((r) => r.mode === 'live' && r.buyer === buyer && r.merchant === merchant && r.cancelNotice === 'pending')?.orderId ?? '';
  }
  /** The order this buyer is placing with this shop at the moment, or ''. */
  underWay(merchant: string, buyer: string): string {
    const p = this.placing.get(merchant);
    return p?.buyer === buyer ? p.orderId : '';
  }
  private placeNow(form: OrderForm, agreed: OrderDraft, cart: CartLine[], orHere: boolean): Promise<PlaceResult> {
    return this.locked(form.orderId, async (): Promise<PlaceResult> => {
      const refuse = (reason: string): PlaceResult => ({ state: 'refused', reason: `${reason} Nothing was sent.` });
      const { dispatcher, history } = this.d;
      const mode: Mode = dispatcher.mode, cartRev = cart[0]?.rev ?? '';
      if (history.get(form.orderId) || history.spent(cartRev)) return refuse('This order has already been placed. See Orders.');
      // One open order at a time, so nothing read for one order is ever held back for another.
      if (mode === 'live' && this.openOrder(agreed.buyer)) return refuse(FINISH_FIRST);
      const cancelling = mode === 'live' ? this.cancelling(agreed.buyer, form.merchant) : '';
      if (cancelling) return refuse(deliveryOf(history.get(cancelling)!, 'cancel') === 'unconfirmed' ? CANCEL_UNCONFIRMED : CANCEL_FIRST);
      const account = this.d.account();
      if (mode === 'live' && !account) return refuse('Sign in with your phone first.');
      if (account?.pubkey === form.merchant) return refuse('This is your own shop.');
      if (mode === 'live' && agreed.buyer !== account!.pubkey) return refuse('You signed in with another account since. Check the order again.');

      let checkup: Checkup, draft: OrderDraft;
      try {
        checkup = await this.checkUp(form.merchant, cart);
        // The shop's own app comes before anything that would only stop an order from here.
        if (checkup.route.kind === 'app' && !(orHere && checkup.route.orHere)) return { state: 'changed', checkup };
        if (checkup.blockers.length) return refuse(checkup.blockers.join(' '));
        const option = checkup.options.find((o) => o.coord === form.shipping);
        draft = this.draft(form, checkup, await this.ratesFor([...checkup.lines, ...(option ? [option] : [])]), agreed.buyer);
      } catch (e) { return refuse(messageOf(e)); }
      if (agreedTerms(draft) !== agreedTerms(agreed)) return { state: 'changed', checkup };
      if (personal(draft) !== personal(agreed)) return refuse('Your details aren’t the ones you confirmed. Check the order again.');
      /** An offer in it may run out while the phone is asked: checked again right before the order is saved. */
      const ended = () => [...draft.lines.map((l) => l.address), draft.shipping?.coord ?? ''].some((k) => (checkup.expiry.get(k) ?? Infinity) <= this.now());
      const pays = paysFor(checkup.preferences);

      if (mode !== 'live') {
        if (ended()) return refuse('Something in this order has just run out at the shop. Check the order again.');
        history.add(recordFromDraft(draft, 'dry-run', pays, cartRev));
        this.d.onChange?.();
        return { state: 'practice', messages: [redact(orderMessage(draft))] };
      }

      const inboxProblem = buyerInboxProblem(await this.myInbox(account!.pubkey));
      if (inboxProblem) return refuse(inboxProblem);
      if (pays === 'lightning-address') {
        // Would it take this payment at all? (Asks for no invoice.)
        try { await payParams(checkup.preferences.lightning, draft.totalSats, this.net); } catch (e) { return refuse(`This shop’s lightning address can’t take this payment (${messageOf(e)}).`); }
      }

      let wraps;
      try {
        wraps = await dispatcher.wrap(orderMessage(draft), { buyer: draft.buyer, shop: draft.merchant }, account!.signer, mode);
      } catch (e) { return refuse(phoneProblem(e)); }
      if (this.d.account()?.pubkey !== draft.buyer) return refuse('You signed out, or in with another account, before it was sent.');
      if (ended()) return refuse('Something in this order has just run out at the shop. Check the order again.');
      // From here on the order exists: saved first, then sent, then resumed for as long as it takes.
      try {
        history.add(recordFromDraft(draft, 'live', pays, cartRev, [{ what: 'order', to: 'shop', wrap: wraps.shop }, { what: 'order', to: 'me', wrap: wraps.me, of: wraps.shop.id }]));
      } catch (e) { return refuse(`This TV couldn’t save the order (${messageOf(e)}).`); }
      this.d.onChange?.();
      return { state: 'placed', waiting: await this.flush(form.orderId).catch(messageOf) };
    });
  }

  // --- sending --------------------------------------------------------------------------------

  /** Seal, wrap and SAVE a follow-up message, then send what is waiting. Returns '' or why it isn't out yet. */
  private async post(orderId: string, what: Outgoing['what'], template: EventTemplate, hash?: string, also: () => Partial<OrderRecord> = () => ({}), signed?: (shopWrap: string) => void): Promise<string> {
    const r = this.own(orderId), item = { what, ...(hash ? { hash } : {}) };
    // A notice (see tellShop) is saved one wrap at a time, as each is signed: here the shop's, with a note
    // that the buyer's copy is owed; the buyer's is asked for later, after every shop notice (makeCopies).
    // Anything else is saved whole, both wraps, or not at all, and sent at once.
    if (!AGAIN.includes(what)) {
      const shop = await this.sign(orderId, 'shop', template), me = await this.sign(orderId, 'me', template), more = also();
      signed?.(shop.id);
      this.update(orderId, { ...more, outbox: [...(more.outbox ?? this.own(orderId).outbox), { ...item, to: 'shop', wrap: shop }, { ...item, to: 'me', wrap: me, of: shop.id }] });
      return this.flush(orderId);
    }
    const shop = await this.sign(orderId, 'shop', template), more = also(), now = this.own(orderId);
    const owed: CopyOwed = { what: what as CopyOwed['what'], ...(hash ? { hash } : {}), at: template.created_at, rumor: createRumor(template, r.buyer).id, shopWrap: shop.id };
    this.update(orderId, { ...more, outbox: [...(more.outbox ?? now.outbox), { ...item, to: 'shop', wrap: shop }], copiesOwed: [...(more.copiesOwed ?? now.copiesOwed ?? []), owed] });
    return '';
  }

  /** One wrap, signed on the phone. A phone that doesn't is given a rest from background asks. */
  private async sign(orderId: string, to: 'shop' | 'me', template: EventTemplate): Promise<NostrEvent> {
    const r = this.own(orderId); // still this buyer's, signed in
    const { signer } = this.d.account()!;
    try { return await this.d.dispatcher.wrapFor(to, template, { buyer: r.buyer, shop: r.merchant }, signer, 'live'); } catch (e) { this.phoneRest.set(orderId, this.now() + PHONE_REST_S); throw new Error(phoneProblem(e)); }
  }

  /** The notice as it was first written, from the order's own saved facts and its time: every copy is one message. */
  private noticeOf(r: OrderRecord, c: CopyOwed): EventTemplate | null {
    const a = c.hash ? r.attempts.find((x) => x.hash === c.hash) : undefined, about = { shop: r.merchant, orderId: r.orderId };
    if (c.what === 'cancel') return cancelMessage({ ...about, at: c.at });
    if (!a) return null;
    if (c.what === 'receipt') return a.preimage ? receiptMessage({ ...about, amountSats: a.amountSats, invoice: a.invoice, preimage: a.preimage, at: c.at }) : null;
    if (c.what === 'paid') return paidMessage({ ...about, amountSats: a.amountSats, paymentHash: a.hash, at: c.at });
    return unpaidMessage({ ...about, paymentHash: a.hash, at: c.at });
  }

  /** Sign an owed buyer's copy and save it in its note's place, next to its shop wrap if that is still here. */
  private async makeCopy(orderId: string, c: CopyOwed): Promise<void> {
    const same = (x: CopyOwed) => x.shopWrap === c.shopWrap, r = this.own(orderId);
    if (!r.copiesOwed?.some(same)) return;
    const template = this.noticeOf(r, c);
    // It can't be made the very same message again: better none than a different one.
    if (!template || createRumor(template, r.buyer).id !== c.rumor) { this.update(orderId, { copiesOwed: r.copiesOwed.filter((x) => !same(x)) }); return; }
    const me = await this.sign(orderId, 'me', template), now = this.own(orderId);
    if (!now.copiesOwed?.some(same)) return;
    const at = now.outbox.findIndex((o) => o.wrap.id === c.shopWrap), mine: Outgoing = { what: c.what, ...(c.hash ? { hash: c.hash } : {}), to: 'me', wrap: me, of: c.shopWrap };
    const outbox = at < 0 ? [...now.outbox, mine] : [...now.outbox.slice(0, at + 1), mine, ...now.outbox.slice(at + 1)];
    const copiesOwed = now.copiesOwed.filter((x) => !same(x)), a = c.what === 'receipt' ? now.attempts.find((x) => x.hash === c.hash) : undefined;
    // The receipt is with the shop and now in the buyer's copy too: the proof isn't kept any longer.
    if (a?.receipt === 'sent' && !copiesOwed.some((x) => x.what === 'receipt' && x.hash === c.hash)) this.patchAttempt(orderId, a.hash, { preimage: undefined }, { outbox, copiesOwed });
    else this.update(orderId, { outbox, copiesOwed });
  }

  /** The owed buyer's copies `which` picks, each on its own. */
  private async makeCopies(orderId: string, which: (c: CopyOwed) => boolean = () => true): Promise<void> {
    let failed: unknown = null;
    for (const c of (this.own(orderId).copiesOwed ?? []).filter(which)) await this.makeCopy(orderId, c).catch((e) => { failed ??= e; });
    if (failed) throw failed;
  }

  /**
   * Send what is waiting for this order, in order, only to the recipient's kind 10050 relays as
   * they are listed right now. Stops at the first message for the shop that no relay took, so a
   * receipt can't get there before its order. Returns '' when the shop has everything.
   */
  private async flush(orderId: string): Promise<string> {
    const { dispatcher, mailbox, relays, directories } = this.d;
    let shop: Inbox | null = null, stuck: Outgoing | null = null, waiting = '';
    for (const item of [...this.own(orderId).outbox]) {
      const r = this.own(orderId), same = (o: Outgoing) => o.wrap.id === item.wrap.id;
      if (!r.outbox.some(same)) continue;
      // Behind a message for the shop that no relay took, the rest for the shop wait, so nothing overtakes
      // what it follows; but an owed notice doesn't wait for anything. The buyer's copies go to the buyer's
      // own inbox, on their own: only one whose shop message is still to go, never tried, waits with it.
      if (stuck && (item.to === 'me' ? !!twinOf(r.outbox, item) && !twinOf(r.outbox, item)!.tried : !isOwedNotice(r, item))) continue;
      // A correction the provider's news has put on hold waits for the buyer's answer, without holding up the rest;
      // so does its buyer's copy, unless the shop's may have arrived already.
      const held = (o: Outgoing | undefined) => !!o && o.to === 'shop' && o.what === 'unpaid' && !!r.attempts.find((a) => a.hash === o.hash)?.reopened;
      if (item.to === 'shop' ? held(item) : held(twinOf(r.outbox, item)) && !twinOf(r.outbox, item)!.tried) continue;
      const drop = (): Partial<OrderRecord> => ({ outbox: this.own(orderId).outbox.filter((o) => !same(o)) });
      // An invoice nobody can pay any more is no news to the shop. And if the shop never heard of it, it was never shown.
      if (item.what === 'payment-request' && item.to === 'shop' && r.attempts.find((a) => a.hash === item.hash)!.expiresAt <= this.now()) {
        this.patchAttempt(orderId, item.hash!, { notPaid: true }, { outbox: retire(r.outbox, (o) => o.what === 'payment-request' && o.hash === item.hash) });
        continue;
      }
      const recipient = item.to === 'shop' ? r.merchant : r.buyer;
      let inbox: Inbox;
      if (item.to === 'me') inbox = await this.myInbox(r.buyer);
      else inbox = shop ??= inboxFrom(await mailbox.ask([...new Set([...relays, ...directories])], [{ kinds: [DM_RELAYS_KIND], authors: [recipient] }]), recipient);
      if (inbox.state !== 'ok') {
        if (item.to === 'me') continue; // the buyer's own copy can wait
        stuck ??= item;
        waiting ||= SHOP_INBOX_PROBLEM[inbox.state];
        continue;
      }
      const goes = (now: OrderRecord): boolean => now.outbox.some(same) && (!finished(now) || finishing(now).outbox.some(same));
      if (!goes(this.own(orderId))) { if (finished(this.own(orderId))) this.update(orderId, { outbox: finishing(this.own(orderId)).outbox }); continue; }
      if (item.to === 'me') this.ownWraps.add(item.wrap.id);
      // Asked once a relay is connected, right before each try: still this buyer's, and for a finished order
      // only what it still owes. And before the shop's first try, it's saved that the shop may have it.
      const ready = (): boolean => {
        try {
          const now = this.own(orderId);
          if (!goes(now)) return false;
          if (item.to === 'shop' && !now.outbox.find(same)!.tried) {
            const outbox = now.outbox.map((o) => (same(o) ? { ...o, tried: true as const } : o));
            if (item.what === 'paid' && now.attempts.find((a) => a.hash === item.hash)?.notice === 'pending') this.patchAttempt(orderId, item.hash!, { notice: 'tried' }, { outbox });
            // A correction that may reach the shop: from now on, the shop's latest word may be that it wasn't paid.
            else if (item.what === 'unpaid') this.patchAttempt(orderId, item.hash!, { paidAccepted: undefined }, { outbox });
            else this.update(orderId, { outbox });
          }
          return true;
        } catch {
          return false; // signed out, or it couldn't be saved: not sent
        }
      };
      const triedBefore = !!item.tried, hadAccepted = !!r.attempts.find((a) => a.hash === item.hash)?.paidAccepted;
      const { accepted, refused } = await dispatcher.deliver(item.wrap, { recipient, buyer: r.buyer, relays: inbox.relays }, mailbox, 'live', ready);
      if (!accepted.length) {
        const now = this.own(orderId);
        if (!now.outbox.some(same) || item.to === 'me') continue;
        // Every relay said a clear no to its first try: it isn't with the shop, as if never tried.
        if (!triedBefore && now.outbox.find(same)!.tried && refused.every((x) => !x.unclear)) {
          const outbox = now.outbox.map((o) => (same(o) ? without(o, 'tried') : o));
          if (item.what === 'paid' && now.attempts.find((a) => a.hash === item.hash)?.notice === 'tried') this.patchAttempt(orderId, item.hash!, { notice: 'pending' }, { outbox });
          else if (item.what === 'unpaid' && hadAccepted) this.patchAttempt(orderId, item.hash!, { paidAccepted: true }, { outbox });
          else this.update(orderId, { outbox });
        }
        stuck ??= item;
        // Tried with no answer, it may well be there: that isn't said to be "not taken".
        waiting ||= this.own(orderId).outbox.find(same)?.tried ? UNCONFIRMED : 'None of the shop’s inbox relays took the message yet. This TV keeps trying.';
        continue;
      }
      // The proof stays while the buyer's copy of the receipt is still to be made from it.
      const copyOwed = this.own(orderId).copiesOwed?.some((c) => c.what === 'receipt' && c.hash === item.hash);
      if (item.to === 'shop' && item.hash && ['receipt', 'paid', 'unpaid'].includes(item.what)) this.patchAttempt(orderId, item.hash, item.what === 'receipt' ? { receipt: 'sent', ...(copyOwed ? {} : { preimage: undefined }) } : item.what === 'paid' ? { notice: 'sent', paidAccepted: true } : { correction: 'sent', toldPaid: undefined, paidAccepted: undefined }, drop());
      else this.update(orderId, { ...drop(), ...(item.to === 'shop' && item.what === 'order' ? { stage: 'sent' } : {}), ...(item.to === 'shop' && item.what === 'cancel' ? { cancelNotice: 'sent' } : {}) });
    }
    return waiting;
  }

  // --- picking up where we left off -------------------------------------------------------------

  /** Finish anything half-done on the signed-in buyer's orders, or on just one. Never throws. */
  async work(only?: string): Promise<void> {
    const buyer = this.d.account()?.pubkey;
    if (!buyer) return;
    for (const r of this.d.history.records.filter((x) => x.mode === 'live' && x.buyer === buyer && (!only || x.orderId === only))) {
      const watching = this.watched(r).length > 0;
      if (!hasWork(r) && !watching) continue;
      if (!only && stoppedRetrying(r, this.now())) continue;
      // Each step on its own: one that fails, or that the phone won't sign, doesn't keep the next from its try.
      const step = (job: () => Promise<unknown>) => job().catch(() => { /* still pending; tried again next time */ });
      await this.locked(r.orderId, async () => {
        if (watching) await step(() => this.poll(r.orderId));
        // What is owed, signed and sent; with the phone resting, only what is already signed goes.
        if (only || (this.phoneRest.get(r.orderId) ?? 0) <= this.now()) await step(() => this.tellShop(r.orderId));
        else if (this.own(r.orderId).outbox.length) await step(() => this.flush(r.orderId));
      }).catch(() => { /* not this buyer's any more */ });
    }
  }

  /**
   * Everything owed to the shop, then the buyer's copies, then send. First each notice's shop wrap is signed
   * and saved, each on its own: receipts, "I've paid" and corrections, then the cancellation. Only then is
   * each owed buyer's copy asked for, each on its own; one the phone won't sign stays owed and never holds
   * back a shop notice. `mine`: the invoice (or 'cancel') the buyer just acted on: only trouble with its own
   * shop message is thrown, after the rest is done.
   */
  private async tellShop(orderId: string, mine?: string): Promise<string> {
    let failed: unknown = null;
    const own = (key: string, e: unknown) => { if (!mine || key === mine) failed ??= e; };
    for (const { hash } of this.own(orderId).attempts) await this.paymentNotice(orderId, hash).catch((e) => own(hash, e));
    await this.cancellation(orderId).catch((e) => own('cancel', e));
    await this.makeCopies(orderId).catch(() => { /* each tried on its own; a refused one stays owed */ });
    const waiting = this.own(orderId).outbox.length ? await this.flush(orderId) : '';
    if (failed) throw failed;
    return waiting;
  }

  /** An invoice's receipt or "I've paid" or correction, if owed and not signed yet. The same time stamp on every try. */
  private async paymentNotice(orderId: string, hash: string): Promise<void> {
    const r = this.own(orderId), a = r.attempts.find((x) => x.hash === hash)!;
    const about = { shop: r.merchant, orderId, amountSats: a.amountSats };
    // Signed and queued: then it only has to go.
    const queued = (what: Outgoing['what']) => r.outbox.some((o) => o.what === what && o.to === 'shop' && o.hash === hash);
    if (a.receipt === 'pending' && a.provenAt && a.preimage) {
      if (!queued('receipt')) await this.post(orderId, 'receipt', receiptMessage({ ...about, invoice: a.invoice, preimage: a.preimage, at: a.provenAt }), hash);
    } else if ((a.notice === 'pending' || a.notice === 'tried') && a.saidPaidAt && !finished(r)) {
      if (!queued('paid')) await this.post(orderId, 'paid', paidMessage({ ...about, paymentHash: hash, at: a.saidPaidAt }), hash);
    } else if (a.correction === 'pending') {
      // On hold until the buyer answers again; or cut off while the provider was asked: asked again first.
      if (a.reopened || (a.verifying && (await this.lastWord(orderId, hash)))) return;
      if (!queued('unpaid')) await this.post(orderId, 'unpaid', unpaidMessage({ shop: r.merchant, orderId, paymentHash: hash, at: this.now() }), hash);
    }
  }

  private async cancellation(orderId: string): Promise<void> {
    const r = this.own(orderId);
    if (r.cancelNotice !== 'pending' || !r.cancelledAt || r.outbox.some((o) => o.what === 'cancel' && o.to === 'shop')) return;
    await this.post(orderId, 'cancel', cancelMessage({ shop: r.merchant, orderId, at: r.cancelledAt }));
  }

  // --- the shop's answers -----------------------------------------------------------------------

  /**
   * Read the buyer's inbox, act on what the shops said, and fetch an invoice where one is due.
   * Returns a problem to show, or ''. `about`: an order to include however old it is.
   */
  check(about = ''): Promise<string> {
    return this.locked('', () => this.read(about));
  }

  /**
   * "Show code to pay": the whole inbox is read and taken in while nothing else can change this
   * order, and only then, if it is still to be paid, is there a code. It is shown until `until`
   * and then hidden again; nothing is read while it is up. Otherwise `problem` says why not ('' if
   * the order itself now says it, such as a cancellation).
   */
  show(orderId: string): Promise<Shown | { problem: string }> {
    // Stoppable from the start: leaving the page while it waits behind something else stops it too.
    const reveal = { stopped: false };
    this.reveals.add(reveal);
    return this.locked('', () => this.locked(orderId, async () => {
      const account = this.d.account();
      if (reveal.stopped || !account) {
        this.reveals.delete(reveal);
        return { problem: reveal.stopped ? '' : 'Sign in with your phone to read the shop’s answer.' };
      }
      // Only the one open order is ever paid: a finished one isn't even read for.
      const target = this.d.history.get(orderId);
      if (!target || !isOpen(target)) { this.reveals.delete(reveal); return { problem: '' }; }
      // The time counts from the start of the reading, on the clock and on a timer the clock can't move.
      const start = this.now(), started = performance.now();
      const left = () => Math.min(start + SHOW_S - this.now(), SHOW_S - (performance.now() - started) / 1000);
      // The buyer's list as it is now, for all of it: the listener and the reading use the same.
      const inbox = await this.myInbox(account.pubkey), reader = this.readerFor(account.pubkey);
      let ear: Ear | undefined;
      try {
        // Listening from the start, without the phone.
        if (inbox.state === 'ok') ear = await reader.listen({ relays: inbox.relays, signer: account.signer });
        const problem = reveal.stopped ? '' : await this.read(orderId, { held: orderId, stop: () => reveal.stopped, inbox });
        const due = () => unresolvedOf(this.own(orderId))[0];
        // Last, the provider: it may already know that it was paid.
        if (!problem && !reveal.stopped && due()?.verifyUrl) await this.poll(orderId, [due()!]);
        if (problem || reveal.stopped) return { problem }; // no code either way; this says why
        // Before anything else: whatever came in after the listening began, but this TV's own copies, means no code.
        if (!ear || ear.broken() || ear.heard().some((id) => !this.ownWraps.has(id))) return { problem: TRY_AGAIN };
        const r = this.own(orderId), a = due(), now = this.now();
        if (!a || stepOf(r, now) !== 'pay') return { problem: '' };
        const seconds = Math.min(left(), a.expiresAt - now, (r.request?.expiresAt ?? Infinity) - now);
        return seconds < MIN_SHOW_S ? { problem: TRY_AGAIN } : { hash: a.hash, until: now + seconds, seconds };
      } finally {
        ear?.close();
        this.reveals.delete(reveal);
        this.rest();
      }
    }));
  }

  /**
   * `held`: an order whose lock the caller has already. Then only that order takes in what was read,
   * and fetches an invoice; the others do at the next check. `stop`: open nothing more. `inbox`: the
   * relays to read, as the caller already has them.
   */
  private async read(about: string, { held = '', stop, inbox: given }: { held?: string; stop?: () => boolean; inbox?: Inbox } = {}): Promise<string> {
    const account = this.d.account(), at = this.now();
    if (!account) return 'Sign in with your phone to read the shop’s answer.';
    const mine = this.d.history.records.filter((r) => r.mode === 'live' && r.buyer === account.pubkey && (r.orderId === about || at - r.createdAt < FOLLOW_S || unresolvedOf(r).length > 0));
    if (!mine.length) return '';
    const inbox = given ?? (await this.myInbox(account.pubkey));
    const listProblem = buyerInboxProblem(inbox) || (this.listSaved(account.pubkey) ? '' : 'This TV couldn’t save which relays your inbox is on, so it can’t be sure to read them all. Free some space on the TV, then check again.');
    if (inbox.state !== 'ok') { this.ownInbox = null; return listProblem; }
    const reader = this.readerFor(account.pubkey), oldest = Math.min(...mine.map((r) => r.createdAt));
    const result = await reader.read({ relays: inbox.relays, signer: account.signer, clock: () => this.now(), stop, shops: new Set(mine.map((r) => r.merchant)), since: oldest });
    this.rest();
    // Somebody else's turn by now? Then this is none of their business.
    if (this.d.account()?.pubkey !== account.pubkey) return '';
    let problem = result.phoneSilent ? 'Your phone did not answer, so there may be more to read.'
      : result.phoneRefused ? 'Your phone wouldn’t open some messages, so there may be more to read.'
      : result.missing.length ? `Couldn’t read all of your inbox: no full answer from ${relayNames(result.missing)}. Try again in a moment. If it stays that way, remove it from your message relays in your Nostr app.`
      : result.left ? `There are ${result.left} more messages in your inbox to look through. Check again to go on.`
      : result.cut ? 'Your inbox holds more messages than this TV can look through, so an older answer may be missing. Your Nostr app shows them all.' : listProblem;
    // Whatever wasn't read may say "cancelled", so an invoice is only fetched after a complete reading.
    const all = !problem, unnoted = new Set(this.d.history.records.filter((r) => r.mode === 'live' && r.buyer === account.pubkey).map((r) => r.orderId));
    if (!all) this.ownInbox = null; // the list may have changed: looked up again next time
    for (const { orderId } of mine) {
      const job = async () => {
        this.take(orderId, reader.about(this.own(orderId), this.now()));
        unnoted.delete(orderId);
        if (all) await this.offer(orderId);
      };
      if (orderId === held) await job().catch((e: unknown) => { problem ||= messageOf(e); });
      else if (!held) await this.locked(orderId, job).catch((e: unknown) => { problem ||= messageOf(e); });
    }
    reader.tidy(unnoted);
    this.d.onChange?.();
    return problem;
  }

  /**
   * Note what this shop has said about this order, in one write. Safe to repeat. `messages` have
   * all passed gamma.fromShop: from the shop, naming this order, in date. What is older than
   * something already noted changes nothing, however late or often a relay brings it up.
   */
  private take(orderId: string, messages: OrderMessage[]): void {
    if (!messages.length) return;
    const r = this.own(orderId), heard = { ...r.heard }, patch: Partial<OrderRecord> = { answered: true, heard };
    const markOf = (m: OrderMessage): Mark => [m.at, m.id];
    // One by one, oldest first: once it is finished, what comes after is only shown. No new terms, no going back.
    let done = finished(r), ends: 'cancelled' | 'completed' | '' = '', request: MessageOf<'payment-request'> | undefined;
    for (const m of messages) {
      if (m.type === 'status') {
        if (isNewer(markOf(m), heard.status)) { patch.orderStatus = m.status; heard.status = markOf(m); }
        // Once cancelled or completed, always so, whatever came before it.
        if (!done && (m.status === 'cancelled' || m.status === 'completed')) { ends = m.status; done = true; }
      } else if (m.type === 'shipping') {
        if (isNewer(markOf(m), heard.shipping)) { patch.shippingStatus = m.status; heard.shipping = markOf(m); }
      } else if (m.type === 'payment-request' && !done && isNewer(markOf(m), request ? markOf(request) : r.request && [r.request.at, r.request.id])) request = m;
    }
    if (request) {
      const pay = request.payments.filter((p) => p.medium === 'lightning' && p.reference);
      const lightning = (pay.find((p) => looksLikeInvoice(p.reference)) ?? pay[0])?.reference ?? '';
      Object.assign(patch, { problem: undefined, ...withoutUntold(r) });
      patch.request = {
        id: request.id, at: request.at, amountSats: request.amountSats, expiresAt: request.expiresAt,
        lightning: looksLikeInvoice(lightning) ? tidyInvoice(lightning) : lightning.trim(),
        // Anything but the amount agreed to last needs a yes, even one that was agreed to before that.
        ...(request.amountSats === agreedOf(r) ? { answer: 'agreed' as const } : {}),
      };
    }
    // An order status, shipping update or payment request for it says the shop has the order: delivered, whatever
    // a relay said. A chat doesn't: it may be to say it never came. Only the shop's wrap is done with; the
    // buyer's own copy still goes.
    if (r.stage === 'sending' && messages.some((m) => m.type === 'status' || m.type === 'shipping' || m.type === 'payment-request')) Object.assign(patch, { stage: 'sent', outbox: (patch.outbox ?? r.outbox).filter((o) => !(o.to === 'shop' && o.what === 'order')) });
    if (ends) Object.assign(patch, { ...(ends === 'cancelled' ? { cancelled: 'shop' as const } : {}), ...finishing({ ...r, ...patch } as OrderRecord) });
    // Completed once, completed for good: a later status doesn't undo it.
    if (!r.completedAt && (ends === 'completed' || r.orderStatus === 'completed')) patch.completedAt = Math.floor(this.now());
    this.update(orderId, patch);
  }

  // --- an invoice to pay --------------------------------------------------------------------------

  /** Get one if one is due. Whatever goes wrong is noted, and only tried again when the buyer or the shop asks. */
  private async offer(orderId: string): Promise<void> {
    const r = this.own(orderId), { request } = r;
    if (!wantsInvoice(r, this.now(), (this.d.lud16Payment ?? LUD16_PAYMENT) === 'straight-away')) return;
    const stop = (problem: string) => { this.update(orderId, { problem }); };
    let pay = request?.lightning ?? '';
    if (request) {
      if (request.expiresAt !== null && request.expiresAt <= this.now()) return stop('The shop’s payment request has expired.');
      if (!pay) return stop('The shop asked to be paid in a way this TV can’t show yet (not Lightning).');
    } else {
      // `lud16`: the shop's lightning address, as its profile has it now.
      const now = await freshPreferences(r.merchant, this.d);
      if (!now) return stop('Couldn’t read the shop’s lightning address just now.');
      if (now.payment !== 'lud16' || !now.lightning) { this.update(orderId, { pays: 'shop-request' }); return; }
      pay = now.lightning;
    }
    const amountSats = request?.amountSats ?? agreedOf(r), offeredAt = Math.floor(this.now());
    let a: PaymentAttempt;
    const showable = (invoice: string) => { if (!qrOf(invoiceCode(invoice))) throw new InvoiceError('It is too long to show as a QR code.'); };
    try {
      if (looksLikeInvoice(pay)) {
        showable(pay);
        const i = checkInvoice(pay, { sats: amountSats, now: this.now() });
        a = { hash: i.paymentHash, invoice: pay, amountSats, expiresAt: i.expiresAt, offeredAt, payee: i.payee };
      } else {
        const i = await requestInvoice(pay, amountSats, this.net);
        showable(i.pr);
        a = { hash: i.paymentHash, invoice: i.pr, amountSats, expiresAt: i.expiresAt, offeredAt, payee: i.payee, provider: { host: i.host, description: i.description }, ...(i.verify ? { verifyUrl: i.verify } : {}) };
      }
    } catch (e) { return stop(e instanceof InvoiceError ? `The invoice can’t be used. ${e.message}` : `Couldn’t get an invoice (${messageOf(e)}).`); }
    if (this.d.history.claimed(a.hash)) return stop('The invoice can’t be used: it was used before.');
    if (request) a.requestId = request.id;
    const added = (): Partial<OrderRecord> => ({ attempts: [...this.own(orderId).attempts, a] });
    // The shop knows its own request. Of an invoice from its address it is told first ("automatic processing").
    if (request) this.update(orderId, added());
    else await this.post(orderId, 'payment-request', paymentRequestMessage({ shop: r.merchant, orderId, amountSats, invoice: a.invoice, expiresAt: a.expiresAt, at: offeredAt }), a.hash, added);
  }

  // --- the buyer's choices ------------------------------------------------------------------------

  /** Yes or no to the shop's price. After a no, only a newer request from the shop goes any further. */
  async answerPrice(orderId: string, requestId: string, answer: 'agreed' | 'declined'): Promise<string> {
    await this.locked(orderId, async () => {
      const { request } = this.own(orderId);
      if (!request || request.id !== requestId) throw new Error('The shop has sent another request since. Check it again.');
      if (!request.answer) this.update(orderId, { request: { ...request, answer }, ...(answer === 'agreed' ? { agreedSats: request.amountSats } : {}) });
    });
    return answer === 'agreed' ? this.check(orderId) : '';
  }

  /** "I didn't pay it": only once it can't be paid any more, and only then may there be another. */
  async sayNotPaid(orderId: string, hash: string): Promise<string> {
    const waiting = await this.locked(orderId, async () => {
      const find = () => this.own(orderId).attempts.find((a) => a.hash === hash);
      const before = find();
      if (!before) throw new Error('There is no such invoice on this order.');
      if (before.expiresAt > this.now()) throw new Error('That invoice can still be paid. Wait until it has run out.');
      if (before.provenAt) return '';
      const r = this.own(orderId);
      // "I've paid" was sent, or tried at a relay that may have taken it without our knowing: then the shop is
      // owed a correction. One still waiting for its first try is simply never sent.
      const owed = mayHaveTold(before) || r.outbox.some((o) => o.what === 'paid' && o.to === 'shop' && o.hash === hash && o.tried);
      // Taken back first, in one write: whatever happens next, also a restart, "I've paid" never goes out again.
      this.update(orderId, {
        problem: undefined,
        // That the shop may have the claim is kept (toldPaid), so a later "I didn't pay it" still corrects it.
        attempts: r.attempts.map((x) => (x.hash === hash ? { ...without(x, 'saidPaidAt', 'notice', 'reopened'), notPaid: true as const, ...(owed ? { correction: 'pending' as const, verifying: true as const, toldPaid: true as const } : {}) } : x)),
        // Each queued claim goes, and its buyer's copy with it unless that claim's own shop wrap may have got there.
        outbox: retire(r.outbox, (o) => o.what === 'paid' && o.hash === hash),
      });
      // Then the provider has the last word.
      if (await this.lastWord(orderId, hash)) {
        if (find()!.provenAt) return '';
        throw new Error('The payment provider has just said that it was paid. Look in your wallet again.');
      }
      if (!owed) return '';
      return this.tellShop(orderId, hash).catch((e: unknown) => `${messageOf(e)} The shop still has to hear that you didn’t pay: this TV asks your phone again later, or press “Send again now”.`);
    });
    return (await this.check(orderId)) || waiting;
  }

  /** Try again for an invoice that couldn't be had, without needing anything new from the shop. */
  async retry(orderId: string): Promise<string> {
    await this.locked(orderId, async () => { this.update(orderId, { problem: undefined }); });
    return this.check(orderId);
  }

  /**
   * "I've paid", about the invoice that was on screen when it was said. Nothing here can confirm
   * it, so the shop gets an ordinary message and no receipt.
   */
  sayPaid(orderId: string, hash: string): Promise<string> {
    return this.locked(orderId, async () => {
      const a = this.own(orderId).attempts.find((x) => x.hash === hash), r = this.own(orderId);
      if (!a) throw new Error('There is no such invoice on this order.');
      if (finished(r) && !a.reopened) throw new Error(PAID_FINISHED);
      if (quietWithdrawal(r, a)) {
        // The question the provider reopened, answered "I've paid" where nothing new should go: on a finished order,
        // or when the shop has the claim for sure. The correction is withdrawn here, and the claim stands again
        // (sent if a relay took it; otherwise it may have arrived), so it can be taken back once more.
        this.patchAttempt(orderId, hash, { correction: undefined, reopened: undefined, notPaid: undefined, saidPaidAt: Math.floor(this.now()), notice: a.paidAccepted ? 'sent' : 'tried' }, { outbox: retire(r.outbox, (o) => o.what === 'unpaid' && o.hash === hash) });
        // Only said for sure when a relay took the claim and no correction has been tried since.
        return a.paidAccepted ? WITHDRAWN_SURE : WITHDRAWN_UNSURE;
      }
      // "I didn't pay it" is taken back in the same write: a correction still queued never goes.
      if (!a.provenAt && !a.saidPaidAt) this.patchAttempt(orderId, hash, { saidPaidAt: Math.floor(this.now()), notice: 'pending', notPaid: undefined, correction: undefined, reopened: undefined }, { outbox: retire(this.own(orderId).outbox, (o) => o.what === 'unpaid' && o.hash === hash) });
      return this.tellShop(orderId, hash);
    });
  }

  /** The proof of payment (preimage) as the buyer's wallet shows it. It says by itself which of the order's invoices it is for. */
  prove(orderId: string, proof: string): Promise<{ hash: string; waiting: string }> {
    return this.locked(orderId, async () => {
      const preimage = proof.replace(/\s+/g, '').toLowerCase();
      this.own(orderId);
      if (!/^[0-9a-f]{64}$/.test(preimage)) throw new Error('A proof of payment is 64 letters and numbers (0–9, a–f). Your wallet may call it the preimage.');
      let hash = '';
      for (const a of this.own(orderId).attempts) if (await preimageMatches(preimage, a.hash)) hash = a.hash;
      if (!hash) throw new Error('That isn’t the proof for this order’s invoice. Check that it’s the right payment in your wallet.');
      this.settle(orderId, hash, preimage);
      // What the action came to is its own receipt's: only trouble signing that for the shop is thrown.
      return { hash, waiting: await this.tellShop(orderId, hash) };
    });
  }

  /** The order may or may not have arrived; the shop is told either way. */
  cancel(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      await this.poll(orderId);
      const r = this.own(orderId);
      if (!r.cancelled) {
        if (!canCancel(r, this.now())) {
          await this.tellShop(orderId).catch(() => {}); // found out just now? Then the receipt is owed.
          throw new Error('This order has been paid, or may have been. Write to the shop instead.');
        }
        // Saved, and what it makes stale retired, before anything is sent. An order that never reached
        // the shop is only closed here: there is nothing to tell it.
        this.update(orderId, { cancelled: 'buyer', cancelledAt: Math.floor(this.now()), cancelNotice: mayHaveArrived(r) ? 'pending' : undefined, problem: undefined, ...finishing(r) });
      }
      // Then what is owed, in order: a receipt or a correction, then the cancellation.
      return this.tellShop(orderId, 'cancel');
    });
  }

  /** "I've received it": the buyer's word, kept on this TV, nothing sent. It closes the order. */
  received(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      if (!canReceive(this.own(orderId))) return 'Only an open order the shop has sent can be marked as received.';
      this.update(orderId, { receivedAt: Math.floor(this.now()), ...finishing(this.own(orderId)) });
      return '';
    });
  }

  /** "Close this order on this TV": it only stops waiting here, and tells the shop nothing. No code is ever shown for it again. */
  closeHere(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      if (!canClose(this.own(orderId), this.now())) return 'Only an open order that can’t be cancelled any more, such as a paid one, can be closed here.';
      this.update(orderId, { closedAt: Math.floor(this.now()), ...finishing(this.own(orderId)) });
      return '';
    });
  }

  say(orderId: string, text: string): Promise<string> {
    return this.locked(orderId, async () => {
      const body = text.trim().slice(0, 500);
      if (!body) throw new Error('Nothing to send.');
      const r = this.own(orderId);
      if (finished(r)) throw new Error(FINISHED);
      let mine = '';
      await this.post(orderId, 'message', generalMessage({ shop: r.merchant, orderId, text: body, at: this.now() }), undefined, undefined, (id) => { mine = id; });
      // What is said is about this message only, never the rest of the queue.
      const d = deliveryOf(this.own(orderId), 'message', mine);
      return d === 'unconfirmed' ? UNCONFIRMED : d === 'waiting' ? 'Your message isn’t in the shop’s inbox yet. This TV keeps trying.' : '';
    });
  }

  // --- was it paid? ---------------------------------------------------------------------------------

  /** Ask the payment provider (LUD-21) about this order's invoices. True once one is proven paid. */
  pollPayment(orderId: string): Promise<boolean> {
    return this.locked(orderId, async () => {
      await this.poll(orderId);
      await this.tellShop(orderId).catch(() => {}); // owed, and tried again by work()
      return provenOf(this.own(orderId)).length > 0;
    });
  }

  /** Invoices still asked about. (Ending that resolves nothing: see history.unresolvedOf.) */
  private watched(r: OrderRecord): PaymentAttempt[] { return r.attempts.filter((a) => a.verifyUrl && !a.provenAt && this.now() < a.expiresAt + WATCH_S); }

  /** Never throws for a provider that doesn't answer: that says nothing. */
  private async poll(orderId: string, list = this.watched(this.own(orderId))): Promise<void> {
    for (const { hash, verifyUrl } of list) {
      const answer = verifyUrl ? await checkSettled(verifyUrl, this.net).catch(() => null) : null;
      if (!answer?.settled) continue;
      if (!answer.preimage) {
        // News, so it counts for more than an earlier "I didn't pay it": the buyer is asked once more,
        // and a correction still waiting for this word isn't sent.
        const a = this.own(orderId).attempts.find((x) => x.hash === hash);
        // A correction still waiting, also one just asked for, is held: it goes only once the buyer says again that they didn't pay.
        if (!a?.settledAt) this.patchAttempt(orderId, hash, { settledAt: Math.floor(this.now()), notPaid: undefined, ...(a?.correction === 'pending' ? { reopened: true, verifying: undefined } : {}) });
      } else if (await preimageMatches(answer.preimage, hash)) this.settle(orderId, hash, answer.preimage);
      // A proof that doesn't fit the invoice means the answer isn't about this payment.
    }
  }

  /**
   * The provider's last word on an invoice the buyer says wasn't paid: true if it says it was paid
   * after all (proven, or newly settled). Then the shop is owed no correction.
   */
  private async lastWord(orderId: string, hash: string): Promise<boolean> {
    const find = () => this.own(orderId).attempts.find((a) => a.hash === hash)!, before = find();
    await this.poll(orderId, [before]);
    // Proven: settle has withdrawn the correction. Newly settled: poll has held it for the buyer's answer (reopened).
    const a = find(), paid = !!a.provenAt || (!!a.settledAt && !before.settledAt);
    this.patchAttempt(orderId, hash, { verifying: undefined });
    return paid;
  }

  /** Proven, with the receipt owed, in one write: whatever happens next, the shop will get it. */
  private settle(orderId: string, hash: string, preimage: string): void {
    const r = this.own(orderId);
    if (r.attempts.find((a) => a.hash === hash)?.provenAt) return;
    // Paid after all, with the proof: what said otherwise, or said it without proof, isn't sent any more.
    this.patchAttempt(orderId, hash, { provenAt: Math.floor(this.now()), preimage, receipt: 'pending', notice: undefined, notPaid: undefined, correction: undefined, reopened: undefined }, { problem: undefined, outbox: retire(r.outbox, (o) => (o.what === 'unpaid' || o.what === 'paid') && o.hash === hash) });
  }
}
