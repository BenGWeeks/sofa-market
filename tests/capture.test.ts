/**
 * What actually leaves the TV when somebody orders. Two whole orders (one the payment provider
 * reports as settled, with a proof that fits; one cancelled) go
 * over real sockets to relays, a payment provider and a phone's signer on this machine, and every
 * frame, request, storage write and log line is written down and searched.
 *
 * What the shop and the buyer got is opened by helpers/independent, which shares no code with the app.
 *
 * Not shown here: a wallet paying (the fake provider just says so), and what the operators of two
 * relays could work out by comparing notes: both see this TV's address, and one sees the shop's
 * key and the other the buyer's.
 *
 * The shop, the buyer and all their details are made up; the keys are made fresh for each run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from 'nostr-tools/core';
import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import { AbstractRelay } from 'nostr-tools/abstract-relay';
import { BunkerSigner } from 'nostr-tools/nip46';
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { Cart, localCartStore } from '../src/lib/market/cart';
import { Dispatcher } from '../src/lib/market/dispatch';
import { localHistoryStore, OrderHistory } from '../src/lib/market/history';
import { emptyDelivery, type Delivery } from '../src/lib/market/order';
import { Orders, type OrderForm } from '../src/lib/market/orders';
import { parseProduct } from '../src/lib/market/parse';
import { localSkipStore } from '../src/lib/market/updates';
import { Catalog } from '../src/lib/market/catalog';
import { makeMailbox } from '../src/lib/nostr/mailbox';
import { makeQuery } from '../src/lib/nostr/query';
import { MERCHANT, MERCHANT_SK, signed } from './helpers/fakes';
import { LocalNet, LocalPhone, type LocalProvider, type LocalRelay } from './helpers/servers';
import { openIndependently } from './helpers/independent';
import { nodeId } from './helpers/invoice';
import { chat, shippingUpdate, statusUpdate, wrapFrom } from './helpers/shop';

const READ = ['wss://read-one.example', 'wss://read-two.example'], DIRECTORY = 'wss://directory.example';
const SHOP_INBOX = ['wss://shop-inbox.example', 'wss://shop-inbox-two.example'], MY_INBOX = 'wss://my-inbox.example', SIGNER = 'wss://signer.example';
const PAID = '5b0c9a52-1111-4c4c-8c8c-0000000000a1', CANCELLED = '5b0c9a52-2222-4c4c-8c8c-0000000000b2';

const delivery: Delivery = { ...emptyDelivery(), name: 'Zebulon Quillfeather', street: '47 Marmalade Crescent', extra: 'Flat Nineteen-Z', city: 'Upper Wibbleton', state: 'Snorkshire', postcode: 'QX97 7ZZ', country: 'GG', email: 'zebulon.q@post.example', phone: '+44 7700 900999' };
const NOTE = 'Ring the brass bell twice', SHOP_WROTE = 'Lovely choice, posting Tuesday', TRACKING = 'TRK-889-441';
const PERSONAL = [...Object.entries(delivery).filter(([k]) => k !== 'country').map(([, v]) => v), NOTE, SHOP_WROTE, TRACKING];
const LAMP = `30402:${MERCHANT}:moonlamp-5531`, SHIP = `30406:${MERCHANT}:parcel-77`;
const TOTAL = 21_111 + 146 + 2_500;

const buyerSk = generateSecretKey(), BUYER = getPublicKey(buyerSk);
const net = new LocalNet();
const relays: Record<string, LocalRelay> = {};
let provider: LocalProvider, phone: LocalPhone, orders: Orders, history: OrderHistory;
const disk: [string, string][] = [], logs: string[] = [];
/** Browser storage as it was after every single write, not just at the end. */
const stored = new Map<string, string>();
type Opened = ReturnType<typeof openIndependently>;
const shopGot: Record<string, Opened[]> = {}, buyerGot: Record<string, Opened[]> = {};
/** Which relay each thing was sent to, as raw text. */
const framesTo = (...names: string[]) => names.flatMap((n) => relays[n]!.frames);
const hits = (texts: string[], needle: string | RegExp): string[] => texts.filter((t) => {
  let plain = t;
  try { plain = decodeURIComponent(t); } catch { /* not URL-encoded */ }
  return typeof needle === 'string' ? [t, plain].some((x) => x.includes(needle) || x.includes(JSON.stringify(needle).slice(1, -1)) || x.includes(Buffer.from(needle).toString('base64').replace(/=+$/, ''))) : needle.test(t) || needle.test(plain);
});
const whole = (n: number) => new RegExp(`(?<![0-9A-Za-z+/])${n}(?:000)?(?![0-9A-Za-z+/])`);

