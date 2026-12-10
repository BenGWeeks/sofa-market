/**
 * Two windows of the app on one TV: the whole app loaded twice, each with modules and state of its
 * own, sharing what two windows of a browser share: its storage, its "storage" events and its
 * locks. Which window is acting is followed through every promise and timer, as each has its own
 * `window` and `navigator`. (Nothing connects anywhere: tests/setup blocks the network.)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { OrderRecord } from '../src/lib/market/history';
import type { Screen } from '../src/lib/nav/router.svelte';
import { MERCHANT, sampleProduct } from './helpers/fakes';

vi.mock('../src/lib/ordering', async (original) => ({ ...(await original<object>()), ORDERING: true }));

const ORDERS = 'sofa-market:orders', CART = 'sofa-market:cart', SESSION = 'sofa-market:signer', BUYER = getPublicKey(generateSecretKey()), OTHER = getPublicKey(generateSecretKey());
const session = (userPubkey: string) => JSON.stringify({ clientSecret: 'ab'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'], secret: null }, userPubkey });
const record = (over: Partial<OrderRecord>): OrderRecord => ({
  orderId: 'live-1111', merchant: MERCHANT, buyer: BUYER, createdAt: Math.floor(Date.now() / 1000), totalSats: 4321, lines: [{ address: `30402:${MERCHANT}:mug`, title: 'Speckled mug', quantity: 1 }],
  mode: 'live', stage: 'sent', pays: 'shop-request', outbox: [], attempts: [], ...over,
});

interface Win { listeners: ((e: { key: string | null }) => void)[]; close: () => void; closed: Promise<void> }
const acting = new AsyncLocalStorage<Win>();
let windows: Win[], disk: Map<string, string>, lockName: string;
const changed = (key: string | null) => { const from = acting.getStore(); for (const w of windows) if (w !== from) acting.run(w, () => w.listeners.forEach((l) => l({ key }))); };

beforeEach(() => {
  windows = [];
  lockName = `test-${Math.random()}:`;
  disk = new Map([[ORDERS, JSON.stringify({ v: 3, orders: [record({}), record({ orderId: 'prac-2222', mode: 'dry-run' })], intents: [] })], [SESSION, session(BUYER)]]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => disk.get(k) ?? null,
    setItem: (k: string, v: string) => { if (disk.get(k) !== v) { disk.set(k, v); changed(k); } },
    removeItem: (k: string) => { if (disk.delete(k)) changed(k); },
    clear: () => { disk.clear(); changed(null); },
  });
  const { locks } = globalThis.navigator;
  // The real locks of this process. A window that closes lets go of its own.
  vi.stubGlobal('navigator', { locks: { request: (name: string, o: LockOptions, cb: (l: Lock | null) => Promise<unknown>) => { const w = acting.getStore()!; return locks.request(lockName + name, o, (l) => Promise.race([cb(l), l ? w.closed : undefined].filter(Boolean))); } } });
  const history = { pushState() {}, replaceState() {}, back() {}, go() {} };
  vi.stubGlobal('history', history);
  vi.stubGlobal('location', { search: '' });
  vi.stubGlobal('document', { activeElement: null, title: '' });
  vi.stubGlobal('window', { history, addEventListener: (type: string, l: Win['listeners'][number]) => { if (type === 'storage') acting.getStore()!.listeners.push(l); } });
  vi.useFakeTimers({ toFake: ['setInterval'] });
});
afterEach(() => { windows.forEach((w) => w.close()); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Load the app from scratch, start it, and wait until it knows whether it has the orders. */
async function open() {
  let close = () => {};
  const closed = new Promise<void>((r) => { close = r; }), win: Win = { listeners: [], close, closed };
  windows.push(win);
  return acting.run(win, async () => {
    vi.resetModules();
    const { app } = await import('../src/lib/app.svelte');
    const { default: App } = await import('../src/App.svelte');
    const { render } = await import('svelte/server');
    app.start();
    await vi.waitFor(() => expect(app.ordersHere).not.toBe('asking'));
    const act = <T>(job: () => T): T => acting.run(win, job);
    return { app, act, close, shows: (screen: Screen) => act(() => { app.router.stack = [{ screen }]; return render(App).body.replace(/<!--.*?-->/g, ''); }) };
  });
}
const ORDER_SCREENS: Screen[] = [{ name: 'orders' }, { name: 'order', orderId: 'live-1111' }, { name: 'order', orderId: 'prac-2222' }, { name: 'checkout', merchant: MERCHANT }, { name: 'cart' }];
const orderIds = () => (JSON.parse(disk.get(ORDERS)!) as { orders: OrderRecord[] }).orders.map((r) => r.orderId);

