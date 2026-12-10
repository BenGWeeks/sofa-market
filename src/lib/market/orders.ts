/**
 * An order from start to finish, with the shop directly and to the Gamma market spec. Every side
 * effect is injected, so tests run the whole thing against fake relays.
 *
 *   place     check everything again, have the phone seal the order, SAVE it, then send it
 *   work      finish whatever a timeout or a restart left half-done (safe to call at any time)
 *   check     read the shop's answers; offer its payment request once it passes every check
 *   pay       watch every invoice offered until it is proven paid or can't be paid any more
 *   prove     a receipt to the shop, only with the proof, retried until a relay in its inbox list has it
 *   cancel    a `cancelled` status; invoices that might still be paid are watched all the same
 *
 * Why a retry can't order twice: the encrypted message is saved before its first send, and every
 * later attempt sends those same bytes. A relay that already has them keeps one copy, and the
 * order id inside never changes. And a cart can't become two orders: the write that saves the
 * order is also what marks that version of the cart as ordered.
 *
 * Every order belongs to the key that placed it. `own` is the first thing every action does, and
 * `update` does it again before every write, as somebody may sign out while we wait for a relay.
 */
import { findInbox, inboxFrom, BUYER_INBOX_PROBLEM, DM_RELAYS_KIND, SHOP_INBOX_PROBLEM, type Inbox } from '../nostr/inbox';
import type { Mailbox } from '../nostr/mailbox';
import { isSignerTimeout, type RemoteSigner } from '../nostr/signer';
import { checkInvoice, InvoiceError, looksLikeInvoice, preimageMatches, tidyInvoice } from '../pay/bolt11';
import { checkSettled, payParams, requestInvoice, type FetchDeps } from '../pay/lnurl';
import type { CartLine } from './cart';
import { Dispatcher, type Mode } from './dispatch';
import { checkUp, freshPreferences, linesAs, type Checkup, type FreshDeps } from './fresh';
import { cancelMessage, generalMessage, orderMessage, paidMessage, paymentRequestMessage, receiptMessage, redact, type MessageOf, type OrderMessage } from './gamma';
import { currentOf, hasWork, inDoubt, isNewer, isOpen, mightSettle, payable, provenOf, recordFromDraft, reportedOf, shopSaysPaid, type Mark, type OrderHistory, type OrderRecord, type Outgoing, type PaymentAttempt } from './history';
import { agreedTerms, buildDraft, DraftError, MAX_RATE_AGE_S, type Delivery, type OrderDraft } from './order';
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
  /** Is this the only window that may write orders? (See ./lock.) */
  alone?: () => boolean;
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
/** An order that still hasn't got through by then needs the buyer to say "go on": prices and plans change. */
const KEEP_TRYING_S = 24 * 3600;
/** After the phone said no (or nothing), don't ask it again by ourselves for a while. */
const PHONE_REST_S = 15 * 60;
/** The inbox is read back to the oldest order that is still young enough to be answered. */
const FOLLOW_S = 90 * 24 * 3600;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const phoneProblem = (e: unknown): string => (isSignerTimeout(e) ? 'Your phone did not answer.' : 'Your phone said no, or couldn’t do it.');
const OTHER_WINDOW = 'Sofa Market is open in another window. Close that one, then open this one again.';

