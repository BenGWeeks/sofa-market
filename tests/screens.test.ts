// @vitest-environment jsdom
/**
 * The real app, mounted, in a build that can order, with pretend relays, a pretend phone and a
 * pretend shop: what is on the screen, and what a press of a button does, while something else is
 * still under way.
 */
import { generateSecretKey } from 'nostr-tools/pure';
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import type { OrderRecord, PaymentAttempt } from '../src/lib/market/history';
import type { Screen } from '../src/lib/nav/router.svelte';
import { fakeSigner, MERCHANT, MERCHANT_SK, signed, type FakeSigner } from './helpers/fakes';
import { makeInvoice } from './helpers/invoice';
import { checkInvoice } from '../src/lib/pay/bolt11';
import { FakeSocket, liveSockets, setRelays, type FakeRelay } from './helpers/relays';
import { paymentRequest, shopOpens, statusUpdate, wrapFrom } from './helpers/shop';

vi.mock('../src/lib/ordering', async (original) => ({ ...(await original<object>()), ORDERING: true }));

const NOW = Math.floor(Date.now() / 1000), TOTAL = 100, ORDER_ID = '7c1f2f0e-0000-4000-8000-000000000002';
const MARKETS = ['relay.plebeian.market', 'relay.conduit.market', 'relay.ditto.pub'];
const book = (price = '100', at = NOW - 1000) => signed(MERCHANT_SK, 30402, [['d', 'book'], ['title', 'A quiet book'], ['price', price, 'SATS'], ['type', 'simple', 'digital'], ['stock', '5']], '', at);
const pen = signed(MERCHANT_SK, 30402, [['d', 'pen'], ['title', 'A loud pen'], ['price', '7', 'SATS'], ['type', 'simple', 'digital'], ['stock', '5']], '', NOW - 1000);
const BOOK = `30402:${MERCHANT}:book`, PEN = `30402:${MERCHANT}:pen`;
const inboxOf = (sk: Uint8Array, ...hosts: string[]) => signed(sk, 10050, hosts.map((h) => ['relay', `wss://${h}`]), '', NOW - 1000);

let stop: (() => void) | undefined, app: AppState, flush: () => void, relays: Record<string, FakeRelay>, buyerSk: Uint8Array, phone: FakeSigner;