beforeAll(async () => {
  for (const name of [...READ, DIRECTORY, ...SHOP_INBOX, SIGNER]) relays[name] = await net.relay(name);
  // Like many inbox relays: you must log in to read your mail there.
  relays[MY_INBOX] = await net.relay(MY_INBOX, { loginToRead: true });
  provider = await net.provider('wallet.example', 'pay.provider.example');
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); disk.push([k, v]); }, removeItem: (k: string) => { stored.delete(k); } });
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? String(x))).join(' ')); });

  const now = Math.floor(Date.now() / 1000);
  const listing = signed(MERCHANT_SK, 30402, [['d', 'moonlamp-5531'], ['title', 'Copper moonlamp'], ['price', '21111', 'SATS'], ['type', 'simple', 'physical'], ['stock', '4'], ['shipping_option', SHIP, '146'], ['client', 'Plebeian Market']], '', now - 500);
  const market: NostrEvent[] = [
    listing,
    signed(MERCHANT_SK, 30406, [['d', 'parcel-77'], ['title', 'Parcel'], ['price', '2500', 'SATS'], ['country', 'GB', 'GG'], ['service', 'standard']], '', now - 500),
    signed(MERCHANT_SK, 0, [['payment_preference', 'lud16']], JSON.stringify({ name: 'Lamp shop', lud16: 'lamps@wallet.example' }), now - 500),
    signed(MERCHANT_SK, 10050, SHOP_INBOX.map((r) => ['relay', r]), '', now - 500),
  ];
  for (const r of READ) relays[r]!.events.push(...market);
  relays[DIRECTORY]!.events.push(signed(buyerSk, 10050, [['relay', MY_INBOX]], '', now - 500));

  // The phone: the buyer's key is only in here, at the other end of an encrypted channel.
  const bunkerSk = generateSecretKey();
  phone = new LocalPhone(net, SIGNER, bunkerSk, buyerSk);
  await phone.listen();
  const pool = new AbstractSimplePool({ verifyEvent, websocketImplementation: net.WebSocket, maxWaitForConnection: 3000 });
  const signer = BunkerSigner.fromBunker(generateSecretKey(), { pubkey: getPublicKey(bunkerSk), relays: [SIGNER], secret: null }, { pool } as never);

  const cart = new Cart(localCartStore()).open({ held: true });
  cart.add(parseProduct(listing)!);
  const dispatcher = new Dispatcher(true);
  history = new OrderHistory(localHistoryStore()).open({ held: true });
  // The app's own catalogue, over the same kind of real connections.
  const catalog = new Catalog({ relays: READ, marketRelays: READ, query: makeQuery(async (url) => { const r = new AbstractRelay(url, { verifyEvent, websocketImplementation: net.WebSocket }); await r.connect(); return r; }) });
  orders = new Orders({
    dispatcher, history, mailbox: makeMailbox({ ordering: true, webSocket: net.WebSocket, waitMs: 4000, graceMs: 100 }), relays: READ, marketRelays: READ, directories: [DIRECTORY], check: (address) => catalog.check(address, Date.now(), 0),
    fetch: net.fetch, skipStore: localSkipStore(), account: () => ({ signer, pubkey: BUYER }),
    rates: () => ({ rates: {}, at: 0 }), refreshRates: async () => ({ rates: {}, at: 0 }),
  });
  const shopSays = async (t: Parameters<typeof wrapFrom>[0]) => { relays[MY_INBOX]!.events.push(await wrapFrom(t, BUYER)); };
  // From the bytes the relay received, not from anything the app hands over.
  const reads = (inbox: string, key: Uint8Array, id: string) => {
    const opened = relays[inbox]!.published.map((w) => openIndependently(w, key));
    return opened.filter((m) => m.rumor.tags.some((t) => t[1] === id)).sort((a, b) => a.rumor.created_at - b.rumor.created_at || a.rumor.kind - b.rumor.kind);
  };
  const buy = async (orderId: string) => {
    const form: OrderForm = { orderId, merchant: MERCHANT, shipping: SHIP, delivery, note: NOTE, posted: null };
    const c = await orders.checkUp(MERCHANT, cart.lines);
    expect(c.blockers).toEqual([]);
    expect(await orders.place(form, orders.draft(form, c, { rates: {}, at: 0 }, BUYER), cart.lines)).toEqual({ state: 'placed', waiting: '' });
  };

  // A practice order first, with the same details: it is searched along with the rest.
  const practice: OrderForm = { orderId: 'practice-order-1', merchant: MERCHANT, shipping: SHIP, delivery, note: NOTE, posted: null };
  const before = await orders.checkUp(MERCHANT, cart.lines);
  expect((await orders.place(practice, orders.draft(practice, before, { rates: {}, at: 0 }, BUYER), cart.lines)).state).toBe('practice');
  expect([...SHOP_INBOX, MY_INBOX, SIGNER].flatMap((r) => relays[r]!.published)).toEqual([]);
  dispatcher.goLive(true);

  await buy(PAID);
  await shopSays(statusUpdate({ order: PAID, to: BUYER, at: now + 1, status: 'pending', content: SHOP_WROTE }));
  expect(await orders.check()).toBe('');
  await orders.say(PAID, NOTE);
  provider.settled = true;
  expect(await orders.pollPayment(PAID)).toBe(true);
  await shopSays(chat({ order: PAID, to: BUYER, at: now + 2, content: TRACKING }));
  expect(await orders.check()).toBe('');

  // Sent, and received: "I've received it" sends nothing, and closes it, so the next order can be placed.
  await shopSays(shippingUpdate({ order: PAID, to: BUYER, at: now + 3, status: 'shipped' }));
  expect(await orders.check()).toBe('');
  expect(await orders.received(PAID)).toBe('');
  // The app empties the cart after an order; this is a new one with the same thing in it.
  cart.clearOrdered(MERCHANT, cart.revision(MERCHANT));
  cart.add(parseProduct(listing)!);
  await buy(CANCELLED);
  expect(await orders.cancel(CANCELLED)).toBe('');
  for (const id of [PAID, CANCELLED]) { shopGot[id] = reads(SHOP_INBOX[0]!, MERCHANT_SK, id); buyerGot[id] = reads(MY_INBOX, buyerSk, id); }
  // The limit: two whole orders over real loopback sockets, the phone's answers and independent decryption. All of
  // it is CPU, with no waits; with every other test file running beside it on a busy machine it can pass 30 s.
}, 60_000);
afterAll(() => { phone?.close(); net.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('what leaves the TV when you order', () => {
  it('only kind 1059 gift wraps are published, only to the shop’s inbox relays and the buyer’s own', () => {
    for (const name of [...READ, DIRECTORY]) expect(relays[name]!.published, name).toEqual([]);
    // Order, payment request, message, receipt; then order and cancellation.
    for (const name of SHOP_INBOX) expect(relays[name]!.published, name).toHaveLength(6);
    expect(relays[MY_INBOX]!.published).toHaveLength(6);
    for (const [names, to] of [[SHOP_INBOX, MERCHANT], [[MY_INBOX], BUYER]] as const) {
      for (const ev of names.flatMap((n) => relays[n]!.published)) {
        expect(ev.kind).toBe(1059);
        expect(ev.tags).toEqual([['p', to]]);
        expect([BUYER, MERCHANT]).not.toContain(ev.pubkey);
      }
    }
    // Every wrap has a key of its own: nothing ties them together.
    const wraps = [...relays[SHOP_INBOX[0]!]!.published, ...relays[MY_INBOX]!.published];
    expect(new Set(wraps.map((w) => w.pubkey)).size).toBe(12);
    // The channel to the phone carries NIP-46 messages (kind 24133) and nothing else.
    expect(new Set(relays[SIGNER]!.published.map((e) => e.kind))).toEqual(new Set([24133]));
    expect(net.strays).toEqual([]);
  });

  it('the shop’s key opens them, from the buyer, to exactly the spec’s tags', () => {
    for (const m of Object.values(shopGot).flat()) expect(m.from).toBe(BUYER);
    const { invoice, expiresAt } = history.get(PAID)!.attempts[0]!;
    const order = (id: string) => ({
      kind: 16, content: NOTE, tags: [
        ['p', MERCHANT], ['subject', 'order-info'], ['type', '1'], ['order', id], ['amount', String(TOTAL)], ['item', LAMP, '1'], ['shipping', SHIP],
        ['address', 'Zebulon Quillfeather\n47 Marmalade Crescent\nFlat Nineteen-Z\nUpper Wibbleton\nSnorkshire\nQX97 7ZZ\nGG'], ['email', 'zebulon.q@post.example'], ['phone', '+44 7700 900999'],
      ],
    });
    const inside = (id: string) => shopGot[id]!.map(({ rumor: { kind, content, tags } }) => ({ kind, content, tags }));
    const paid = inside(PAID);
    expect(paid).toHaveLength(4);
    expect(paid).toContainEqual(order(PAID));
    expect(paid).toContainEqual({ kind: 16, content: '', tags: [['p', MERCHANT], ['subject', 'order-payment'], ['type', '2'], ['order', PAID], ['amount', String(TOTAL)], ['payment', 'lightning', invoice], ['expiration', String(expiresAt)]] });
    expect(paid).toContainEqual({ kind: 14, content: NOTE, tags: [['p', MERCHANT], ['subject', PAID]] });
    expect(paid).toContainEqual({ kind: 17, content: '', tags: [['p', MERCHANT], ['subject', 'order-receipt'], ['order', PAID], ['payment', 'lightning', invoice, provider.preimage], ['amount', String(TOTAL)]] });
    expect(inside(CANCELLED)).toHaveLength(2);
    expect(inside(CANCELLED)).toContainEqual(order(CANCELLED));
    expect(inside(CANCELLED)).toContainEqual(expect.objectContaining({ kind: 16, tags: [['p', MERCHANT], ['subject', 'order-info'], ['type', '3'], ['order', CANCELLED], ['status', 'cancelled']] }));
    // Unsigned inside (NIP-17: deniable, and useless as a public event if it ever leaked).
    for (const m of Object.values(shopGot).flat()) expect(m.rumor).not.toHaveProperty('sig');
  });

  it('the buyer’s copies say the very same, locked with another key each', () => {
    for (const id of [PAID, CANCELLED]) {
      expect(buyerGot[id]!.map((m) => m.rumor)).toEqual(shopGot[id]!.map((m) => m.rumor));
      for (const m of buyerGot[id]!) expect(m.from).toBe(BUYER);
    }
    const seals = [...Object.values(shopGot), ...Object.values(buyerGot)].flat().map((m) => m.seal);
    expect(new Set(seals.map((s) => s.content)).size).toBe(12);
    // The wrong key opens neither.
    const wrap = relays[SHOP_INBOX[0]!]!.published[0]!;
    expect(() => openIndependently(wrap, buyerSk)).toThrow(/MAC/);
  });

  it('seals and wraps are dated at random in the two days before, the message itself truly', () => {
    const now = Date.now() / 1000;
    for (const m of Object.values(shopGot).flat()) expect(Math.abs(now - m.rumor.created_at)).toBeLessThan(60);
    const faked = [...Object.values(shopGot).flat().map((m) => m.seal.created_at), ...relays[SHOP_INBOX[0]!]!.published.map((w) => w.created_at)];
    for (const at of faked) { expect(at).toBeLessThanOrEqual(now); expect(at).toBeGreaterThan(now - 2 * 24 * 3600 - 60); }
    expect(new Set(faked).size).toBeGreaterThan(faked.length - 2);
  });

  it('not one personal detail, or anything either side wrote, is in any frame, request, storage write or log line', () => {
    const everything = [...Object.values(relays).flatMap((r) => r.frames), ...provider.requests, ...provider.bodies, ...disk.flat(), ...logs];
    expect(everything.length).toBeGreaterThan(50);
    for (const secret of PERSONAL) expect(hits(everything, secret), secret).toEqual([]);
    // Two letters turn up by chance in any ciphertext, so the country is looked for as a word.
    expect(hits(everything, /(?<![0-9A-Za-z+/=])GG(?![0-9A-Za-z+/=])/)).toEqual([]);
    for (const invoice of [history.get(PAID)!.attempts[0]!.invoice, provider.preimage]) expect(hits([...Object.values(relays).flatMap((r) => r.frames), ...provider.requests, ...logs], invoice)).toEqual([]);
    // The search itself works: it finds them where they are supposed to be.
    expect(hits([JSON.stringify(shopGot[PAID])], delivery.street)).toHaveLength(1);
  });

  it('the items are only ever named when asking the marketplaces’ relays for the public listing', () => {
    const elsewhere = [...framesTo(DIRECTORY, ...SHOP_INBOX, MY_INBOX, SIGNER), ...provider.requests, ...logs];
    for (const item of ['moonlamp', 'Copper', 'parcel-77']) expect(hits(elsewhere, item), item).toEqual([]);
    const asked = hits(framesTo(...READ), 'moonlamp');
    expect(asked.length).toBeGreaterThan(0);
    for (const f of asked) { expect(f).toMatch(/^\["REQ"/); expect(f).not.toContain(BUYER); }
  });

  it('the order’s number and total: the payment provider sees the amount, and nobody else sees either', () => {
    const frames = Object.values(relays).flatMap((r) => r.frames);
    for (const id of [PAID, CANCELLED]) expect(hits([...frames, ...provider.requests, ...logs], id)).toEqual([]);
    expect(hits([...frames, ...logs], whole(TOTAL))).toEqual([]);
    expect(hits(provider.requests, whole(TOTAL))).toEqual([expect.stringMatching(new RegExp(`^GET /cb\\?amount=${TOTAL}000 `))]);
    for (const r of provider.requests) expect(r).not.toMatch(/comment|nostr|referer|cookie/i);
    expect(provider.bodies).toEqual([]);
  });

  it('the buyer is only named when looking up, and reading, their own inbox; never together with the shop', () => {
    expect(hits([...framesTo(...SHOP_INBOX, SIGNER), ...provider.requests, ...logs], BUYER)).toEqual([]);
    for (const f of hits(framesTo(...READ, DIRECTORY), BUYER)) expect(JSON.parse(f)).toEqual(['REQ', expect.any(String), { kinds: [10050], authors: [BUYER] }]);
    for (const f of hits(framesTo(MY_INBOX), BUYER)) {
      const [verb, , filter] = JSON.parse(f) as [string, unknown, { kinds?: number[] } | undefined];
      if (verb === 'REQ') expect(filter).toMatchObject({ kinds: [1059], '#p': [BUYER] });
      else if (verb === 'AUTH') expect((JSON.parse(f) as [string, NostrEvent])[1].kind).toBe(22242);
      else expect(verb).toBe('EVENT');
    }
    for (const r of Object.values(relays)) expect(r.frames.filter((f) => f.includes(BUYER) && f.includes(MERCHANT))).toEqual([]);
  });

  it('the phone is asked to seal, encrypt, decrypt and log in: never to sign an order, a receipt or a note', () => {
    expect(new Set(phone.asked)).toEqual(new Set(['sign:13', 'sign:22242', 'nip44_encrypt', 'nip44_decrypt']));
  });

  it('the TV keeps the order’s items, total and progress, and only ciphertext of the messages', () => {
    expect(new Set(disk.map(([k]) => k))).toEqual(new Set(['sofa-market:cart', 'sofa-market:orders', `sofa-market:inbox-skip:${BUYER}`]));
    expect(history.get(PAID)).toMatchObject({ totalSats: TOTAL, outbox: [], attempts: [{ amountSats: TOTAL, payee: nodeId(), provider: { host: 'wallet.example', description: 'A shop' }, receipt: 'sent' }] });
    // The proof of payment is stored in the clear from when it is known until the receipt is out, and not after.
    const withProof = disk.map(([, v], i) => (v.includes(provider.preimage) ? i : -1)).filter((i) => i >= 0);
    expect(withProof.length).toBeGreaterThan(0);
    for (const i of withProof) expect(disk[i]![1]).toContain('"receipt":"pending"');
    expect([...stored.values()].join()).not.toContain(provider.preimage);
    expect(logs).toEqual([]);
  });
});
