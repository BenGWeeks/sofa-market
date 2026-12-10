/**
 * An order from start to finish, with the shop directly and to the Gamma market spec. Every side
 * effect is injected, so tests run the whole thing against fake relays.
 *
 *   place     check everything again, have the phone seal the order, SAVE it, then send it
 *   work      finish whatever a timeout or a restart left half-done (safe to call at any time)
 *   check     read the shop's answers; offer its payment request once it passes every check
 *   paid      a receipt to the shop, retried until a relay in its inbox list has it
 *   cancel    a `cancelled` status, before paying
 *
 * Why a retry can't order twice: the encrypted message is saved before its first send, and every
 * later attempt sends those same bytes. A relay that already has them keeps one copy, and the
 * order id inside never changes.
 */
import { findInbox, inboxFrom, BUYER_INBOX_PROBLEM, DM_RELAYS_KIND, SHOP_INBOX_PROBLEM, type Inbox } from '../nostr/inbox';
import type { Mailbox } from '../nostr/mailbox';
import { isSignerTimeout, type RemoteSigner } from '../nostr/signer';
import { checkInvoice, InvoiceError, looksLikeInvoice, preimageMatches, tidyInvoice } from '../pay/bolt11';
import { checkSettled, payParams, requestInvoice, type FetchDeps } from '../pay/lnurl';
import type { CartLine } from './cart';
import { Dispatcher, type Mode } from './dispatch';
import { checkUp, freshPreferences, type Checkup, type FreshDeps } from './fresh';
import { cancelMessage, generalMessage, orderMessage, paymentRequestMessage, receiptMessage, redact, type MessageOf, type OrderMessage } from './gamma';
import { hasWork, recordFromDraft, type OrderHistory, type OrderRecord, type Outgoing, type PaymentDue } from './history';
import { agreedTerms, buildDraft, MAX_RATE_AGE_S, type Delivery, type OrderDraft } from './order';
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
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const phoneProblem = (e: unknown): string => (isSignerTimeout(e) ? 'Your phone did not answer.' : `Your phone said no, or couldn’t do it (${messageOf(e).slice(0, 120)}).`);

export class Orders {
  readonly reader: ReplyReader;
  private readonly now: () => number;
  private readonly net: FetchDeps;
  private busy = new Map<string, Promise<unknown>>();
  private phoneRest = new Map<string, number>();
  private ownInbox: { pubkey: string; at: number; inbox: Inbox } | null = null;