const signIn = (who: FakeSigner) => app.adopt(who, { clientSecret: 'ab'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'] }, userPubkey: who.pubkey });
async function start(screen: Screen, prepare: () => void = () => {}) {
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  app.reloadPage = () => {}; // jsdom can't reload
  const { default: App } = await import('../src/App.svelte');
  app.start();
  signIn(phone);
  app.setMode('live', true);
  await vi.waitFor(() => expect(app.ordersHere).toBe('yes'));
  prepare();
  app.router.stack = [{ screen }];
  const running = mount(App, { target: document.getElementById('app')! });
  stop = () => void unmount(running);
  (flush = () => flushSync())();
}
/** Runs the clock; the app, its relays and its timers all go by it. */
const pass = async (ms: number) => { for (let left = ms; left > 0; left -= 500) { await vi.advanceTimersByTimeAsync(Math.min(500, left)); await settle(); } };
/** The browser's history and the phone's encryption take real moments, which the pretend clock doesn't cover. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); flush(); };
const until = async (what: () => void) => { for (let i = 0; i < 100; i++) { try { what(); return; } catch { await pass(100); } } what(); };
const page = () => document.querySelector('.content')!.textContent!;
const everything = () => document.body.textContent!;
const button = (name: string) => [...document.querySelectorAll('button')].filter((b) => b.dataset.key === name || b.textContent!.trim() === name).at(-1)!;
const press = async (name: string) => { expect(button(name), name).toBeTruthy(); button(name).click(); await settle(); await settle(); };
const code = () => document.querySelector('.content svg[aria-label="QR code"]');
const dialog = () => app.router.dialogs.at(-1)?.dialog;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  localStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver ??= class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n: string, _o: unknown, cb: (l: object) => unknown) => cb({}) } });
  buyerSk = generateSecretKey();
  phone = fakeSigner(buyerSk);
  const shop = [book(), pen, signed(MERCHANT_SK, 0, [], JSON.stringify({ name: 'Paper shop' }), NOW - 1000), inboxOf(MERCHANT_SK, 'shop-inbox.example'), inboxOf(buyerSk, 'my-inbox.example', 'my-second.example')];
  relays = Object.fromEntries(MARKETS.map((m) => [m, { after: 5, events: [...shop] }]));
  for (const i of ['shop-inbox.example', 'my-inbox.example', 'my-second.example']) relays[i] = { after: 5, events: [], writable: true };
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

const order = (over: Partial<OrderRecord> = {}): OrderRecord => ({
  orderId: ORDER_ID, merchant: MERCHANT, buyer: phone.pubkey, createdAt: NOW - 600, totalSats: TOTAL, lines: [{ address: BOOK, title: 'A quiet book', quantity: 1, listed: { amount: 100, currency: 'SATS' } }],
  mode: 'live', stage: 'sent', pays: 'shop-request', outbox: [], attempts: [], ...over,
});
const restock = (price: string) => { for (const m of MARKETS) relays[m]!.events = relays[m]!.events.map((e) => (e.kind === 30402 && e.tags[0]![1] === 'book' ? book(price, NOW - 10) : e)); };
const at = () => Math.floor(Date.now() / 1000);
const shopSays = async (host: string, t: EventTemplate) => { relays[host]!.events.push(await wrapFrom(t, phone.pubkey)); };
const asks = (preimage?: string) => paymentRequest({ order: ORDER_ID, to: phone.pubkey, at: at(), sats: TOTAL, pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: at(), preimage })]] });

describe('a code to pay, on screen', () => {
  /** The order's page, with an invoice from the shop ready: no code yet. */
  const ready = async () => {
    await shopSays('my-inbox.example', asks());
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(order()));
    await until(() => expect(button('show')).toBeTruthy());
    expect(code()).toBeNull();
  };
  const showing = async () => { await press('show'); await until(() => expect(code()).not.toBeNull()); };

  it('shows only after "Show code to pay" has read everything, counts down from 90 seconds, then hides', async () => {
    await ready();
    expect(page()).toMatch(/Ready to pay.*Press “Show code to pay”/);
    await showing();
    expect(page()).toMatch(/The code hides in 9\d seconds/);
    expect(page()).toMatch(/If the shop cancels while this is showing, this TV can’t take the code back\./);
    // Nothing is read while it is up: a cancellation now isn't seen, as the screen says.
    await pass(2000);
    await shopSays('my-second.example', statusUpdate({ order: ORDER_ID, to: phone.pubkey, at: at(), status: 'cancelled' }));
    await pass(60_000);
    expect(code()).not.toBeNull();
    expect(page()).toMatch(/The code hides in [1-3]\d seconds/);
    await pass(30_000);
    expect(code()).toBeNull();
    expect(button('show')).toBeTruthy();
    // The next time, it is read first.
    await press('show');
    await until(() => expect(page()).toMatch(/The shop cancelled this order/));
    expect(code()).toBeNull();
  });

  it('a cancellation that arrives during the read means no code at any moment', async () => {
    await ready();
    relays['my-second.example']!.after = 3000;
    const { nip44Decrypt } = phone;
    phone.nip44Decrypt = async (peer, text) => { await new Promise((r) => setTimeout(r, 1500)); return nip44Decrypt(peer, text); };
    await press('show');
    await shopSays('my-second.example', statusUpdate({ order: ORDER_ID, to: phone.pubkey, at: at(), status: 'cancelled' }));
    for (let i = 0; i < 30; i++) { await pass(500); expect(code()).toBeNull(); }
    expect(page()).toMatch(/The shop cancelled this order/);
  });

  it('goes at once when the order moves on while it shows: a cancellation found by "Check for an answer"', async () => {
    await ready();
    await showing();
    await shopSays('my-inbox.example', statusUpdate({ order: ORDER_ID, to: phone.pubkey, at: at(), status: 'cancelled' }));
    await press('check');
    await until(() => expect(page()).toMatch(/The shop cancelled this order/));
    expect(code()).toBeNull();
    expect(button('show')).toBeUndefined();
  });

  it('"Check for an answer" takes the code away at once, also when the check fails or waits behind a reveal', async () => {
    await ready();
    await showing();
    relays['my-inbox.example']!.after = 'down';
    await press('check');
    expect(code()).toBeNull(); // before anything has been read
    await pass(20_000);
    expect(code()).toBeNull();
    expect(button('show')).toBeTruthy();
    relays['my-inbox.example']!.after = 5;
    // Pressed while a reveal is still reading: the reveal shows nothing.
    relays['my-second.example']!.after = 3000;
    await press('show');
    await press('check');
    for (let i = 0; i < 20; i++) { await pass(500); expect(code()).toBeNull(); }
    relays['my-second.example']!.after = 5;
    await showing();
  });

  it('the TV’s clock put back doesn’t keep the code longer', async () => {
    await ready();
    await showing();
    await pass(10_000);
    vi.setSystemTime(Date.now() - 3_600_000);
    await pass(1000);
    expect(page()).toMatch(/The code hides in [78]\d seconds/);
    await pass(80_000);
    expect(code()).toBeNull();
  });

  it('leaving the page during the reveal stops it: the phone opens nothing more, and the connections close', async () => {
    await ready();
    for (let i = 0; i < 4; i++) await shopSays('my-inbox.example', statusUpdate({ order: ORDER_ID, to: phone.pubkey, at: at() + i, status: 'pending', content: `note ${i}` }));
    const { nip44Decrypt } = phone;
    let opened = 0;
    phone.nip44Decrypt = async (peer, text) => { opened++; await new Promise((r) => setTimeout(r, 1500)); return nip44Decrypt(peer, text); };
    await press('show');
    await until(() => expect(opened).toBeGreaterThan(0));
    app.router.back();
    const then = opened;
    await pass(30_000);
    expect(opened).toBeLessThanOrEqual(then + 1); // the one under way, at most
    expect([liveSockets.get('my-inbox.example'), liveSockets.get('my-second.example')]).toEqual([0, 0]);
  });

  it('a note from the shop that runs out goes from the screen by itself', async () => {
    const note = paymentRequest({ order: ORDER_ID, to: phone.pubkey, at: at(), sats: TOTAL, content: 'Pay within the minute', expiration: at() + 60, pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: at() })]] });
    await shopSays('my-inbox.example', note);
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(order()));
    await until(() => expect(page()).toMatch(/Shop says: “Pay within the minute”/));
    await pass(61_000);
    expect(page()).not.toMatch(/Pay within the minute/);
  });

  it('no code while one of the two inbox relays doesn’t answer, and it says which', async () => {
    await ready();
    relays['my-second.example']!.after = 'down';
    await press('show');
    for (let i = 0; i < 8; i++) { await pass(5000); expect(code()).toBeNull(); }
    expect(everything()).toMatch(/no full answer from my-second\.example\. .*remove it from your message relays/);
    relays['my-second.example']!.after = 5;
    await showing();
  });

  it('a newer invoice for the same amount: the old one isn’t shown again, and the new one waits for an answer about it', async () => {
    await ready();
    await showing();
    const first = code()!.innerHTML;
    await pass(91_000);
    await shopSays('my-second.example', asks('33'.repeat(32)));
    await press('show');
    await until(() => expect(page()).toMatch(/Don’t pay the last code.*The shop has sent a newer payment request.*shows no other code until you answer/));
    expect(code()).toBeNull();
    await pass(3_600_000);
    expect(page()).toMatch(/Did you pay\?/);
    await press('not-paid');
    await shopSays('my-inbox.example', asks('34'.repeat(32)));
    await press('I haven’t paid');
    await until(() => expect(button('show')).toBeTruthy());
    await showing();
    expect(code()!.innerHTML).not.toBe(first);
  });

  it('when the shop has moved on, the buyer can still write to it, prove a payment, or say there was none', async () => {
    await ready();
    await showing();
    await pass(2000);
    await shopSays('my-inbox.example', statusUpdate({ order: ORDER_ID, to: phone.pubkey, at: at(), status: 'processing' }));
    await pass(3_700_000);
    await press('check');
    await until(() => expect(page()).toMatch(/The shop says: Being prepared/));
    for (const key of ['write', 'proof', 'not-paid']) expect(button(key), key).toBeTruthy();
    await press('not-paid');
    await press('I haven’t paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts).toMatchObject([{ notPaid: true }]));
    expect(button('proof')).toBeTruthy(); // it may still turn up in the wallet
    await until(() => expect((button('write') as HTMLButtonElement).disabled).toBe(false));
    await press('write');
    expect(dialog()).toMatchObject({ kind: 'keyboard', title: 'Message the shop' });
  });
});