describe('two windows on one TV', () => {
  it('are really two: different modules, different state', async () => {
    const a = await open(), b = await open();
    expect(a.app).not.toBe(b.app);
    expect(a.app.history.constructor).not.toBe(b.app.history.constructor);
  });

  it('only the first shows orders, payments or checkout; the second says where they are', async () => {
    const a = await open(), b = await open();
    expect([a.app.ordersHere, b.app.ordersHere]).toEqual(['yes', 'no']);
    expect(a.shows(ORDER_SCREENS[0]!)).toContain('Speckled mug');
    expect(a.shows(ORDER_SCREENS[1]!)).toMatch(/Speckled mug.*4,321 sats/s);
    for (const screen of ORDER_SCREENS) {
      const html = b.shows(screen);
      expect(html, screen.name).toContain('Sofa Market is already open');
      expect(html).not.toMatch(/Speckled|4,321|live-111|prac-222|Place order/);
    }
    expect(b.app.history.records).toEqual([]);
    expect(b.shows({ name: 'settings' })).not.toContain('already open'); // the rest still works
  });

  it('only the first can change them: not even a practice order can be deleted from the second', async () => {
    const a = await open(), b = await open(), before = disk.get(ORDERS);
    const no = /already open in another window/;
    const { history, orders } = b.app;
    expect(() => b.act(() => history.remove('prac-2222'))).toThrow(no);
    expect(() => b.act(() => history.add(record({ orderId: 'new', mode: 'dry-run' })))).toThrow(no);
    expect(() => b.act(() => history.update('live-1111', { cancelled: 'buyer' }))).toThrow(no);
    expect(() => b.act(() => history.intend(MERCHANT, 'rev'))).toThrow(no);
    for (const go of [() => orders.cancel('live-1111'), () => orders.sayPaid('live-1111', 'h'), () => orders.retry('live-1111')]) await expect(b.act(go)).rejects.toThrow(no);
    expect(disk.get(ORDERS)).toBe(before);
    a.act(() => a.app.history.remove('prac-2222'));
    expect(orderIds()).toEqual(['live-1111']);
  });

  it('only the first has the cart: what was ordered there can’t come back from the second', async () => {
    const onDisk = () => JSON.parse(disk.get(CART)!) as { title: string }[], p = sampleProduct({ title: 'Speckled mug' });
    const first = await open();
    first.act(() => { first.app.cart.add(p); first.app.cartChanged(); });
    const a = first, b = await open(), no = /already open in another window/;
    expect(onDisk()).toHaveLength(1);
    expect([a.app.cart.count, b.app.cart.count]).toEqual([1, 0]);
    expect(a.shows({ name: 'cart' })).toContain('Speckled mug');
    // The order is placed and its cart emptied, as checkout does.
    a.act(() => { a.app.cart.clearOrdered(MERCHANT, a.app.cart.revision(MERCHANT)); a.app.cartChanged(); });
    const before = disk.get(CART);
    for (const job of [() => b.app.cart.add(sampleProduct({ address: 'other' })), () => b.app.cart.ensure(p), () => b.app.cart.setQuantity(p.address, 2), () => b.app.cart.clearOrdered(MERCHANT, b.app.cart.revision(MERCHANT))]) expect(() => b.act(job)).toThrow(no);
    expect(disk.get(CART)).toBe(before);
    expect(onDisk()).toEqual([]);
    a.close();
    await vi.waitFor(async () => { const again = await open(); expect(again.app.ordersHere).toBe('yes'); expect(again.app.cart.count).toBe(0); });
  });

  it('the second gets them once the first has closed, as they are by then', async () => {
    const a = await open(), b = await open();
    a.act(() => a.app.history.remove('prac-2222'));
    a.close();
    await vi.waitFor(async () => {
      const again = await open(); // "Try again" loads the page anew
      expect(again.app.ordersHere).toBe('yes');
      expect(again.app.history.records.map((r) => r.orderId)).toEqual(['live-1111']);
    });
    expect(b.app.ordersHere).toBe('no');
  });

  it('signing out in either signs out both at once, and takes their orders off the screen', async () => {
    for (const from of [0, 1]) {
      disk.set(SESSION, session(BUYER));
      const pair = [await open(), await open()];
      for (const w of pair) { expect(w.app.userPubkey).toBe(BUYER); w.act(() => { w.app.router.stack = [{ screen: ORDER_SCREENS[1]! }]; }); }
      const acts = pair[from]!, sees = pair[1 - from]!;
      sees.act(() => sees.app.router.openDialog({ kind: 'confirm', title: 'Have you paid?', body: '', confirmLabel: 'Yes', onConfirm: () => {} }));
      const done = acts.act(() => acts.app.signOut());
      for (const { app } of pair) expect([app.userPubkey, app.signer, app.router.current.screen.name, app.router.dialogs.length, app.mode]).toEqual(['', null, 'home', 0, 'dry-run']);
      expect(sees.shows(ORDER_SCREENS[0]!)).not.toContain('Speckled mug');
      await done;
      windows.forEach((w) => w.close());
      await new Promise((r) => setTimeout(r));
    }
  });

  it('an older saved sign-in with its pairing secret is kept without it: only what resuming needs', async () => {
    disk.set(SESSION, JSON.stringify({ clientSecret: 'ab'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'], secret: 'a1b2c3d4e5f60718' }, userPubkey: BUYER }));
    const a = await open();
    expect([a.app.userPubkey, JSON.parse(disk.get(SESSION)!)]).toEqual([BUYER, { clientSecret: 'ab'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'] }, userPubkey: BUYER }]);
    expect(disk.get(SESSION)).not.toContain('a1b2c3d4e5f60718');
    // And whatever a sign-in hands over, only those fields are written.
    const signer = { getPublicKey: async () => OTHER, signEvent: vi.fn(), nip44Encrypt: vi.fn(), nip44Decrypt: vi.fn(), close: vi.fn(async () => {}) };
    a.act(() => a.app.adopt(signer, { clientSecret: 'cd'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'], secret: 'f0e1d2c3b4a59687' } as never, userPubkey: OTHER }));
    expect(JSON.parse(disk.get(SESSION)!)).toEqual({ clientSecret: 'cd'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'] }, userPubkey: OTHER });
  });

  it('signing out keeps a sign-in that another window saved before this one heard of it', async () => {
    const a = await open();
    expect(a.app.userPubkey).toBe(BUYER);
    const theirs = JSON.stringify({ clientSecret: 'cd'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'], secret: null }, userPubkey: OTHER });
    disk.set(SESSION, theirs); // straight to storage: this window hasn't heard of it yet
    await a.act(() => a.app.signOut());
    expect([a.app.userPubkey, disk.get(SESSION)]).toEqual(['', theirs]);
  });

  it('the same buyer paired again in another window is taken up here too, so signing out here forgets it', async () => {
    const a = await open(), b = await open();
    const old = a.app.signer!, closed = vi.spyOn(old, 'close');
    const again = JSON.stringify({ clientSecret: 'cd'.repeat(32), bunker: { pubkey: MERCHANT, relays: ['wss://signer.example'], secret: null }, userPubkey: BUYER });
    b.act(() => localStorage.setItem(SESSION, again));
    expect([a.app.userPubkey, a.app.signer !== old, a.app.signer !== null]).toEqual([BUYER, true, true]);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce()); // the old link is let go: one signer at a time
    await a.act(() => a.app.signOut());
    expect(disk.get(SESSION)).toBeUndefined();
  });

  it('another account in one is another account in both, and storage cleared is signed out', async () => {
    const a = await open(), b = await open();
    expect(a.shows(ORDER_SCREENS[0]!)).toContain('LIVE');
    b.act(() => localStorage.setItem(SESSION, session(OTHER)));
    expect(a.app.userPubkey).toBe(OTHER);
    expect(a.shows(ORDER_SCREENS[0]!)).not.toContain('LIVE');
    expect(a.shows(ORDER_SCREENS[1]!)).toContain('This account has no such order');
    b.act(() => localStorage.clear());
    expect(a.app.userPubkey).toBe('');
  });
});