  constructor(private readonly d: OrderDeps) {
    this.reader = new ReplyReader(d.mailbox, d.skipStore);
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

  private update(orderId: string, patch: Partial<OrderRecord>): OrderRecord {
    const r = this.d.history.update(orderId, patch);
    this.d.onChange?.();
    return r;
  }

  private live(orderId: string): OrderRecord {
    const r = this.d.history.get(orderId);
    if (!r) throw new Error('That order is no longer on this TV.');
    if (r.mode !== 'live') throw new Error('This is a practice order: nothing is sent for it.');
    return r;
  }

  private signerFor(r: Pick<OrderRecord, 'buyer'>): RemoteSigner {
    const a = this.d.account();
    if (!a) throw new Error('Sign in with your phone first.');
    if (a.pubkey !== r.buyer) throw new Error('This order belongs to another Nostr account. Sign in with that one.');
    return a.signer;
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
    this.ownInbox = { pubkey, at: this.now(), inbox };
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

  draft(form: OrderForm, checkup: Checkup, r: RatesNow, buyer: string): OrderDraft {
    const option = checkup.options.find((o) => o.coord === form.shipping) ?? null;
    return buildDraft({ orderId: form.orderId, merchant: form.merchant, buyer, lines: checkup.lines, shippingOption: option, rates: r.rates, ratesAt: r.at, delivery: form.delivery, note: form.note, now: this.now() });
  }

  /**
   * Place the order the buyer agreed to (`agreed`, built from `cart` as it was then). Everything
   * is read again first. `orHere`: the buyer chose to go on although the shop recommends an app.
   */
  place(form: OrderForm, agreed: OrderDraft, cart: CartLine[], orHere = false): Promise<PlaceResult> {
    return this.locked(form.orderId, async (): Promise<PlaceResult> => {
      const refuse = (reason: string): PlaceResult => ({ state: 'refused', reason: `${reason} Nothing was sent.` });
      const { dispatcher, history } = this.d;
      const mode: Mode = dispatcher.mode;
      if (history.get(form.orderId)) return refuse('This order has already been placed. See Orders.');
      const account = this.d.account();
      if (mode === 'live' && !account) return refuse('Sign in with your phone first.');
      if (account?.pubkey === form.merchant) return refuse('This is your own shop.');
      if (mode === 'live' && agreed.buyer !== account!.pubkey) return refuse('You signed in with another account since. Check the order again.');

      let checkup: Checkup, draft: OrderDraft;
      try {
        checkup = await this.checkUp(form.merchant, cart);
        if (checkup.blockers.length) return refuse(checkup.blockers.join(' '));
        if (checkup.route.kind === 'app' && !(orHere && checkup.route.orHere)) return { state: 'changed', checkup };
        const option = checkup.options.find((o) => o.coord === form.shipping);
        draft = this.draft(form, checkup, await this.ratesFor([...checkup.lines, ...(option ? [option] : [])]), agreed.buyer);
      } catch (e) { return refuse(messageOf(e)); }
      if (agreedTerms(draft) !== agreedTerms(agreed)) return { state: 'changed', checkup };
      const pays = paysFor(checkup.preferences);

      if (mode !== 'live') {
        if (!history.get(form.orderId)) history.add(recordFromDraft(draft, 'dry-run', pays));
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
      // From here on the order exists: saved first, then sent, then resumed for as long as it takes.
      try {
        history.add(recordFromDraft(draft, 'live', pays, [{ what: 'order', to: 'shop', wrap: wraps.shop }, { what: 'order', to: 'me', wrap: wraps.me }]));
      } catch (e) { return refuse(`This TV couldn’t save the order (${messageOf(e)}).`); }
      this.d.onChange?.();
      const waiting = await this.flush(form.orderId).catch(messageOf);
      if (!waiting) await this.offerStraightAway(form.orderId).catch(() => { /* tried again by work() */ });
      return { state: 'placed', waiting };
    });
  }

  // --- sending --------------------------------------------------------------------------------

  /** Seal, wrap and SAVE a follow-up message, then send what is waiting. Returns '' or why it isn't out yet. */
  private async post(orderId: string, what: Outgoing['what'], template: Parameters<Dispatcher['wrap']>[0], also: Partial<OrderRecord> = {}): Promise<string> {
    const r = this.live(orderId);
    const signer = this.signerFor(r);
    let wraps;
    try { wraps = await this.d.dispatcher.wrap(template, { buyer: r.buyer, shop: r.merchant }, signer, r.mode); } catch (e) { this.phoneRest.set(orderId, this.now() + PHONE_REST_S); throw new Error(phoneProblem(e)); }
    this.update(orderId, { ...also, outbox: [...this.live(orderId).outbox, { what, to: 'shop', wrap: wraps.shop }, { what, to: 'me', wrap: wraps.me }] });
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
    for (const item of [...this.live(orderId).outbox]) {
      const r = this.live(orderId);
      const recipient = item.to === 'shop' ? r.merchant : r.buyer;
      let inbox: Inbox;
      if (item.to === 'me') inbox = await this.myInbox(r.buyer);
      else inbox = shop ??= inboxFrom(await mailbox.ask([...new Set([...relays, ...directories])], [{ kinds: [DM_RELAYS_KIND], authors: [recipient] }]), recipient);
      if (inbox.state !== 'ok') {
        if (item.to === 'me') continue; // the buyer's own copy can wait
        return SHOP_INBOX_PROBLEM[inbox.state];
      }
      const { accepted } = await dispatcher.deliver(item.wrap, { recipient, buyer: r.buyer, relays: inbox.relays }, mailbox, r.mode);
      if (!accepted.length) {
        if (item.to === 'me') continue;
        return 'None of the shop’s inbox relays took the message yet. This TV keeps trying.';
      }
      const done: Partial<OrderRecord> = { outbox: this.live(orderId).outbox.filter((o) => o.wrap.id !== item.wrap.id) };
      if (item.to === 'shop') {
        if (item.what === 'order') done.stage = 'sent';
        if (item.what === 'receipt') { done.receipt = 'sent'; done.preimage = undefined; }
        if (item.what === 'cancel') done.cancelNotice = 'sent';
      }
      this.update(orderId, done);
    }
    return '';
  }

  // --- picking up where we left off -------------------------------------------------------------

  /** Finish anything half-done, on every order or just one. Never throws. */
  async work(only?: string): Promise<void> {
    for (const r of this.d.history.records.filter((x) => x.mode === 'live' && (!only || x.orderId === only))) {
      const watching = !!r.payment?.verifyUrl && !r.paidAt && !r.cancelled && this.now() < r.payment.expiresAt + 3600;
      if (!hasWork(r) && !watching) continue;
      if (!only && r.stage === 'sending' && !r.cancelled && this.now() - r.createdAt > KEEP_TRYING_S) continue;
      await this.locked(r.orderId, async () => {
        if (this.live(r.orderId).outbox.length && !(await this.flush(r.orderId))) await this.offerStraightAway(r.orderId);
        if (watching) await this.poll(r.orderId);
        if (!only && (this.phoneRest.get(r.orderId) ?? 0) > this.now()) return;
        await this.sendReceipt(r.orderId);
        await this.sendCancellation(r.orderId);
      }).catch(() => { /* still pending; tried again next time */ });
    }
  }

  private async sendReceipt(orderId: string): Promise<string> {
    const r = this.live(orderId);
    if (r.receipt !== 'pending' || !r.payment || !r.paidAt) return '';
    if (r.outbox.some((o) => o.what === 'receipt' && o.to === 'shop')) return this.flush(orderId);
    // The same time stamp on every try, so it stays one and the same receipt.
    return this.post(orderId, 'receipt', receiptMessage({ shop: r.merchant, orderId, amountSats: r.payment.amountSats, invoice: r.payment.invoice, preimage: r.preimage ?? '', at: r.paidAt }));
  }

  private async sendCancellation(orderId: string): Promise<string> {
    const r = this.live(orderId);
    if (r.cancelNotice !== 'pending' || !r.cancelledAt) return '';
    if (r.outbox.some((o) => o.what === 'cancel' && o.to === 'shop')) return this.flush(orderId);
    return this.post(orderId, 'cancel', cancelMessage({ shop: r.merchant, orderId, at: r.cancelledAt }));
  }

  // --- the shop's answers -----------------------------------------------------------------------

  /** Read the buyer's inbox and act on what the shops said. Returns a problem to show, or ''. */
  async check(): Promise<string> {
    const account = this.d.account();
    if (!account) return 'Sign in with your phone to read the shop’s answer.';
    const mine = this.d.history.records.filter((r) => r.mode === 'live' && r.buyer === account.pubkey);
    if (!mine.length) return '';
    const inbox = await this.myInbox(account.pubkey);
    if (inbox.state !== 'ok') return BUYER_INBOX_PROBLEM[inbox.state];
    const result = await this.reader.read({
      relays: inbox.relays, buyer: account.pubkey, signer: account.signer, now: this.now(),
      shops: new Set(mine.map((r) => r.merchant)), since: Math.min(...mine.map((r) => r.createdAt)),
    });
    let problem = result.phoneSilent ? 'Your phone did not answer, so there may be more to read.' : result.unreachable ? 'Couldn’t reach your own inbox relays. Try again in a moment.' : '';
    for (const r of mine) {
      const messages = this.reader.about(r);
      if (messages.length) await this.locked(r.orderId, () => this.take(r.orderId, messages)).catch((e) => { problem ||= messageOf(e); });
    }
    return problem;
  }

  /**
   * Act on everything this shop has said about this order so far. Safe to repeat. A general
   * message that names no order counts as an answer (it shows the shop reads these), no more.
   */
  private async take(orderId: string, messages: OrderMessage[]): Promise<void> {
    let r = this.live(orderId);
    const patch: Partial<OrderRecord> = { answered: true };
    // The newest status wins, of either kind.
    const statuses = messages.filter((m): m is MessageOf<'status'> | MessageOf<'shipping'> => (m.type === 'status' || m.type === 'shipping') && !!m.status);
    const latest = statuses.at(-1);
    if (latest?.status) patch.status = latest.status;
    if (latest?.type === 'status' && latest.status === 'cancelled' && !r.cancelled) patch.cancelled = 'shop';
    r = this.update(orderId, patch);

    // The spec: the shop "MUST update the status to confirmed" once it has the payment.
    if (r.payment && !r.paidAt && !r.cancelled && statuses.some((m) => m.type === 'status' && ['confirmed', 'processing', 'completed'].includes(m.status!) && m.at >= r.payment!.offeredAt)) {
      await this.markPaid(orderId, 'shop');
      return;
    }
    if (r.paidAt || r.cancelled) return;

    const requests = messages.filter((m): m is MessageOf<'payment-request'> => m.type === 'payment-request' && !r.declined?.includes(m.id));
    const request = requests.at(-1);
    // Another request for the same amount while an invoice is on screen: the buyer may be paying
    // that one this minute, so it stays until it runs out. Nobody should pay twice.
    const onScreen = !!r.payment && r.payment.expiresAt > this.now() && request?.amountSats === r.payment.amountSats;
    if (request && request.id !== r.request?.id && !onScreen) {
      // About to take an invoice off the screen: has it just been paid?
      if (r.payment?.verifyUrl) { await this.poll(orderId).catch(() => {}); if (this.live(orderId).paidAt) return; }
      const pay = request.payments.filter((p) => p.medium === 'lightning' && p.reference);
      const lightning = pay.find((p) => looksLikeInvoice(p.reference)) ?? pay[0];
      // A request for the amount the buyer agreed to is fine as it is; any other needs a yes.
      const agreed = request.amountSats === (r.request?.agreed ? r.request.amountSats : r.totalSats) || request.amountSats === r.totalSats;
      r = this.update(orderId, { request: { id: request.id, amountSats: request.amountSats, lightning: lightning ? (looksLikeInvoice(lightning.reference) ? tidyInvoice(lightning.reference) : lightning.reference.trim()) : '', expiresAt: request.expiresAt, agreed }, payment: undefined, problem: undefined });
    }
    if (r.request) { if (r.request.agreed && !r.payment) await this.offerFromRequest(orderId); return; }
    if (r.pays === 'lightning-address' && !r.payment) await this.offerFromAddress(orderId);
  }

  /** Only with the setting LUD16_PAYMENT on 'straight-away' (see ./preferences). */
  private async offerStraightAway(orderId: string): Promise<void> {
    if ((this.d.lud16Payment ?? LUD16_PAYMENT) !== 'straight-away') return;
    const r = this.live(orderId);
    if (r.pays === 'lightning-address' && r.stage === 'sent' && !r.payment && !r.request && !r.paidAt && !r.cancelled) await this.offerFromAddress(orderId);
  }

  /** The shop's own request, agreed amount: put its invoice on screen if it passes every check. */
  private async offerFromRequest(orderId: string): Promise<void> {
    const { request } = this.live(orderId);
    if (!request?.agreed) return;
    const refuse = (problem: string) => { this.update(orderId, { payment: undefined, problem }); };
    if (request.expiresAt !== null && request.expiresAt <= this.now()) return refuse('The shop’s payment request has expired.');
    if (!request.lightning) return refuse('The shop asked to be paid in a way this TV can’t show yet (not Lightning).');
    try {
      const due: PaymentDue = looksLikeInvoice(request.lightning)
        ? { source: 'shop-request', invoice: request.lightning, amountSats: request.amountSats, offeredAt: this.now(), ...pick(checkInvoice(request.lightning, { sats: request.amountSats, now: this.now() })) }
        : await this.fromAddress(request.lightning, request.amountSats, 'shop-request');
      if (request.expiresAt !== null) due.expiresAt = Math.min(due.expiresAt, request.expiresAt);
      this.update(orderId, { payment: due, problem: undefined });
    } catch (e) {
      refuse(e instanceof InvoiceError ? `The shop’s payment request can’t be used. ${e.message}` : `Couldn’t get the shop’s invoice (${messageOf(e)}).`);
    }
  }

  private async fromAddress(address: string, sats: number, source: PaymentDue['source']): Promise<PaymentDue> {
    const i = await requestInvoice(address, sats, this.net);
    return { source, invoice: i.pr, paymentHash: i.paymentHash, amountSats: sats, expiresAt: i.expiresAt, offeredAt: this.now(), ...(i.verify ? { verifyUrl: i.verify } : {}) };
  }

  /**
   * `lud16`: an invoice from the shop's lightning address, as its profile has it now. The shop is
   * told which invoice (the spec's "automatic processing") before the code is shown.
   */
  private async offerFromAddress(orderId: string): Promise<void> {
    const r = this.live(orderId);
    const now = await freshPreferences(r.merchant, this.d);
    if (!now) { this.update(orderId, { problem: 'Couldn’t read the shop’s lightning address just now.' }); return; }
    if (now.payment !== 'lud16' || !now.lightning) { this.update(orderId, { pays: 'shop-request', problem: undefined }); return; }
    let due: PaymentDue;
    try { due = await this.fromAddress(now.lightning, r.totalSats, 'lightning-address'); } catch (e) { this.update(orderId, { problem: `Couldn’t get an invoice from the shop’s lightning address (${messageOf(e)}).` }); return; }
    await this.post(orderId, 'payment-request', paymentRequestMessage({ shop: r.merchant, orderId, amountSats: due.amountSats, invoice: due.invoice, at: due.offeredAt }), { payment: due, problem: undefined });
  }

  // --- the buyer's choices ------------------------------------------------------------------------

  /** Say yes to the shop's changed amount. */
  acceptAmount(orderId: string, requestId: string): Promise<void> {
    return this.locked(orderId, async () => {
      const { request } = this.live(orderId);
      if (!request || request.id !== requestId) throw new Error('The shop has sent another request since. Check it again.');
      this.update(orderId, { request: { ...request, agreed: true } });
      await this.offerFromRequest(orderId);
    });
  }

  /** Say no to it: the order stays open, and the shop may send another. */
  declineAmount(orderId: string, requestId: string): Promise<void> {
    return this.locked(orderId, async () => {
      const r = this.live(orderId);
      if (r.request?.id === requestId) this.update(orderId, { request: undefined, payment: undefined, problem: undefined, declined: [...(r.declined ?? []), requestId] });
    });
  }

  /** A new invoice after the last one ran out or couldn't be fetched, where this TV can get one itself. */
  renewInvoice(orderId: string): Promise<void> {
    return this.locked(orderId, async () => {
      if (this.live(orderId).payment?.verifyUrl) await this.poll(orderId); // paid at the last second?
      const r = this.live(orderId);
      if (r.paidAt || r.cancelled) return;
      if (r.request) await this.offerFromRequest(orderId);
      else if (r.pays === 'lightning-address' && (r.answered || (this.d.lud16Payment ?? LUD16_PAYMENT) === 'straight-away')) await this.offerFromAddress(orderId);
    });
  }

  /** "I've paid": nothing can confirm it from here, so the buyer's word goes in the receipt. */
  sayPaid(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      const r = this.live(orderId);
      if (!r.payment) throw new Error('There is no invoice to have paid yet.');
      return r.paidAt ? this.sendReceipt(orderId) : this.markPaid(orderId, 'buyer');
    });
  }

  /** Before paying only. The order may or may not have arrived; the shop is told either way. */
  cancel(orderId: string): Promise<string> {
    return this.locked(orderId, async () => {
      if (this.live(orderId).payment?.verifyUrl && !this.live(orderId).paidAt) await this.poll(orderId).catch(() => {});
      const r = this.live(orderId);
      if (r.paidAt) throw new Error('This order is already paid. Write to the shop instead.');
      if (!r.cancelled) this.update(orderId, { cancelled: 'buyer', cancelledAt: Math.floor(this.now()), cancelNotice: 'pending', payment: undefined, problem: undefined, outbox: r.stage === 'sent' ? r.outbox.filter((o) => o.to === 'me') : [] });
      return this.sendCancellation(orderId);
    });
  }

  say(orderId: string, text: string): Promise<string> {
    return this.locked(orderId, async () => {
      const body = text.trim().slice(0, 500);
      if (!body) throw new Error('Nothing to send.');
      const r = this.live(orderId);
      return this.post(orderId, 'message', generalMessage({ shop: r.merchant, orderId, text: body, at: this.now() }));
    });
  }

  // --- getting paid ---------------------------------------------------------------------------------

  /** Ask the payment provider (LUD-21) whether the invoice on screen has been paid. */
  pollPayment(orderId: string): Promise<boolean> {
    return this.locked(orderId, async () => {
      await this.poll(orderId);
      await this.sendReceipt(orderId).catch(() => {});
      return !!this.live(orderId).paidAt;
    });
  }

  private async poll(orderId: string): Promise<void> {
    const r = this.live(orderId);
    if (!r.payment?.verifyUrl || r.paidAt || r.cancelled) return;
    const { settled, preimage } = await checkSettled(r.payment.verifyUrl, this.net);
    if (!settled) return;
    // A proof that doesn't fit the invoice means the answer isn't about this payment.
    if (preimage && !(await preimageMatches(preimage, r.payment.paymentHash))) return;
    await this.markPaid(orderId, preimage ? 'proof' : 'provider', preimage).catch(() => {});
  }

  /** Paid, with the receipt pending, in one write: whatever happens next, the receipt is still owed. */
  private async markPaid(orderId: string, how: NonNullable<OrderRecord['paidHow']>, preimage?: string): Promise<string> {
    this.update(orderId, { paidAt: Math.floor(this.now()), paidHow: how, receipt: 'pending', problem: undefined, ...(preimage ? { preimage } : {}) });
    return this.sendReceipt(orderId);
  }
}

const pick = (i: { paymentHash: string; expiresAt: number }) => ({ paymentHash: i.paymentHash, expiresAt: i.expiresAt });