describe('"Buy from the shop" pressed again while the order is being placed', () => {
  let approve: () => void, deny: () => void;
  const orders = () => app.history.records.filter((r) => r.mode === 'live');
  const atTheShop = async () => Promise.all(relays['shop-inbox.example']!.events.map((e: NostrEvent) => shopOpens(e)));
  /** From the listing to "Place real order", with the phone not answering yet. */
  const slowCheckout = async () => {
    const { signEvent } = phone, waiting: ((yes: boolean) => void)[] = [];
    approve = () => { phone.signEvent = signEvent; waiting.forEach((answer) => answer(true)); };
    deny = () => { waiting.forEach((answer) => answer(false)); };
    await start({ name: 'product', address: BOOK });
    await until(() => expect(button('Buy from the shop')).toBeTruthy());
    await press('Buy from the shop');
    await until(() => expect(button('f-email')).toBeTruthy());
    await press('f-email');
    const typed = dialog();
    if (typed?.kind !== 'keyboard') throw new Error('no keyboard');
    await app.router.closeDialog();
    await typed.onSubmit('buyer@mail.example');
    await settle();
    await press('review');
    phone.signEvent = async (t) => { await new Promise<void>((yes, no) => waiting.push((ok) => (ok ? yes() : no(new Error('denied'))))); return signEvent(t); };
    await press('place');
    await press('Place real order');
    await until(() => expect(waiting).not.toHaveLength(0));
  };
  const again = async () => {
    app.router.back();
    await until(() => expect(button('Buy from the shop')).toBeTruthy());
    await press('Buy from the shop');
  };

  it('shows that order instead of a second checkout, and there is only one', async () => {
    await slowCheckout();
    const rev = app.cart.revision(MERCHANT);
    // The listing has changed since: that isn't for the order under way, or for its cart.
    restock('120');
    for (let i = 0; i < 2; i++) {
      await again();
      await pass(3000);
      expect(page()).toMatch(/already on its way/);
      expect(button('place') ?? button('review')).toBeUndefined();
      expect(app.cart.revision(MERCHANT)).toBe(rev);
      expect(app.catalog.cached(BOOK)?.price.amount).toBe(120);
    }
    approve();
    await until(() => expect(app.router.current.screen.name).toBe('order'));
    expect(orders()).toHaveLength(1);
    expect(app.cart.lines).toEqual([]);
    await pass(2000);
    expect((await atTheShop()).map((m) => m.rumor.kind)).toEqual([16]);
    expect(page()).toMatch(/Waiting for the shop/);
  });

  it('turned down on the phone: the second screen becomes an ordinary checkout, for the same order', async () => {
    await slowCheckout();
    const rev = app.cart.revision(MERCHANT);
    await again();
    expect(page()).toMatch(/already on its way/);
    const before = app.orders.underWay(MERCHANT, phone.pubkey);
    deny();
    await until(() => expect(button('f-email')).toBeTruthy());
    expect(page()).not.toMatch(/already on its way/);
    expect(orders()).toEqual([]);
    expect(app.orders.intend(MERCHANT, app.cart.forMerchant(MERCHANT))).toBe(before);
    expect(app.cart.revision(MERCHANT)).toBe(rev);
  });

  it('sends what was confirmed: the details can’t be changed meanwhile, and a change made anyway isn’t sent', async () => {
    await start({ name: 'product', address: BOOK });
    await until(() => expect(button('Buy from the shop')).toBeTruthy());
    await press('Buy from the shop');
    await until(() => expect(button('f-email')).toBeTruthy());
    await press('f-email');
    const first = dialog();
    if (first?.kind !== 'keyboard') throw new Error('no keyboard');
    await app.router.closeDialog();
    await first.onSubmit('buyer@mail.example');
    await settle();
    await press('review');
    // The listing is read again when the order is placed: slowly, this time.
    for (const m of MARKETS) relays[m]!.after = (f) => (f.kinds?.includes(30402) ? 4000 : 5);
    await press('place');
    await press('Place real order');
    await pass(500);
    const change = button('change') as HTMLButtonElement;
    expect(change.disabled).toBe(true);
    // As if the remote pressed it all the same.
    change.disabled = false;
    await press('change');
    await until(() => expect(button('f-email')).toBeTruthy());
    await press('f-email');
    const typed = dialog();
    if (typed?.kind !== 'keyboard') throw new Error('no keyboard');
    await app.router.closeDialog();
    await typed.onSubmit('other@mail.example');
    await settle();
    expect(page()).toMatch(/other@mail\.example/);
    await until(() => expect(orders()).toHaveLength(1));
    await pass(2000);
    const sent = await atTheShop();
    expect(sent.map((m) => m.rumor.kind)).toEqual([16]);
    expect(sent[0]!.rumor.tags.filter((t) => t[0] === 'email')).toEqual([['email', 'buyer@mail.example']]);
  });

  it('what was added to the cart meanwhile is still there afterwards', async () => {
    await slowCheckout();
    app.router.push({ name: 'product', address: PEN });
    await until(() => expect(button('Add to cart')).toBeTruthy());
    await press('Add to cart');
    approve();
    await until(() => expect(orders()).toHaveLength(1));
    await until(() => expect(everything()).toMatch(/You changed your cart meanwhile/));
    expect(app.cart.lines.map((l) => l.title)).toEqual(['A quiet book', 'A loud pen']);
    expect(app.router.current.screen).toEqual({ name: 'product', address: PEN }); // and nobody is taken away from here
  });
});

describe('one open order at a time', () => {
  it('Buy says to finish the open order first and opens it; once it has been received, checkout is back', async () => {
    localStorage.setItem('sofa-market:journal', '[]');
    await start({ name: 'product', address: BOOK }, () => app.history.add(order({ orderStatus: 'confirmed', heard: { status: [NOW - 500, 'aa'] } })));
    expect(localStorage.getItem('sofa-market:journal')).toBeNull(); // a test build's note store, deleted on load
    await until(() => expect(button('Buy from the shop')).toBeTruthy());
    await press('Buy from the shop');
    await until(() => expect(page()).toMatch(/Finish your current order first/));
    expect(button('f-email') ?? button('place')).toBeUndefined();
    await press('Open that order');
    await until(() => expect(app.router.current.screen).toEqual({ name: 'order', orderId: ORDER_ID }));
    // Not before it has been sent.
    expect(button('received')).toBeUndefined();
    app.history.update(ORDER_ID, { shippingStatus: 'shipped', heard: { status: [NOW - 500, 'aa'], shipping: [NOW - 400, 'bb'] } });
    app.historyChanged();
    await settle();
    const sent = relays['shop-inbox.example']!.events.length;
    await press('received');
    await until(() => expect(app.history.get(ORDER_ID)!.receivedAt).toBeGreaterThan(0));
    expect(relays['shop-inbox.example']!.events.length).toBe(sent); // nothing is sent
    expect(button('received')).toBeUndefined();
    expect(page()).toMatch(/Received/);
    app.router.push({ name: 'checkout', merchant: MERCHANT });
    await until(() => expect(button('f-email')).toBeTruthy());
    expect(page()).not.toMatch(/Finish your current order first/);
  });
});