export class Orders {
  private reader: ReplyReader | null = null;
  private readonly now: () => number;
  private readonly net: FetchDeps;
  private busy = new Map<string, Promise<unknown>>();
  private phoneRest = new Map<string, number>();
  private ownInbox: { pubkey: string; at: number; inbox: Inbox } | null = null;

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
    if (this.d.alone && !this.d.alone()) throw new Error(OTHER_WINDOW);
    const r = this.d.history.get(orderId);
    if (!r) throw new Error('That order is no longer on this TV.');
    if (r.mode !== 'live') throw new Error('This is a practice order: nothing is sent for it.');
    const a = this.d.account();
    if (!a) throw new Error('Sign in with your phone first.');
    if (a.pubkey !== r.buyer) throw new Error('This order belongs to another Nostr account. Sign in with that one.');
    return r;
  }

  private update(orderId: string, patch: Partial<OrderRecord>): OrderRecord {
    this.own(orderId);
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
    this.reader = null;
    this.ownInbox = null;
    this.phoneRest.clear();
  }
  private readerFor(pubkey: string): ReplyReader {
    if (this.reader?.buyer !== pubkey) this.reader = new ReplyReader(this.d.mailbox, pubkey, this.d.skipStore);
    return this.reader;
  }
  /** What the shop has said about one of the signed-in buyer's orders, as far as it has been read. */
  conversation(orderId: string): OrderMessage[] {
    const r = this.own(orderId);
    return this.readerFor(r.buyer).about(r, this.now());
  }

  // --- the buyer's own inbox ------------------------------------------------------------------

  /**
   * Where the buyer receives private messages. Looked up by itself and remembered for an hour,
   * not asked together with a shop's: relays needn't see the two names side by side.
   */
  async myInbox(pubkey: string, fresh = false): Promise<Inbox> {
    const c = this.ownInbox;
    if (!fresh && c && c.pubkey === pubkey && c.inbox.state === 'ok' && this.now() - c.at < INBOX_CACHE_S) return c.inbox;
    const inbox = await findInbox(this.d.mailbox, [...new Set([...this.d.directories, ...this.d.relays])], pubkey);
    if (this.d.account()?.pubkey === pubkey) this.ownInbox = { pubkey, at: this.now(), inbox };
    return inbox;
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
    // In a second window nothing may be written, and `place` will refuse anyway.
    return this.d.alone && !this.d.alone() ? crypto.randomUUID() : this.d.history.intend(merchant, cart[0]?.rev ?? '');
  }

  draft(form: OrderForm, checkup: Checkup, r: RatesNow, buyer: string): OrderDraft {
    const lines = linesAs(checkup, form.posted);
    if (!lines) throw new DraftError('First say whether it has to be posted.');
    const option = checkup.options.find((o) => o.coord === form.shipping) ?? null;
    if (!checkup.options.length && lines.some((l) => l.format === 'physical')) throw new DraftError('This shop lists no way to post everything in your cart, so it can’t be ordered from here.');
    return buildDraft({ orderId: form.orderId, merchant: form.merchant, buyer, lines, shippingOption: option, rates: r.rates, ratesAt: r.at, delivery: form.delivery, note: form.note, now: this.now() });
  }

  /**
   * Place the order the buyer agreed to (`agreed`, built from `cart` as it was then). Everything
   * is read again first. `orHere`: the buyer chose to go on although the shop recommends an app.
   */
  place(form: OrderForm, agreed: OrderDraft, cart: CartLine[], orHere = false): Promise<PlaceResult> {
    return this.locked(form.orderId, async (): Promise<PlaceResult> => {
      const refuse = (reason: string): PlaceResult => ({ state: 'refused', reason: `${reason} Nothing was sent.` });
      const { dispatcher, history } = this.d;
      const mode: Mode = dispatcher.mode, cartRev = cart[0]?.rev ?? '';
      if (this.d.alone && !this.d.alone()) return refuse(OTHER_WINDOW);
      if (history.get(form.orderId) || history.spent(cartRev)) return refuse('This order has already been placed. See Orders.');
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
      // An amount this TV isn't sure of is never turned into an invoice by itself.
      const pays = draft.quote ? 'shop-request' : paysFor(checkup.preferences);

      if (mode !== 'live') {
        history.add(recordFromDraft(draft, 'dry-run', pays, cartRev));
        this.d.onChange?.();
        return { state: 'practice', messages: [redact(orderMessage(draft))] };
      }

      const mine = await this.myInbox(account!.pubkey);
      if (mine.state !== 'ok') return refuse(BUYER_INBOX_PROBLEM[mine.state]);
      if (pays === 'lightning-address') {
        // Would it take this payment at all? (Asks for no invoice.)
        try { await payParams(checkup.preferences.lightning, draft.totalSats, this.net); } catch (e) { return refuse(`This shop’s lightning address can’t take this payment (${messageOf(e)}).`); }
      }

      let wraps;
      try {
        wraps = await dispatcher.wrap(orderMessage(draft), { buyer: draft.buyer, shop: draft.merchant }, account!.signer, mode);
      } catch (e) { return refuse(phoneProblem(e)); }
      if (this.d.account()?.pubkey !== draft.buyer) return refuse('You signed out, or in with another account, before it was sent.');
      // From here on the order exists: saved first, then sent, then resumed for as long as it takes.
      try {
        history.add(recordFromDraft(draft, 'live', pays, cartRev, [{ what: 'order', to: 'shop', wrap: wraps.shop }, { what: 'order', to: 'me', wrap: wraps.me }]));
      } catch (e) { return refuse(`This TV couldn’t save the order (${messageOf(e)}).`); }
      this.d.onChange?.();
      const waiting = await this.flush(form.orderId).catch(messageOf);
      if (!waiting) await this.offerStraightAway(form.orderId).catch(() => { /* tried again by work() */ });
      return { state: 'placed', waiting };
    });
  }

  // --- sending --------------------------------------------------------------------------------

  /** Seal, wrap and SAVE a follow-up message, then send what is waiting. Returns '' or why it isn't out yet. */
  private async post(orderId: string, what: Outgoing['what'], template: Parameters<Dispatcher['wrap']>[0], hash?: string, also: () => Partial<OrderRecord> = () => ({})): Promise<string> {
    const r = this.own(orderId);
    let wraps;
    try { wraps = await this.d.dispatcher.wrap(template, { buyer: r.buyer, shop: r.merchant }, this.d.account()!.signer, r.mode); } catch (e) { this.phoneRest.set(orderId, this.now() + PHONE_REST_S); throw new Error(phoneProblem(e)); }
    const item = { what, ...(hash ? { hash } : {}) };
    this.update(orderId, { ...also(), outbox: [...this.own(orderId).outbox, { ...item, to: 'shop', wrap: wraps.shop }, { ...item, to: 'me', wrap: wraps.me }] });
    return this.flush(orderId);
  }

  /**
   * Send what is waiting for this order, in order, only to the recipient's kind 10050 relays as
   * they are listed right now. Stops at the first message for the shop that no relay took, so a
   * receipt can't get there before its order. Returns '' when the shop has everything.
   */
  private async flush(orderId: string): Promise<string> {
    const { dispatcher, mailbox, relays, directories } = this.d;
    let shop: Inbox | null = null;
    for (const item of [...this.own(orderId).outbox]) {
      const r = this.own(orderId);
      const drop = (): Partial<OrderRecord> => ({ outbox: this.own(orderId).outbox.filter((o) => o.wrap.id !== item.wrap.id) });
      // An invoice nobody can pay any more is no news to the shop.
      if (item.what === 'payment-request' && (r.attempts.find((a) => a.hash === item.hash)?.expiresAt ?? 0) <= this.now()) { this.update(orderId, drop()); continue; }
      const recipient = item.to === 'shop' ? r.merchant : r.buyer;
      let inbox: Inbox;
      if (item.to === 'me') inbox = await this.myInbox(r.buyer);
      else inbox = shop ??= inboxFrom(await mailbox.ask([...new Set([...relays, ...directories])], [{ kinds: [DM_RELAYS_KIND], authors: [recipient] }]), recipient);
      if (inbox.state !== 'ok') {
        if (item.to === 'me') continue; // the buyer's own copy can wait
        return SHOP_INBOX_PROBLEM[inbox.state];
      }
      this.own(orderId);
      const { accepted } = await dispatcher.deliver(item.wrap, { recipient, buyer: r.buyer, relays: inbox.relays }, mailbox, r.mode);
      if (!accepted.length) {
        if (item.to === 'me') continue;
        return 'None of the shop’s inbox relays took the message yet. This TV keeps trying.';
      }
      if (item.to === 'shop' && item.hash && (item.what === 'receipt' || item.what === 'paid')) this.patchAttempt(orderId, item.hash, item.what === 'receipt' ? { receipt: 'sent', preimage: undefined } : { notice: 'sent' }, drop());
      else this.update(orderId, { ...drop(), ...(item.to === 'shop' && item.what === 'order' ? { stage: 'sent' } : {}), ...(item.to === 'shop' && item.what === 'cancel' ? { cancelNotice: 'sent' } : {}) });
    }
    return '';
  }

  // --- picking up where we left off -------------------------------------------------------------

  /** Finish anything half-done on the signed-in buyer's orders, or on just one. Never throws. */
  async work(only?: string): Promise<void> {
    const buyer = this.d.account()?.pubkey;
    if (!buyer) return;
    for (const r of this.d.history.records.filter((x) => x.mode === 'live' && x.buyer === buyer && (!only || x.orderId === only))) {
      const watching = r.attempts.some((a) => a.verifyUrl && mightSettle(a, this.now()));
      if (!hasWork(r) && !watching) continue;
      if (!only && r.stage === 'sending' && !r.cancelled && this.now() - r.createdAt > KEEP_TRYING_S) continue;
      await this.locked(r.orderId, async () => {
        if (this.own(r.orderId).outbox.length && !(await this.flush(r.orderId))) await this.offerStraightAway(r.orderId);
        if (watching) await this.poll(r.orderId);
        if (!only && (this.phoneRest.get(r.orderId) ?? 0) > this.now()) return;
        await this.tellAboutPayments(r.orderId);
        await this.sendCancellation(r.orderId);
      }).catch(() => { /* still pending; tried again next time */ });
    }
  }

  /** The receipts and "I've paid" messages that are owed. The same time stamp on every try, so each stays one and the same message. */
  private async tellAboutPayments(orderId: string): Promise<string> {
    let waiting = '';
    for (const { hash } of this.own(orderId).attempts) {
      const r = this.own(orderId), a = r.attempts.find((x) => x.hash === hash)!;
      const about = { shop: r.merchant, orderId, amountSats: a.amountSats };
      const queued = (what: Outgoing['what']) => r.outbox.some((o) => o.what === what && o.to === 'shop' && o.hash === hash);
      if (a.receipt === 'pending' && a.provenAt && a.preimage) {
        waiting = queued('receipt') ? await this.flush(orderId) : await this.post(orderId, 'receipt', receiptMessage({ ...about, invoice: a.invoice, preimage: a.preimage, at: a.provenAt }), hash);
      } else if (a.notice === 'pending' && a.saidPaidAt) {
        waiting = queued('paid') ? await this.flush(orderId) : await this.post(orderId, 'paid', paidMessage({ ...about, paymentHash: hash, at: a.saidPaidAt }), hash);
      }
    }
    return waiting;
  }

  private async sendCancellation(orderId: string): Promise<string> {
    const r = this.own(orderId);
    if (r.cancelNotice !== 'pending' || !r.cancelledAt) return '';
    if (r.outbox.some((o) => o.what === 'cancel' && o.to === 'shop')) return this.flush(orderId);
    return this.post(orderId, 'cancel', cancelMessage({ shop: r.merchant, orderId, at: r.cancelledAt }));
  }

  // --- the shop's answers -----------------------------------------------------------------------

  /** Read the buyer's inbox and act on what the shops said. Returns a problem to show, or ''. */
  async check(): Promise<string> {
    const account = this.d.account();
    if (!account) return 'Sign in with your phone to read the shop’s answer.';
    const mine = this.d.history.records.filter((r) => r.mode === 'live' && r.buyer === account.pubkey && this.now() - r.createdAt < FOLLOW_S);
    if (!mine.length) return '';
    const inbox = await this.myInbox(account.pubkey);
    if (inbox.state !== 'ok') return BUYER_INBOX_PROBLEM[inbox.state];
    const reader = this.readerFor(account.pubkey);
    const result = await reader.read({
      relays: inbox.relays, signer: account.signer, now: this.now(),
      shops: new Set(mine.map((r) => r.merchant)), since: Math.min(...mine.map((r) => r.createdAt)),
    });
    // Somebody else's turn by now? Then this is none of their business.
    if (this.d.account()?.pubkey !== account.pubkey) return '';
    let problem = result.phoneSilent ? 'Your phone did not answer, so there may be more to read.'
      : result.phoneRefused ? 'Your phone wouldn’t open some messages, so there may be more to read.'
      : result.unreachable ? 'Couldn’t reach your own inbox relays. Try again in a moment.'
      : result.left ? `There are ${result.left} more messages in your inbox to look through. Check again to go on.`
      : result.cut ? 'Your inbox holds more messages than this TV can look through, so an older answer may be missing. Your Nostr app shows them all.' : '';
    for (const r of mine) {
      const messages = reader.about(r, this.now());
      if (messages.length) await this.locked(r.orderId, () => this.take(r.orderId, messages)).catch((e) => { problem ||= messageOf(e); });
    }
    return problem;
  }

  /**
   * Act on what this shop has said about this order. Safe to repeat. `messages` have all passed
   * gamma.fromShop: from the shop, naming this order, in date. What is older than something
   * already acted on changes nothing, however late or often a relay brings it up.
   */
  private async take(orderId: string, messages: OrderMessage[]): Promise<void> {
    let r = this.own(orderId);
    const markOf = (m: OrderMessage): Mark => [m.at, m.id];
    const newest = <T extends OrderMessage['type']>(type: T, than?: Mark) => messages.filter((m): m is MessageOf<T> => m.type === type && isNewer(markOf(m), than)).at(-1);
    const patch: Partial<OrderRecord> = { answered: true }, heard = { ...r.heard };
    const status = newest('status', heard.status), shipping = newest('shipping', heard.shipping);
    if (status) { patch.orderStatus = status.status; heard.status = markOf(status); }
    if (shipping) { patch.shippingStatus = shipping.status; heard.shipping = markOf(shipping); }
    // Once cancelled, always cancelled, whatever came before or after it: nobody should pay for it any more.
    if (!r.cancelled && messages.some((m) => m.type === 'status' && m.status === 'cancelled')) patch.cancelled = 'shop';
    r = this.update(orderId, { ...patch, heard });
    const request = newest('payment-request', heard.request);
    if (r.cancelled || provenOf(r).length) return;
    // The shop says it has its money. Only a request written after that opens the question again.
    if (shopSaysPaid(r) && !(request && request.at > heard.status![0])) return;
    // Another request for the same amount while an invoice is on screen: the buyer may be paying
    // that one this minute, so it stays until it runs out. Nobody should pay twice.
    const onScreen = payable(r, this.now());
    if (request && !(onScreen && onScreen.amountSats === request.amountSats)) {
      const pay = request.payments.filter((p) => p.medium === 'lightning' && p.reference);
      const lightning = pay.find((p) => looksLikeInvoice(p.reference)) ?? pay[0];
      r = this.update(orderId, {
        // The earlier invoice goes off the screen, but stays in `attempts`, where it is still watched.
        current: undefined, problem: undefined, heard: { ...heard, request: markOf(request) },
        request: {
          id: request.id, at: request.at, amountSats: request.amountSats, expiresAt: request.expiresAt,
          lightning: lightning ? (looksLikeInvoice(lightning.reference) ? tidyInvoice(lightning.reference) : lightning.reference.trim()) : '',
          // Anything but the amount agreed to last needs a yes, even one that was agreed to before that.
          agreed: request.amountSats === (r.agreedSats ?? r.totalSats),
        },
      });
    }
    await this.offer(orderId);
  }

  // --- offering an invoice ------------------------------------------------------------------------

  /** Get an invoice on screen if there is one to be had, and every earlier one is out of the way. */
  private async offer(orderId: string): Promise<void> {
    let r = this.own(orderId);
    if (!isOpen(r) || currentOf(r)) return;
    if (r.request ? !r.request.agreed : !(r.pays === 'lightning-address' && (r.answered || this.straightAway))) return;
    // The very invoice that was offered before? (A shop may send its request again.)
    const same = r.request && looksLikeInvoice(r.request.lightning) ? r.attempts.find((a) => a.invoice === r.request!.lightning) : undefined;
    if (inDoubt(r, this.now(), same?.hash).length) {
      // One may have been paid. Ask its provider once more; after that only the buyer can say.
      await this.poll(orderId);
      r = this.own(orderId);
      if (!isOpen(r) || inDoubt(r, this.now(), same?.hash).length) return;
    }
    if (r.request) await this.offerFromRequest(orderId); else await this.offerFromAddress(orderId);
  }

  private get straightAway(): boolean { return (this.d.lud16Payment ?? LUD16_PAYMENT) === 'straight-away'; }
  /** Only with the setting LUD16_PAYMENT on 'straight-away' (see ./preferences). */
  private async offerStraightAway(orderId: string): Promise<void> {
    const r = this.own(orderId);
    if (this.straightAway && r.stage === 'sent' && !r.request && !r.attempts.length) await this.offer(orderId);
  }

  /** The record with one more attempt, and that one on screen. The same invoice again is the same attempt. */
  private withAttempt(orderId: string, a: PaymentAttempt): Partial<OrderRecord> {
    const { attempts } = this.own(orderId), known = attempts.some((x) => x.hash === a.hash);
    // What can't be paid any more and never was needn't be kept for ever.
    const matters = attempts.filter((x) => x.provenAt || x.settledAt || x.saidPaidAt || mightSettle(x, this.now()));
    // (A provider that puts the same hash on a new invoice: whichever is paid, it is one payment.)
    return { attempts: known ? attempts.map((x) => (x.hash === a.hash ? { ...x, ...a } : x)) : [...matters, a], current: a.hash, problem: undefined };
  }

  /** The shop's own request, agreed amount: put its invoice on screen if it passes every check. */
  private async offerFromRequest(orderId: string): Promise<void> {
    const request = this.own(orderId).request!;
    const refuse = (problem: string) => { this.update(orderId, { current: undefined, problem }); };
    if (request.expiresAt !== null && request.expiresAt <= this.now()) return refuse('The shop’s payment request has expired.');
    if (!request.lightning) return refuse('The shop asked to be paid in a way this TV can’t show yet (not Lightning).');
    try {
      let a: PaymentAttempt;
      if (looksLikeInvoice(request.lightning)) {
        const i = checkInvoice(request.lightning, { sats: request.amountSats, now: this.now() });
        a = { hash: i.paymentHash, source: 'shop-request', invoice: request.lightning, amountSats: request.amountSats, offeredAt: Math.floor(this.now()), expiresAt: i.expiresAt, payee: i.payee };
      } else a = await this.fromAddress(request.lightning, request.amountSats, 'shop-request');
      if (request.expiresAt !== null) a.expiresAt = Math.min(a.expiresAt, request.expiresAt);
      this.update(orderId, this.withAttempt(orderId, a));
    } catch (e) {
      refuse(e instanceof InvoiceError ? `The shop’s payment request can’t be used. ${e.message}` : `Couldn’t get the shop’s invoice (${messageOf(e)}).`);
    }
  }

  private async fromAddress(address: string, sats: number, source: PaymentAttempt['source']): Promise<PaymentAttempt> {
    const i = await requestInvoice(address, sats, this.net);
    return { hash: i.paymentHash, source, invoice: i.pr, amountSats: sats, expiresAt: i.expiresAt, offeredAt: Math.floor(this.now()), payee: i.payee, provider: { host: i.host, description: i.description }, ...(i.verify ? { verifyUrl: i.verify } : {}) };
  }

  /**
   * `lud16`: an invoice from the shop's lightning address, as its profile has it now. The shop is
   * told which invoice (the spec's "automatic processing"), and only once it has been is the code
   * shown (see history.payable).
   */
  private async offerFromAddress(orderId: string): Promise<void> {
    const r = this.own(orderId);
    const now = await freshPreferences(r.merchant, this.d);
    if (!now) { this.update(orderId, { problem: 'Couldn’t read the shop’s lightning address just now.' }); return; }
    if (now.payment !== 'lud16' || !now.lightning) { this.update(orderId, { pays: 'shop-request', problem: undefined }); return; }
    let a: PaymentAttempt;
    try { a = await this.fromAddress(now.lightning, r.agreedSats ?? r.totalSats, 'lightning-address'); } catch (e) { this.update(orderId, { problem: `Couldn’t get an invoice from the shop’s lightning address (${messageOf(e)}).` }); return; }
    await this.post(orderId, 'payment-request', paymentRequestMessage({ shop: r.merchant, orderId, amountSats: a.amountSats, invoice: a.invoice, expiresAt: a.expiresAt, at: a.offeredAt }), a.hash, () => this.withAttempt(orderId, a));
  }

  // --- the buyer's choices ------------------------------------------------------------------------

  /** Say yes to the shop's changed amount. */
  acceptAmount(orderId: string, requestId: string): Promise<void> {
    return this.locked(orderId, async () => {
      const { request } = this.own(orderId);
      if (!request || request.id !== requestId) throw new Error('The shop has sent another request since. Check it again.');
      this.update(orderId, { agreedSats: request.amountSats, request: { ...request, agreed: true } });
      await this.offer(orderId);
    });
  }

  /** Say no to it: the order stays open, and the shop may send another. This one never comes back. */
  declineAmount(orderId: string, requestId: string): Promise<void> {
    return this.locked(orderId, async () => {
      const r = this.own(orderId);
      if (r.request?.id === requestId) this.update(orderId, { request: undefined, current: undefined, problem: undefined });
    });
  }

  /** "I haven't paid those": only then may another invoice be shown. They are still watched. */
  sayNotPaid(orderId: string, hashes: string[]): Promise<void> {
    return this.locked(orderId, async () => {
      for (const a of this.own(orderId).attempts) if (hashes.includes(a.hash) && !a.provenAt) this.patchAttempt(orderId, a.hash, { notPaid: true, saidPaidAt: undefined, notice: undefined });
      this.clearExpired(orderId);
      await this.offer(orderId);
    });
  }

  /** Try again for an invoice, after the last one ran out or couldn't be fetched. */
  renewInvoice(orderId: string): Promise<void> {
    return this.locked(orderId, async () => {
      this.clearExpired(orderId);
      await this.offer(orderId);
    });
  }
  private clearExpired(orderId: string): void {
    if ((currentOf(this.own(orderId))?.expiresAt ?? Infinity) <= this.now()) this.update(orderId, { current: undefined });
  }

  /**
   * "I've paid", about the invoice that was on screen when it was said. Nothing here can confirm
   * it, so the shop gets an ordinary message and no receipt.
   */
  sayPaid(orderId: string, hash: string): Promise<string> {
    return this.locked(orderId, async () => {
      const a = this.own(orderId).attempts.find((x) => x.hash === hash);
      if (!a) throw new Error('There is no such invoice on this order.');
      if (!a.provenAt && !a.saidPaidAt) this.patchAttempt(orderId, hash, { saidPaidAt: Math.floor(this.now()), notice: 'pending', notPaid: undefined });
      return this.tellAboutPayments(orderId);
    });
  }

  /** The proof of payment (preimage) as the buyer's wallet shows it. Right or wrong can be checked here. */
  prove(orderId: string, hash: string, proof: string): Promise<string> {
    return this.locked(orderId, async () => {
      const a = this.own(orderId).attempts.find((x) => x.hash === hash), preimage = proof.replace(/\s+/g, '').toLowerCase();
      if (!a) throw new Error('There is no such invoice on this order.');
      if (!/^[0-9a-f]{64}$/.test(preimage)) throw new Error('A proof of payment is 64 letters and numbers (0–9, a–f). Your wallet may call it the preimage.');
      if (!(await preimageMatches(preimage, hash))) throw new Error('That isn’t the proof for this invoice. Check that it’s the right payment in your wallet.');
      this.settle(orderId, hash, preimage);
      return this.tellAboutPayments(orderId);
    });
  }

  /**
   * The order may or may not have arrived; the shop is told either way. Invoices already offered
   * stay on record and are watched: one of them may be on its way to being paid.
   */
  cancel(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      await this.poll(orderId);
      const r = this.own(orderId);
      await this.tellAboutPayments(orderId).catch(() => {}); // found out just now? Then the receipt is owed.
      if (provenOf(r).length || reportedOf(r).length || shopSaysPaid(r)) throw new Error('This order has been paid, or may have been. Write to the shop instead.');
      if (!r.cancelled) this.update(orderId, { cancelled: 'buyer', cancelledAt: Math.floor(this.now()), cancelNotice: 'pending', current: undefined, problem: undefined, outbox: r.stage === 'sent' ? r.outbox.filter((o) => o.to === 'me') : [] });
      return this.sendCancellation(orderId);
    });
  }

  say(orderId: string, text: string): Promise<string> {
    return this.locked(orderId, async () => {
      const body = text.trim().slice(0, 500);
      if (!body) throw new Error('Nothing to send.');
      const r = this.own(orderId);
      return this.post(orderId, 'message', generalMessage({ shop: r.merchant, orderId, text: body, at: this.now() }));
    });
  }

  // --- getting paid ---------------------------------------------------------------------------------

  /** Ask the payment provider (LUD-21) about every invoice of this order that might have been paid. */
  pollPayment(orderId: string): Promise<boolean> {
    return this.locked(orderId, async () => {
      await this.poll(orderId);
      await this.tellAboutPayments(orderId).catch(() => {}); // owed, and tried again by work()
      return provenOf(this.own(orderId)).length > 0;
    });
  }

  /** Never throws for a provider that doesn't answer: that says nothing, and the invoice stays in doubt. */
  private async poll(orderId: string): Promise<void> {
    for (const { hash, verifyUrl } of this.own(orderId).attempts.filter((a) => a.verifyUrl && mightSettle(a, this.now()))) {
      const answer = await checkSettled(verifyUrl!, this.net).catch(() => null);
      if (!answer?.settled) continue;
      if (!answer.preimage) {
        // News, so it counts for more than an earlier "I haven't paid": the buyer is asked once more.
        if (!this.own(orderId).attempts.find((a) => a.hash === hash)?.settledAt) this.patchAttempt(orderId, hash, { settledAt: Math.floor(this.now()), notPaid: undefined });
      } else if (await preimageMatches(answer.preimage, hash)) this.settle(orderId, hash, answer.preimage);
      // A proof that doesn't fit the invoice means the answer isn't about this payment.
    }
  }

  /** Proven, with the receipt owed, in one write: whatever happens next, the shop will get it. */
  private settle(orderId: string, hash: string, preimage: string): void {
    if (this.own(orderId).attempts.find((a) => a.hash === hash)?.provenAt) return;
    this.patchAttempt(orderId, hash, { provenAt: Math.floor(this.now()), preimage, receipt: 'pending', notice: undefined, notPaid: undefined }, { problem: undefined });
  }
}