describe('a paid order closed on this TV', () => {
  it('asks first, says it tells the shop nothing, sends nothing, and then shows it closed', async () => {
    const invoice = makeInvoice({ sats: TOTAL, at: NOW - 500 }), i = checkInvoice(invoice, { sats: TOTAL, now: NOW - 400 });
    const reported = order({ attempts: [{ hash: i.paymentHash, invoice, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 500, payee: i.payee, saidPaidAt: NOW - 300 }], answered: true });
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reported));
    await until(() => expect(button('close-here')).toBeTruthy());
    expect(button('cancel')).toBeUndefined();
    const sent = relays['shop-inbox.example']!.events.length;
    await press('close-here');
    const asked = dialog();
    if (asked?.kind !== 'confirm') throw new Error('no confirmation');
    expect(asked.body).toMatch(/only stops waiting here; it tells the shop nothing/);
    expect(app.history.get(ORDER_ID)!.closedAt).toBeUndefined(); // not before the yes
    await app.router.closeDialog();
    await asked.onConfirm();
    await settle();
    await until(() => expect(page()).toMatch(/Closed on this TV/));
    expect([relays['shop-inbox.example']!.events.length, button('close-here'), button('show'), app.openOrder()]).toEqual([sent, undefined, undefined, '']);
  });
});

describe('a finished order on its page', () => {
  const told = (notice?: 'tried' | 'sent') => {
    const invoice = makeInvoice({ sats: TOTAL, at: NOW - 7200 }), i = checkInvoice(invoice, { sats: TOTAL, now: NOW - 7100 });
    return order({ attempts: [{ hash: i.paymentHash, invoice, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 7200, payee: i.payee, ...(notice ? { saidPaidAt: NOW - 7000, notice } : {}) }], answered: true, shippingStatus: 'shipped', orderStatus: 'cancelled', heard: { status: [NOW - 50, 'cc'], shipping: [NOW - 900, 'bb'] }, receivedAt: NOW - 100 });
  };
  it.each(['sent', 'tried'] as const)('offers no payment actions, but "I didn’t pay it" while an "I’ve paid" that may have reached the shop (%s) stands; and says what the shop says now', async (notice) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(told(notice)));
    await until(() => expect(page()).toMatch(/Received · shop now says: cancelled/));
    expect(page()).toMatch(/latest word on the order: Cancelled/);
    expect(page()).toMatch(/To write to the shop, use your Nostr app\./);
    expect(button('not-paid')).toBeTruthy();
    for (const k of ['paid', 'write', 'settle', 'ask-again', 'retry', 'cancel', 'show', 'close-here', 'received']) expect(button(k), k).toBeUndefined();
  });
  it('and with nothing told, not even that, nor "I’ve paid"', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(told()));
    await until(() => expect(page()).toMatch(/Received/));
    for (const k of ['not-paid', 'paid', 'write']) expect(button(k), k).toBeUndefined();
  });
});

describe('an invoice the provider reopened, after “I didn’t pay it”', () => {
  const reopened = (over: Partial<OrderRecord>, otherProven = false, sure = true) => {
    const invoice = makeInvoice({ sats: TOTAL, at: NOW - 7200 }), i = checkInvoice(invoice, { sats: TOTAL, now: NOW - 7100 });
    const other = makeInvoice({ sats: TOTAL, at: NOW - 3000, preimage: '44'.repeat(32) }), j = checkInvoice(other, { sats: TOTAL, now: NOW - 2900 });
    return order({
      answered: true, ...over,
      attempts: [
        { hash: i.paymentHash, invoice, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 7200, payee: i.payee, settledAt: NOW - 200, correction: 'pending', reopened: true, toldPaid: true, ...(sure ? { paidAccepted: true as const } : {}) },
        ...(otherProven ? [{ hash: j.paymentHash, invoice: other, amountSats: TOTAL, expiresAt: j.expiresAt, offeredAt: NOW - 3000, payee: j.payee, provenAt: NOW - 100, receipt: 'sent' as const }] : []),
      ],
    });
  };
  const STATES: [string, Partial<OrderRecord>, boolean][] = [
    ['open, with another invoice proven', {}, true],
    ['cancelled by the buyer', { cancelled: 'buyer', cancelledAt: NOW - 100, cancelNotice: 'sent' }, false],
    ['cancelled by the shop', { cancelled: 'shop', orderStatus: 'cancelled' }, false],
    ['completed', { orderStatus: 'completed', completedAt: NOW - 100 }, false],
    ['closed on this TV', { closedAt: NOW - 100 }, false],
  ];
  it.each(STATES)('can be answered “I didn’t pay it” when the order is %s, and the correction goes', async (_name, over, otherProven) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened(over, otherProven)));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    expect([!!button('reopened-paid'), !!button('reopened-not-paid')]).toEqual([true, true]);
    const before = relays['shop-inbox.example']!.events.length;
    await press('reopened-not-paid');
    await press('I haven’t paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts[0]).toMatchObject({ correction: 'sent' }));
    expect([relays['shop-inbox.example']!.events.length, app.history.get(ORDER_ID)!.attempts[0]!.reopened, page()]).toEqual([before + 1, undefined, expect.not.stringMatching(/Did you pay this invoice\?/)]);
  });
  it.each(STATES)('names the invoice by amount and a short payment hash, there and in its confirmation (%s)', async (_name, over, otherProven) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened(over, otherProven)));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    const { hash } = app.history.get(ORDER_ID)!.attempts[0]!, id = `payment hash ${hash.slice(0, 6)}…${hash.slice(-6)} (find this in your wallet)`;
    expect(page()).toContain(id);
    for (const [key, label] of [['reopened-paid', 'Not yet'], ['reopened-not-paid', 'Go back']] as const) {
      await press(key);
      expect(dialog()).toMatchObject({ kind: 'confirm', body: expect.stringContaining(id) });
      await press(label);
    }
  });
  const confirmBody = async () => { await press('reopened-paid'); const d = dialog(); return d?.kind === 'confirm' ? d.body : ''; };
  it.each(STATES)('“I’ve paid” when the order is %s and the shop surely has the claim: withdrawn here, nothing sent, and the dialog says so', async (_name, over, otherProven) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened(over, otherProven)));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    const before = relays['shop-inbox.example']!.events.length, body = await confirmBody();
    expect(body).toContain('This withdraws your “I didn’t pay” for this invoice here.');
    expect(body).toContain(otherProven ? 'The shop already has your message that you’ve paid, so nothing new is sent.' : 'Pressing this sends the shop nothing. If a payment proof arrives later, its receipt still goes to the shop.');
    expect(body).not.toContain('The shop gets a message');
    await press('Yes, I’ve paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts[0]!.reopened).toBeUndefined());
    await pass(2000);
    expect([app.history.get(ORDER_ID)!.attempts[0]!.correction, page(), relays['shop-inbox.example']!.events.length, app.toasts.map((t) => t.text)])
      .toEqual([undefined, expect.not.stringMatching(/Did you pay this invoice\?/), before, ['The shop already has your message that you’ve paid, so pressing this sends nothing new.']]);
  });
  it.each(STATES)('“I’ve paid” when the order is %s and that isn’t sure: an open order says it again; a finished one says the shop may not have it', async (_name, over, otherProven) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened(over, otherProven, false)));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    const before = relays['shop-inbox.example']!.events.length, body = await confirmBody();
    if (otherProven) expect(body).toContain('The shop gets a message from you');
    else expect([body.includes('Pressing this sends the shop nothing. If a payment proof arrives later, its receipt still goes to the shop.'), body.includes('The shop gets a message')]).toEqual([true, false]);
    await press('Yes, I’ve paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts[0]!.reopened).toBeUndefined());
    if (otherProven) await until(() => expect(relays['shop-inbox.example']!.events.length).toBe(before + 1));
    else expect([relays['shop-inbox.example']!.events.length, app.toasts.map((t) => t.text)]).toEqual([before, ['Withdrawn here, and nothing was sent: this order is finished. The shop may not have your latest answer: enter the proof, or tell them from your Nostr app.']]);
  });
  it('“I’ve paid” whose dialog opened on an open order, confirmed after the shop completed it: the toast is the finished order’s, from what the action did', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened({}, true, false)));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    const before = relays['shop-inbox.example']!.events.length, body = await confirmBody();
    expect(body).toContain('The shop gets a message from you'); // open when it was asked
    app.history.update(ORDER_ID, { orderStatus: 'completed', completedAt: NOW - 50 }); // the shop completes it meanwhile
    await press('Yes, I’ve paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts[0]!.reopened).toBeUndefined());
    await pass(2000);
    expect([relays['shop-inbox.example']!.events.length, app.toasts.map((t) => t.text)])
      .toEqual([before, ['Withdrawn here, and nothing was sent: this order is finished. The shop may not have your latest answer: enter the proof, or tell them from your Nostr app.']]);
  });
  it('“Send again now” with only the held correction left says to answer the question first', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(reopened({ closedAt: NOW - 100 })));
    await until(() => expect(page()).toMatch(/Did you pay this invoice\?/));
    const { hash } = app.history.get(ORDER_ID)!.attempts[0]!;
    await press('resend');
    await until(() => expect(app.toasts.map((t) => t.text)).toContain(`Answer the question about invoice ${hash.slice(0, 6)}…${hash.slice(-6)} (${app.satsWithFiat(TOTAL)}) first.`));
  });
});

describe('a message the shop’s inbox kept, but whose answer was lost', () => {
  const PREIMAGE = '47'.repeat(32);
  /** One invoice that has run out: claimed (or not), and proven (or not). */
  const ranOut = (over: Partial<PaymentAttempt> = {}) => {
    const inv = makeInvoice({ sats: TOTAL, at: NOW - 7200, preimage: PREIMAGE }), i = checkInvoice(inv, { sats: TOTAL, now: NOW - 7100 });
    return order({ attempts: [{ hash: i.paymentHash, invoice: inv, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 7200, payee: i.payee, ...over }] });
  };
  const NOT_TAKEN = /isn’t in (its|the shop’s) inbox|None of the shop’s inbox relays/;
  /** Until the shop's inbox has kept it and the action is done: what was said on the way. */
  const stored = async (before: number) => {
    const said = new Set<string>();
    for (let i = 0; i < 50 && !(relays['shop-inbox.example']!.events.length > before && said.size); i++) { await pass(500); app.toasts.forEach((t) => said.add(t.text)); }
    expect(relays['shop-inbox.example']!.events.length).toBe(before + 1);
    return [...said];
  };
  const unconfirmed = () => {
    expect(page()).toMatch(/hasn’t been confirmed\. This TV keeps trying\./);
    expect([page(), ...app.toasts.map((t) => t.text)].join(' | ')).not.toMatch(NOT_TAKEN);
  };

  it('a claim: the page says delivery isn’t confirmed, never that it isn’t in the inbox', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(ranOut()));
    relays['shop-inbox.example']!.ackLost = true;
    await until(() => expect(button('paid')).toBeTruthy());
    const before = relays['shop-inbox.example']!.events.length;
    await press('paid');
    await press('Yes, I’ve paid');
    expect(await stored(before)).toEqual(['Delivery hasn’t been confirmed. This TV keeps trying.']);
    await until(() => expect(page()).toMatch(/You said you’ve paid/));
    unconfirmed();
  });
  it('a receipt: the paid page says delivery isn’t confirmed, never that it isn’t in the inbox', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(ranOut()));
    relays['shop-inbox.example']!.ackLost = true;
    await until(() => expect(button('proof')).toBeTruthy());
    const before = relays['shop-inbox.example']!.events.length;
    await press('proof');
    const typed = dialog();
    if (typed?.kind !== 'keyboard') throw new Error('no keyboard');
    void typed.onSubmit(PREIMAGE);
    expect(await stored(before)).toEqual(['That’s right. Delivery of the receipt hasn’t been confirmed. This TV keeps trying.']);
    await until(() => expect(page()).toMatch(/Paid ✓/));
    unconfirmed();
  });
  it('a correction: neither the page nor what is said claims it isn’t in the inbox', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(ranOut({ saidPaidAt: NOW - 7000, notice: 'sent', paidAccepted: true })));
    relays['shop-inbox.example']!.ackLost = true;
    await until(() => expect(button('not-paid')).toBeTruthy());
    const before = relays['shop-inbox.example']!.events.length;
    await press('not-paid');
    await press('I haven’t paid');
    expect(await stored(before)).toEqual(['Delivery hasn’t been confirmed. This TV keeps trying.']);
    expect(page()).not.toMatch(NOT_TAKEN);
  });

  // Every status the buyer reads about a message to the shop, swept: each kind kept by the shop's inbox with
  // its answer lost. The page, every toast on the way, and "Send again now" all say delivery isn't confirmed;
  // none says it isn't there.
  const DENIES = /isn’t in|hasn’t taken|doesn’t know|Not through yet|None of the shop|hasn’t reached|Not delivered|hasn’t been told|never reached/;
  const queued = async (what: 'order' | 'payment-request', hash?: string) => {
    const wrap = await wrapFrom({ kind: 14, created_at: NOW - 600, tags: [['p', MERCHANT]], content: what }, MERCHANT, buyerSk);
    return [{ what, to: 'shop' as const, wrap, ...(hash ? { hash } : {}) }];
  };
  const fresh = () => {
    const inv = makeInvoice({ sats: TOTAL, at: NOW - 60 }), i = checkInvoice(inv, { sats: TOTAL, now: NOW - 50 });
    return { hash: i.paymentHash, invoice: inv, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 60, payee: i.payee };
  };
  const SWEEP: [string, () => Promise<OrderRecord>, () => Promise<void>][] = [
    // Queued, and sent by the first “Send again now”; the second is the one read here.
    ['the order', async () => order({ stage: 'sending', outbox: await queued('order') }), () => press('resend')],
    ['the invoice announcement', async () => { const a = fresh(); return order({ answered: true, pays: 'lightning-address', attempts: [a], outbox: await queued('payment-request', a.hash) }); }, () => press('resend')],
    ['the claim', async () => ranOut(), async () => { await press('paid'); await press('Yes, I’ve paid'); }],
    ['the receipt', async () => ranOut(), async () => { await press('proof'); const d = dialog(); if (d?.kind !== 'keyboard') throw new Error('no keyboard'); void d.onSubmit(PREIMAGE); }],
    ['the correction', async () => ranOut({ saidPaidAt: NOW - 7000, notice: 'sent', paidAccepted: true }), async () => { await press('not-paid'); await press('I haven’t paid'); }],
    ['the cancellation', async () => order({ answered: true }), async () => { await press('cancel'); await press('Cancel the order'); }],
  ];
  it('two receipts, one taken and one tried with no answer: a line each, naming its invoice by amount and short hash', async () => {
    const a = makeInvoice({ sats: TOTAL, at: NOW - 9000, preimage: '48'.repeat(32) }), i = checkInvoice(a, { sats: TOTAL, now: NOW - 8900 });
    const b = makeInvoice({ sats: 50, at: NOW - 5000, preimage: '49'.repeat(32) }), j = checkInvoice(b, { sats: 50, now: NOW - 4900 });
    const wrap = await wrapFrom({ kind: 14, created_at: NOW - 100, tags: [['p', MERCHANT]], content: 'receipt' }, MERCHANT, buyerSk);
    relays['shop-inbox.example']!.ackLost = true;
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(order({ answered: true, outbox: [{ what: 'receipt', to: 'shop', wrap, hash: j.paymentHash, tried: true }], attempts: [
      { hash: i.paymentHash, invoice: a, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 9000, payee: i.payee, provenAt: NOW - 200, receipt: 'sent' },
      { hash: j.paymentHash, invoice: b, amountSats: 50, expiresAt: j.expiresAt, offeredAt: NOW - 5000, payee: j.payee, provenAt: NOW - 100, receipt: 'pending', preimage: '49'.repeat(32) },
    ] })));
    await until(() => expect(page()).toMatch(/Paid/));
    const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-6)}`;
    expect(page()).toContain(`Receipt for ${app.satsWithFiat(TOTAL)}, payment hash ${short(i.paymentHash)}: The shop’s inbox relay accepted your receipt, with the proof.`);
    expect(page()).toContain(`Receipt for ${app.satsWithFiat(50)}, payment hash ${short(j.paymentHash)}: Your receipt went out, with the proof. Delivery hasn’t been confirmed. This TV keeps trying.`);
    expect(page()).not.toMatch(DENIES);
  });
  it.each([true, false])('past a day, an order not through (tried: %s) says the TV has stopped retrying, not that it keeps trying', async (tried) => {
    const [item] = await queued('order');
    relays['shop-inbox.example']!.ackLost = true;
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(order({ stage: 'sending', createdAt: NOW - 25 * 3600, outbox: [{ ...item!, ...(tried ? { tried: true as const } : {}) }] })));
    await until(() => expect(page()).toMatch(/This TV has stopped retrying\. Press Send again now\./));
    expect(page()).toContain(tried ? 'Your order went out. Delivery hasn’t been confirmed. This TV has stopped retrying. Press Send again now.'
      : 'The shop’s inbox hasn’t taken the order so far. This TV has stopped retrying. Press Send again now.');
    expect(page()).not.toMatch(/keeps trying/);
    if (!tried) return;
    // “Send again now” tries, and what it says is the same.
    const earlier = new Set(app.toasts), again: string[] = [];
    await press('resend');
    for (let i = 0; i < 60 && !again.length; i++) { await pass(500); for (const t of app.toasts) if (!earlier.has(t)) again.push(t.text); }
    expect(again).toEqual(['Delivery hasn’t been confirmed. This TV has stopped retrying. Press Send again now.']);
  });

  it('“I’ve paid” on an order the shop finishes while the dialog is open: nothing is sent, and no promise that nothing more goes', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(ranOut()));
    await until(() => expect(button('paid')).toBeTruthy());
    const before = relays['shop-inbox.example']!.events.length;
    await press('paid');
    app.history.update(ORDER_ID, { orderStatus: 'completed', completedAt: NOW - 50 }); // the shop completes it meanwhile
    await press('Yes, I’ve paid');
    await pass(2000);
    expect([relays['shop-inbox.example']!.events.length, app.toasts.map((t) => t.text)])
      .toEqual([before, ['This order is finished. Pressing this sends the shop nothing. If a payment proof arrives later, its receipt still goes.']]);
  });

  it('“Send again now” with one receipt kept with its answer lost and another the phone hasn’t signed: says both', async () => {
    const a = makeInvoice({ sats: TOTAL, at: NOW - 9000, preimage: '4a'.repeat(32) }), i = checkInvoice(a, { sats: TOTAL, now: NOW - 8900 });
    const b = makeInvoice({ sats: 50, at: NOW - 5000, preimage: '4b'.repeat(32) }), j = checkInvoice(b, { sats: 50, now: NOW - 4900 });
    const wrap = await wrapFrom({ kind: 14, created_at: NOW - 100, tags: [['p', MERCHANT]], content: 'receipt' }, MERCHANT, buyerSk);
    relays['shop-inbox.example']!.ackLost = true;
    phone.signEvent = () => Promise.reject(new Error('Rejected on the phone')); // receipt B can't be signed
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(order({ answered: true, outbox: [{ what: 'receipt', to: 'shop', wrap, hash: i.paymentHash, tried: true }], attempts: [
      { hash: i.paymentHash, invoice: a, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 9000, payee: i.payee, provenAt: NOW - 200, receipt: 'pending', preimage: '4a'.repeat(32) },
      { hash: j.paymentHash, invoice: b, amountSats: 50, expiresAt: j.expiresAt, offeredAt: NOW - 5000, payee: j.payee, provenAt: NOW - 100, receipt: 'pending', preimage: '4b'.repeat(32) },
    ] })));
    await until(() => expect(button('resend')).toBeTruthy());
    await pass(1000);
    const earlier = new Set(app.toasts), again: string[] = [];
    await press('resend');
    for (let k = 0; k < 60 && !again.length; k++) { await pass(500); for (const t of app.toasts) if (!earlier.has(t)) again.push(t.text); }
    expect(again).toEqual(['One of your messages isn’t in the shop’s inbox yet. For another: Delivery hasn’t been confirmed. This TV keeps trying.']);
  });

  it('the checkout’s cancel-first panel follows the cancellation’s own delivery as it changes', async () => {
    const wrap = await wrapFrom({ kind: 14, created_at: NOW - 100, tags: [['p', MERCHANT]], content: 'cancel' }, MERCHANT, buyerSk);
    relays['shop-inbox.example']!.after = 'down'; // nothing gets there while the panel is up
    await start({ name: 'checkout', merchant: MERCHANT }, () => app.history.add(order({ cancelled: 'buyer', cancelledAt: NOW - 100, cancelNotice: 'pending', outbox: [{ what: 'cancel', to: 'shop', wrap }] })));
    await until(() => expect(page()).toMatch(/Your cancellation hasn’t reached the shop yet/));
    app.history.update(ORDER_ID, { outbox: [{ what: 'cancel', to: 'shop', wrap, tried: true }] }); // tried meanwhile, with no answer
    app.historyChanged();
    await settle();
    expect(page()).toMatch(/Your cancellation went out.*Delivery hasn’t been confirmed\. This TV keeps trying\./);
    expect(page()).not.toMatch(/hasn’t reached/);
  });

  it('“Send again now” on a finished order whose claim may be at the shop, with only the buyer’s copy left: names the copy, not the claim', async () => {
    // The shop kept “I’ve paid” but its answer was lost; the buyer’s inbox refused the copy; then the shop completed the order.
    const r = ranOut({ saidPaidAt: NOW - 7000, notice: 'tried' }), hash = r.attempts[0]!.hash;
    const copy = await wrapFrom({ kind: 14, created_at: NOW - 7000, tags: [['p', phone.pubkey]], content: 'paid' }, phone.pubkey, buyerSk);
    for (const u of ['my-inbox.example', 'my-second.example']) relays[u]!.writable = false; // the buyer's inbox still refuses
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add({ ...r, orderStatus: 'completed', completedAt: NOW - 100, answered: true, outbox: [{ what: 'paid', to: 'me', wrap: copy, hash, of: 'f'.repeat(64) }] }));
    await until(() => expect(button('resend')).toBeTruthy());
    await pass(1000);
    const before = relays['shop-inbox.example']!.events.length, earlier = new Set(app.toasts), again: string[] = [];
    await press('resend');
    for (let k = 0; k < 60 && !again.length; k++) { await pass(500); for (const t of app.toasts) if (!earlier.has(t)) again.push(t.text); }
    expect([again, relays['shop-inbox.example']!.events.length]).toEqual([['Your copy is being sent.'], before]);
    expect(app.history.get(ORDER_ID)!.attempts[0]!.notice).toBe('tried'); // kept, for a correction
  });

  it.each(SWEEP)('%s, kept with its answer lost: the page, every toast and “Send again now” say delivery isn’t confirmed', async (_name, make, act) => {
    const r = await make();
    relays['shop-inbox.example']!.ackLost = true;
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(r));
    await pass(1000);
    const before = relays['shop-inbox.example']!.events.length, said = new Set<string>();
    const watch = async (done: () => boolean) => { for (let i = 0; i < 60 && !done(); i++) { await pass(500); app.toasts.forEach((t) => said.add(t.text)); } };
    await act();
    // The page's own sending, or the action's: either way the shop's inbox has it, and the page is free again.
    await watch(() => relays['shop-inbox.example']!.events.length > before && !!button('resend') && !button('resend').disabled);
    expect(relays['shop-inbox.example']!.events.length).toBe(before + 1);
    const earlier = new Set(app.toasts), again: string[] = [];
    await press('resend');
    for (let i = 0; i < 60 && !again.length; i++) { await pass(500); for (const t of app.toasts) if (!earlier.has(t)) again.push(t.text); }
    expect(again).toEqual(['Delivery hasn’t been confirmed. This TV keeps trying.']); // what “Send again now” said
    again.forEach((t) => said.add(t));
    expect(page()).toMatch(/Delivery hasn’t been confirmed\. This TV keeps trying\./);
    expect([document.body.textContent, ...said].join(' | ')).not.toMatch(DENIES);
  });
});

describe('a claim of payment that stands can be taken back, invoice by invoice', () => {
  // A was said unpaid, B was claimed, then A was proven: the order is paid, and B has run out.
  const paidWithClaim = (notice: 'sent' | 'pending') => {
    const a = makeInvoice({ sats: TOTAL, at: NOW - 9000, preimage: '45'.repeat(32) }), i = checkInvoice(a, { sats: TOTAL, now: NOW - 8900 });
    const b = makeInvoice({ sats: TOTAL, at: NOW - 7200 }), j = checkInvoice(b, { sats: TOTAL, now: NOW - 7100 });
    return order({ answered: true, attempts: [
      { hash: i.paymentHash, invoice: a, amountSats: TOTAL, expiresAt: i.expiresAt, offeredAt: NOW - 9000, payee: i.payee, provenAt: NOW - 100, receipt: 'sent' },
      { hash: j.paymentHash, invoice: b, amountSats: TOTAL, expiresAt: j.expiresAt, offeredAt: NOW - 7200, payee: j.payee, saidPaidAt: NOW - 7000, notice },
    ] });
  };
  it.each(['sent', 'pending'] as const)('on a paid order, “I didn’t pay it” is offered for the other invoice’s claim (%s), and taking it back does what it should', async (notice) => {
    await start({ name: 'order', orderId: ORDER_ID }, () => app.history.add(paidWithClaim(notice)));
    const b = app.history.get(ORDER_ID)!.attempts[1]!, short = `${b.hash.slice(0, 6)}…${b.hash.slice(-6)}`;
    await until(() => expect([...document.querySelectorAll('button')].some((x) => x.textContent!.trim() === 'I didn’t pay it')).toBe(true));
    const before = relays['shop-inbox.example']!.events.length;
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent!.trim() === 'I didn’t pay it')!.click();
    await settle();
    expect(dialog()).toMatchObject({ kind: 'confirm', body: expect.stringContaining(short) });
    await press('I haven’t paid');
    await until(() => expect(app.history.get(ORDER_ID)!.attempts[1]).toMatchObject({ notPaid: true }));
    await pass(3000);
    // Sent: the shop is owed a correction, and gets it. Never sent: nothing goes, the claim included.
    expect([relays['shop-inbox.example']!.events.length, app.history.get(ORDER_ID)!.attempts[1]!.correction]).toEqual(notice === 'sent' ? [before + 1, 'sent'] : [before, undefined]);
  });
  it('with two claims standing, each has its own “I didn’t pay it”, naming its own invoice', async () => {
    await start({ name: 'order', orderId: ORDER_ID }, () => {
      const r = paidWithClaim('sent'), c = makeInvoice({ sats: TOTAL, at: NOW - 5000, preimage: '46'.repeat(32) }), k = checkInvoice(c, { sats: TOTAL, now: NOW - 4900 });
      app.history.add({ ...r, attempts: [...r.attempts, { hash: k.paymentHash, invoice: c, amountSats: TOTAL, expiresAt: k.expiresAt, offeredAt: NOW - 5000, payee: k.payee, saidPaidAt: NOW - 4800, notice: 'sent' }] });
    });
    const claims = app.history.get(ORDER_ID)!.attempts.slice(1).map((a) => `${a.hash.slice(0, 6)}…${a.hash.slice(-6)}`);
    const takeBack = () => [...document.querySelectorAll<HTMLButtonElement>('button')].filter((x) => x.textContent!.trim() === 'I didn’t pay it');
    await until(() => expect(takeBack()).toHaveLength(2));
    const named: string[] = [];
    for (const i of [0, 1]) {
      takeBack()[i]!.click(); await settle();
      const d = dialog();
      named.push(claims.find((h) => d?.kind === 'confirm' && d.body.includes(h)) ?? '');
      await press('Go back');
    }
    expect(named.sort()).toEqual([...claims].sort());
  });
});

describe('what one person started isn’t finished in front of the next', () => {
  const gone = (what: RegExp) => { expect(everything()).not.toMatch(what); expect(app.router.dialogs).toEqual([]); expect(app.cart.lines).toEqual([]); };
  const slowShop = () => { for (const m of MARKETS) relays[m]!.after = 2000; };

  it.each([['unchanged', '100', true], ['at another price', '250', true], ['unchanged, and nobody there', '100', false]])('"Buy again" (%s) that is answered after a sign-out shows nothing and fills no cart', async (_name, price, next) => {
    restock(price);
    await start({ name: 'orders' }, () => app.history.add(order()));
    slowShop();
    await press('Buy again');
    await pass(500);
    await app.signOut();
    if (next) signIn(fakeSigner());
    await pass(12_000);
    gone(/quiet book/);
  });

  it('nor does its question outlive the sign-out, or its answer', async () => {
    restock('250');
    await start({ name: 'orders' }, () => app.history.add(order()));
    await press('Buy again');
    await until(() => expect(everything()).toMatch(/Some things have changed.*quiet book/s));
    const asked = dialog();
    if (asked?.kind !== 'confirm') throw new Error('no question');
    await app.signOut();
    await pass(500);
    gone(/quiet book/);
    for (const next of [false, true]) {
      if (next) signIn(fakeSigner());
      await asked.onConfirm(); // pressed in that very moment
      await pass(500);
      gone(/quiet book/);
    }
  });

  it('for the same person it still fills the cart', async () => {
    restock('250');
    await start({ name: 'orders' }, () => app.history.add(order()));
    await press('Buy again');
    await until(() => expect(dialog()).toBeTruthy());
    await press('Add to cart');
    await until(() => expect(app.cart.lines).toMatchObject([{ title: 'A quiet book', price: { amount: 250 } }]));
  });

  describe('Settings', () => {
    const address = { nickname: 'Cabin', delivery: { name: 'Testy McTest', street: '1 Example Way', extra: '', city: 'Testville', state: '', postcode: 'T1', country: 'GB', email: '', phone: '' } };
    const settings = async () => {
      await start({ name: 'settings' });
      await app.addresses.save(phone.pubkey, phone, address);
      app.addressesChanged();
      await settle();
    };

    it('its question about a saved address closes on sign-out, and an answer given then deletes nothing', async () => {
      await settings();
      for (const key of ['Delete', 'Delete all']) {
        if (!button(key)) continue;
        await press(key);
        const asked = dialog();
        if (asked?.kind !== 'confirm') throw new Error('no question');
        await app.signOut();
        await pass(500);
        expect(app.router.dialogs).toEqual([]);
        expect(everything()).not.toMatch(/Delete/);
        signIn(fakeSigner());
        await asked.onConfirm();
        signIn(phone);
        await settle();
        expect(app.addresses.count(phone.pubkey)).toBe(1);
      }
    });

    it('and leaves nothing behind: the next Back goes back', async () => {
      await settings();
      await press('Delete');
      expect(app.router.dialogs).toHaveLength(1);
      await app.signOut();
      await pass(500);
      expect(app.router.current.screen.name).toBe('settings');
      app.router.back();
      await settle(); await settle();
      expect(app.router.current.screen.name).toBe('home');
    });

    it('an address the phone unlocks too late isn’t shown', async () => {
      await settings();
      const { nip44Decrypt } = phone;
      let unlock = () => {};
      phone.nip44Decrypt = async (peer, text) => { await new Promise<void>((r) => { unlock = r; }); return nip44Decrypt(peer, text); };
      await press('Unlock');
      await app.signOut();
      signIn(phone); // even the same account has to ask again
      unlock();
      await pass(500);
      expect(everything()).not.toMatch(/Cabin|Testville/);
      phone.nip44Decrypt = nip44Decrypt;
      await press('Unlock');
      await until(() => expect(everything()).toMatch(/Cabin.*Testville/s));
    });
  });
});
