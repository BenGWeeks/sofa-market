/** An order from checkout to receipt, against a market in memory (helpers/world). */
import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { hasWork, OrderHistory, progress } from '../src/lib/market/history';
import { EXPIRY_MARGIN_S } from '../src/lib/pay/bolt11';
import { emptyDelivery } from '../src/lib/market/order';
import { MERCHANT, MERCHANT_SK, signed } from './helpers/fakes';
import { makeInvoice } from './helpers/invoice';
import { chat, paymentRequest, shippingUpdate, statusUpdate, wrapFrom } from './helpers/shop';
import { DIRECTORY, MUG, MY_INBOX, NOW, ORDER_ID, READ, SHIP, SHOP_INBOX, World, inboxList, listing, profile, shippingEvent, without } from './helpers/world';

const TOTAL = 21_000 + 500 + 2_000;
/** What the TV has to say no to, with the reason. Never anything signed or sent. */
async function refused(w: World, why: RegExp, form = w.form()) {
  let reason = '';
  try {
    const agreed = await w.draft(form);
    const r = await w.orders.place(form, agreed, w.cartLines);
    reason = r.state === 'refused' ? r.reason : `${r.state}: not refused`;
  } catch (e) { reason = (e as Error).message; }
  const { blockers } = await w.checkUp();
  expect([reason, ...blockers].join(' ')).toMatch(why);
  expect(w.phone.calls.filter((c) => c !== 'sign:22242')).toEqual([]);
  expect(w.history.records).toEqual([]);
  for (const r of w.relays.values()) expect(r.received).toEqual([]);
}
const request = (w: World, over: Partial<Parameters<typeof paymentRequest>[0]> = {}) => {
  const sats = over.sats ?? TOTAL;
  return paymentRequest({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, sats, pay: [['payment', 'lightning', makeInvoice({ sats, at: w.now })]], ...over });
};
const says = (w: World, status: string) => statusUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, status });
const typesSent = async (w: World) => (await w.shopReads()).map((m) => `${m.rumor.kind}${m.rumor.tags.filter((t) => t[0] === 'type').map((t) => `/${t[1]}`).join('')}`);
/** A shop that wants its lightning address paid, with an order it has answered. */
async function payable(setup: (w: World) => void = () => {}) {
  const w = new World();
  w.publish(READ, profile([['payment_preference', 'lud16']]));
  setup(w);
  expect(await w.place()).toEqual({ state: 'placed', waiting: '' });
  w.now += 60;
  await w.shopSays(says(w, 'pending'));
  expect(await w.orders.check()).toBe('');
  return w;
}

describe('placing an order', () => {
  it('seals it to the shop, puts it in every inbox relay the shop lists, and keeps a copy for the buyer', async () => {
    const w = new World();
    expect(await w.place()).toEqual({ state: 'placed', waiting: '' });
    for (const url of SHOP_INBOX) expect(w.relay(url).received).toHaveLength(1);
    expect(w.relay(MY_INBOX).received).toHaveLength(1);
    for (const url of [...READ, DIRECTORY]) expect(w.relay(url).received).toEqual([]);
    const [m] = await w.shopReads();
    expect(m!.from).toBe(w.phone.pubkey);
    expect(m!.rumor).toMatchObject({ kind: 16, pubkey: w.phone.pubkey, content: 'Blue if you have it' });
    expect(m!.rumor.tags).toEqual([
      ['p', MERCHANT], ['subject', 'order-info'], ['type', '1'], ['order', ORDER_ID], ['amount', String(TOTAL)], ['item', MUG, '1'],
      ['shipping', SHIP], ['address', 'Test Buyer\n1 Test Street\nTestville\nTE1 1ST\nGB'], ['email', 'buyer@example.com'],
    ]);
    expect(w.record).toMatchObject({ stage: 'sent', mode: 'live', outbox: [], totalSats: TOTAL, pays: 'shop-request' });
    expect(progress(w.record)).toBe('Waiting for the shop');
    // The phone sealed (13) and encrypted; it was never asked to sign an order.
    expect(w.phone.calls).toEqual(['nip44Encrypt', 'sign:13', 'nip44Encrypt', 'sign:13']);
  });

  it('in practice mode reads, builds and shows it, and signs, sends and fetches nothing', async () => {
    const w = new World();
    w.dispatcher.goDryRun();
    const r = await w.place();
    expect(r.state).toBe('practice');
    expect(JSON.stringify(r)).not.toMatch(/Test Street|buyer@example/);
    expect(w.phone.calls).toEqual([]);
    expect(w.requests).toEqual([]);
    for (const x of w.relays.values()) expect(x.received).toEqual([]);
    // It can't be followed up with anything real, even in live mode.
    w.dispatcher.goLive(true);
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/practice/);
    await expect(w.orders.say(ORDER_ID, 'Hello?')).rejects.toThrow(/practice/);
    await w.orders.work();
    expect(w.phone.calls).toEqual([]);
  });

  it('stores nothing the buyer typed, on disk or in an order record', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked';
    await w.place();
    expect(w.record.outbox.length).toBeGreaterThan(0);
    const disk = [...w.disk.values()].join();
    for (const s of ['Test Buyer', 'Test Street', 'Testville', 'TE1 1ST', 'buyer@example.com', 'Blue if you']) expect(disk).not.toContain(s);
    const h = new OrderHistory();
    expect(() => h.add({ ...w.record, address: 'x' } as never)).toThrow(/must not store address/);
    expect(() => h.add({ ...w.record, outbox: [{ what: 'order', to: 'shop', wrap: signed(MERCHANT_SK, 16, [], 'plain') }] })).toThrow(/isn’t encrypted/);
  });

  it('ignores which app a listing came from', async () => {
    const sent = async (client: string) => { const w = new World(); w.publish(READ, listing([['client', client]])); await w.place(); const [m] = await w.shopReads(); return m!.rumor.tags; };
    const plain = await sent('Somebody’s app');
    for (const client of ['Plebeian Market', 'Conduit Merchant Portal', 'Shopstr']) expect(await sent(client)).toEqual(plain);
  });

  it('is refused without a phone, or to your own shop', async () => {
    const w = new World();
    const agreed = await w.draft();
    w.signedIn = false;
    expect(await w.orders.place(w.form(), agreed, w.cartLines)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/Sign in/) });
    const own = new World();
    own.phone = Object.assign(own.phone, { pubkey: MERCHANT });
    expect(await own.orders.place(own.form(), await own.draft(), own.cartLines)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/your own shop/) });
  });

  it('is refused if the phone says no, or signs something else', async () => {
    for (const bad of ['no', 'other', 'plain'] as const) {
      const w = new World();
      const sign = w.phone.signEvent, enc = w.phone.nip44Encrypt;
      if (bad === 'plain') w.phone.nip44Encrypt = async (_p, text) => text;
      else w.phone.signEvent = async (t) => { if (bad === 'no') throw new Error('rejected'); return sign({ ...t, kind: 1, content: await enc(MERCHANT, 'hi') }); };
      expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/Nothing was sent\.$/) });
      expect(w.history.records).toEqual([]);
      for (const r of w.relays.values()) expect(r.received).toEqual([]);
    }
  });
});

describe('where it may go: the shop’s kind 10050 list, and nowhere else', () => {
  it('no list: no order, and it says the shop has none', async () => {
    const w = new World();
    w.drop(10050);
    // A NIP-65 list is not an inbox list.
    w.publish(READ, signed(MERCHANT_SK, 10002, [['r', READ[0]!]], '', NOW));
    await refused(w, /hasn’t said where it receives private messages/);
  });
  it('can’t be read: no order, and it says that instead', async () => {
    const w = new World();
    w.drop(10050);
    w.relay(READ[0]!).down = w.relay(DIRECTORY).down = true;
    await refused(w, /Couldn’t check where this shop receives private messages/);
  });
  it('a list with nothing usable: no order', async () => {
    const w = new World();
    w.publish(READ, inboxList(MERCHANT_SK, ['ws://plain.example', 'wss://localhost', 'wss://192.168.1.2', 'wss://nas.local', 'junk']));
    await refused(w, /no relay this TV can reach/);
  });
  it('a marketplace’s relay gets it only if the shop lists it', async () => {
    const w = new World();
    w.publish(READ, inboxList(MERCHANT_SK, [READ[1]!]));
    await w.place();
    expect([...w.relays].filter(([, r]) => r.received.length).map(([u]) => u).sort()).toEqual([MY_INBOX, READ[1]]);
  });
  it('the buyer has no inbox list: no order, since the shop couldn’t answer', async () => {
    const w = new World();
    w.drop(10050, w.phone.pubkey);
    await refused(w, /Your Nostr account has no message inbox list/);
  });
  it('never asks any relay about the buyer and the shop together', async () => {
    const w = await payable();
    for (const r of w.relays.values()) for (const f of r.asked) expect(JSON.stringify(f).includes(MERCHANT) && JSON.stringify(f).includes(w.phone.pubkey)).toBe(false);
  });
});

describe('merchant preferences', () => {
  const HANDLER_SK = generateSecretKey(), HANDLER = getPublicKey(HANDLER_SK);
  const recommend = (w: World, web: string[][] = [['web', 'https://app.example.com/listing/<bech32>', 'naddr']], d = '30402') => {
    w.publish(READ, signed(MERCHANT_SK, 31989, [['d', d], ['a', `31990:${HANDLER}:app`, READ[0]!, 'web']], '', NOW), signed(HANDLER_SK, 31990, [['d', 'app'], ['k', '30402'], ...web], '{"name":"The shop’s app"}', NOW));
  };
  const prefer = (w: World, value: string, lud16 = 'shop@wallet.example') => w.publish(READ, profile([['payment_preference', value]], { name: 'Mug shop', lud16 }));

  it('manual, or nothing set: the order goes out, and no invoice is ever fetched from its lightning address', async () => {
    for (const set of [() => {}, (w: World) => prefer(w, 'manual'), (w: World) => prefer(w, 'cash?'), (w: World) => prefer(w, 'lud16', '')]) {
      const w = new World();
      set(w);
      expect((await w.checkUp()).route).toEqual({ kind: 'order', pays: 'shop-request' });
      await w.place();
      await w.shopSays(says(w, 'pending'));
      await w.orders.check();
      await w.orders.renewInvoice(ORDER_ID);
      expect(w.requests).toEqual([]);
      expect(w.record.payment).toBeUndefined();
      expect(progress(w.record)).toBe('The shop has answered');
    }
  });

  it('manual with an app: to the app, and no order can be sent from here, even when asked to', async () => {
    const w = new World();
    recommend(w);
    const c = await w.checkUp();
    expect(c.route).toMatchObject({ kind: 'app', orHere: false, app: { name: 'The shop’s app', host: 'app.example.com' } });
    expect(c.route.kind === 'app' && c.route.app.link).toMatch(/^https:\/\/app\.example\.com\/listing\/naddr1[0-9a-z]+$/);
    const agreed = await w.draft();
    for (const orHere of [false, true]) expect((await w.orders.place(w.form(), agreed, w.cartLines, orHere)).state).toBe('changed');
    expect(w.phone.calls).toEqual([]);
    expect(w.history.records).toEqual([]);
  });

  it('lud16 with an app: the app first, and here only if the buyer says so', async () => {
    const w = new World();
    recommend(w);
    prefer(w, 'lud16');
    expect((await w.checkUp()).route).toMatchObject({ kind: 'app', orHere: true });
    expect((await w.place()).state).toBe('changed');
    expect((await w.place(w.form(), true)).state).toBe('placed');
  });

  it('ecash: says it isn’t supported, or points at the app', async () => {
    const w = new World();
    prefer(w, 'ecash');
    await refused(w, /ecash, which this TV can’t do yet/);
    recommend(w);
    expect((await w.checkUp()).route).toMatchObject({ kind: 'app', orHere: false });
  });

  it('a recommendation counts only for product listings, and only if the app has published itself', async () => {
    const w = new World();
    recommend(w, undefined, '1');
    expect((await w.checkUp()).route.kind).toBe('order');
    const x = new World();
    x.publish(READ, signed(MERCHANT_SK, 31989, [['d', '30402'], ['a', `31990:${HANDLER}:app`, READ[0]!, 'web']], '', NOW));
    expect((await x.checkUp()).route.kind).toBe('order');
  });

  it('an app link is https on a public host; a phone-only app gets a nostr: link', async () => {
    for (const web of [[['web', 'http://app.example.com/<bech32>', 'naddr']], [['web', 'https://localhost:5099/p/<bech32>', 'naddr']], [['android', 'intent:<bech32>']]]) {
      const w = new World();
      recommend(w, web);
      const { route } = await w.checkUp();
      expect(route).toMatchObject({ kind: 'app', app: { host: '', link: expect.stringMatching(/^nostr:naddr1/) } });
    }
    const w = new World();
    recommend(w, [['web', 'https://shopstr.example.com/marketplace/<bech-32>', 'npub'], ['web', 'https://shopstr.example.com/listing/<bech-32>', 'naddr']]);
    expect((await w.checkUp()).route).toMatchObject({ app: { link: expect.stringMatching(/\/listing\/naddr1/) } });
  });

  it('lud16: nothing to pay until the shop answers, then an invoice the shop has been told about', async () => {
    const w = new World();
    prefer(w, 'lud16');
    await w.place();
    await w.orders.check();
    await w.orders.renewInvoice(ORDER_ID);
    expect(w.record.payment).toBeUndefined();
    expect(w.requests.filter((u) => u.includes('/cb'))).toEqual([]);
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 5, content: 'On it!' }));
    await w.orders.check();
    expect(w.record.payment).toMatchObject({ source: 'lightning-address', amountSats: TOTAL, verifyUrl: 'https://pay.provider.example/verify/1' });
    expect(await typesSent(w)).toEqual(['16/1', '16/2']);
    const [, told] = await w.shopReads();
    expect(told!.rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-payment'], ['type', '2'], ['order', ORDER_ID], ['amount', String(TOTAL)], ['payment', 'lightning', w.record.payment!.invoice]]);
    // Nothing about the order reaches the provider.
    for (const u of w.requests) expect(decodeURIComponent(u)).not.toMatch(new RegExp(`${ORDER_ID}|comment|mug|${w.phone.pubkey}`));
  });

  it('lud16 with the setting on "straight-away": an invoice as soon as the order is delivered', async () => {
    const w = new World();
    prefer(w, 'lud16');
    w.lud16Payment = 'straight-away';
    w.restart();
    w.dispatcher.goLive(true);
    await w.place();
    expect(w.record.payment).toMatchObject({ amountSats: TOTAL });
  });

  it('lud16: an address that can’t take the amount stops the order before it is sent', async () => {
    const w = new World();
    prefer(w, 'lud16');
    w.provider.max = 1_000_000;
    await refused(w, /lightning address can’t take this payment .*1 to 1,000 sats/);
  });

  it('lud16 given up since: waits for the shop’s own request instead', async () => {
    const w = new World();
    prefer(w, 'lud16');
    await w.place();
    w.publish(READ, profile([], undefined, NOW + 1));
    await w.shopSays(says(w, 'pending'));
    await w.orders.check();
    expect(w.record).toMatchObject({ pays: 'shop-request' });
    expect(w.record.payment).toBeUndefined();
  });
});

describe('the shop’s payment request', () => {
  const placed = async () => { const w = new World(); await w.place(); w.now += 60; return w; };

  it('for the agreed amount is offered at once', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.record.payment).toMatchObject({ source: 'shop-request', amountSats: TOTAL, expiresAt: w.now + 3600 });
    expect(w.record.payment!.verifyUrl).toBeUndefined();
  });

  it('for another amount needs a yes, showing old and new', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: TOTAL + 700 }));
    await w.orders.check();
    expect(w.record.payment).toBeUndefined();
    expect(w.record).toMatchObject({ totalSats: TOTAL, request: { amountSats: TOTAL + 700, agreed: false } });
    const { id } = w.record.request!;
    await expect(w.orders.acceptAmount(ORDER_ID, 'f'.repeat(64))).rejects.toThrow(/another request/);
    await w.orders.acceptAmount(ORDER_ID, id);
    expect(w.record.payment).toMatchObject({ amountSats: TOTAL + 700 });
    await w.orders.check(); // and it stays accepted
    expect(w.record.request!.agreed).toBe(true);
  });

  it('turned down stays turned down, and the next one is considered', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: 99_999 }));
    await w.orders.check();
    await w.orders.declineAmount(ORDER_ID, w.record.request!.id);
    await w.orders.check();
    expect(w.record.request).toBeUndefined();
    w.now += 10;
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.record.payment).toMatchObject({ amountSats: TOTAL });
  });

  it('is ignored from anyone but the shop, for another order, or with a forged author', async () => {
    const w = await placed();
    const stranger = generateSecretKey();
    await w.shopSays(request(w), stranger);
    await w.shopSays(request(w, { order: 'another-order' }));
    // A stranger's seal around a message that claims to be from the shop.
    const { createRumor, giftWrap } = await import('../src/lib/nostr/giftwrap');
    const { fakeSigner } = await import('./helpers/fakes');
    const forger = fakeSigner(stranger);
    const forged = { ...createRumor(request(w), MERCHANT) };
    await expect(giftWrap(forged, w.phone.pubkey, forger)).rejects.toThrow(/something other/);
    const { encrypt, getConversationKey } = await import('nostr-tools/nip44');
    const seal = signed(stranger, 13, [], encrypt(JSON.stringify(forged), getConversationKey(stranger, w.phone.pubkey)), w.now);
    const key = generateSecretKey();
    w.relay(MY_INBOX).events.push(signed(key, 1059, [['p', w.phone.pubkey]], encrypt(JSON.stringify(seal), getConversationKey(key, w.phone.pubkey)), w.now));
    await w.orders.check();
    expect(w.record).not.toHaveProperty('request');
    expect(w.record).not.toHaveProperty('payment');
    expect(w.record).not.toHaveProperty('answered');
  });

  it('whose invoice says something else is not shown', async () => {
    const cases: [string[][], RegExp][] = [
      [[['payment', 'lightning', makeInvoice({ sats: TOTAL + 1, at: NOW + 60 })]], /not 23,500 sats/],
      [[['payment', 'lightning', makeInvoice({ sats: TOTAL, at: NOW + 60, network: 'tb' })]], /test network/],
      [[['payment', 'lightning', makeInvoice({ sats: null, at: NOW + 60 })]], /how much/],
      [[['payment', 'lightning', makeInvoice({ sats: TOTAL, at: NOW - 7200 })]], /expired/],
      [[['payment', 'bitcoin', 'bc1qexample'], ['payment', 'ecash', 'creqAexample']], /not Lightning/],
      [[], /not Lightning/],
    ];
    for (const [pay, why] of cases) {
      const w = await placed();
      await w.shopSays(request(w, { pay }));
      await w.orders.check();
      expect(w.record.payment).toBeUndefined();
      expect(w.record.problem).toMatch(why);
    }
  });

  it('may name a lightning address, which is then asked for the amount', async () => {
    const w = await placed();
    await w.shopSays(request(w, { pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    expect(w.requests[0]).toBe('https://wallet.example/.well-known/lnurlp/till');
    expect(w.record.payment).toMatchObject({ source: 'shop-request', amountSats: TOTAL });
  });

  it('runs out at its own expiration or its invoice’s, whichever is sooner', async () => {
    const w = await placed();
    await w.shopSays(request(w, { expiration: w.now + 120 }));
    await w.orders.check();
    expect(w.record.payment!.expiresAt).toBe(w.now + 120);
    const x = await placed();
    await x.shopSays(request(x, { expiration: x.now - 1 }));
    await x.orders.check();
    expect(x.record.payment).toBeUndefined();
    expect(x.record.problem).toMatch(/has expired/);
    // Asking for another is a general message about this order, to the shop only.
    await x.orders.say(ORDER_ID, 'A new invoice, please');
    expect((await x.shopReads()).at(-1)!.rumor).toMatchObject({ kind: 14, content: 'A new invoice, please', tags: [['p', MERCHANT], ['subject', ORDER_ID]] });
  });

  it('a second request for the same amount doesn’t replace an invoice being paid', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.record.payment!;
    w.now += 5;
    const again = request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '33'.repeat(32) })]] });
    await w.shopSays(again);
    await w.orders.check();
    expect(w.record.payment!.invoice).toBe(invoice);
    w.now += 3700; // the first has run out
    await w.orders.check();
    expect(w.record.payment?.invoice ?? '').not.toBe(invoice);
  });
});

describe('paying, and the receipt the buyer owes', () => {
  it('a proof that fits the invoice goes into the receipt, once', async () => {
    const w = await payable();
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(false);
    w.provider.settled = true;
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(true);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor).toMatchObject({ kind: 17, content: '' });
    expect(rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-receipt'], ['order', ORDER_ID], ['payment', 'lightning', w.record.payment!.invoice, w.provider.preimage], ['amount', String(TOTAL)]]);
    expect(w.record).toMatchObject({ paidHow: 'proof', receipt: 'sent' });
    expect(w.record).not.toHaveProperty('preimage');
    await w.orders.pollPayment(ORDER_ID);
    await w.orders.work();
    expect((await typesSent(w)).filter((t) => t === '17')).toHaveLength(1);
  });

  it('a proof for some other payment is not believed', async () => {
    const w = await payable();
    Object.assign(w.provider, { settled: true, proof: '99'.repeat(32) });
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(false);
    expect(w.record.paidAt).toBeUndefined();
  });

  it('is still owed after a relay failure and a restart, and then sent: the same one', async () => {
    const w = await payable();
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    w.provider.settled = true;
    await w.orders.pollPayment(ORDER_ID);
    expect(w.record).toMatchObject({ receipt: 'pending', paidHow: 'proof' });
    const id = w.record.outbox.find((o) => o.what === 'receipt' && o.to === 'shop')!.wrap.id;
    w.restart();
    expect(hasWork(w.record)).toBe(true);
    await w.orders.work();
    expect(w.record.receipt).toBe('pending');
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    await w.orders.work();
    expect(w.record.receipt).toBe('sent');
    expect(w.relay(SHOP_INBOX[0]!).events.some((e) => e.id === id)).toBe(true);
    expect((await typesSent(w)).filter((t) => t === '17')).toHaveLength(1);
  });

  it('is still owed when the phone doesn’t answer, and the phone isn’t pestered', async () => {
    const w = await payable();
    const { signEvent } = w.phone;
    let asked = 0;
    w.phone.signEvent = async () => { asked++; throw new Error('timeout'); };
    w.provider.settled = true;
    await w.orders.pollPayment(ORDER_ID);
    expect(w.record).toMatchObject({ receipt: 'pending', preimage: w.provider.preimage });
    for (let i = 0; i < 5; i++) { w.now += 60; await w.orders.work(); }
    expect(asked).toBe(1);
    w.restart();
    w.phone.signEvent = signEvent;
    await w.orders.work();
    expect(w.record).toMatchObject({ receipt: 'sent' });
  });

  it('"I’ve paid" sends a receipt that doesn’t pretend to have a proof', async () => {
    const w = new World();
    await w.place();
    await expect(w.orders.sayPaid(ORDER_ID)).rejects.toThrow(/no invoice/);
    await w.shopSays(request(w));
    await w.orders.check();
    await w.orders.sayPaid(ORDER_ID);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor.tags).toContainEqual(['payment', 'lightning', w.record.payment!.invoice, '']);
    expect(w.record).toMatchObject({ paidHow: 'buyer', receipt: 'sent' });
  });

  it('the shop confirming payment counts as paid, and it still gets its receipt', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w));
    await w.orders.check();
    w.now += 30;
    await w.shopSays(says(w, 'confirmed'));
    await w.orders.check();
    expect(w.record).toMatchObject({ paidHow: 'shop', receipt: 'sent', status: 'confirmed' });
    expect(progress(w.record)).toBe('Payment confirmed by the shop');
  });

  it('"confirmed" from before there was an invoice is not payment', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(says(w, 'confirmed'));
    w.now += 30;
    await w.shopSays(request(w));
    await w.orders.check();
    await w.orders.check();
    expect(w.record.paidAt).toBeUndefined();
  });

  it('an invoice that ran out can be renewed, and the shop is told about the new one', async () => {
    const w = await payable();
    const first = w.record.payment!.invoice;
    w.now += 700;
    await w.orders.renewInvoice(ORDER_ID);
    expect(w.record.payment!.invoice).not.toBe(first);
    expect((await typesSent(w)).filter((t) => t === '16/2')).toHaveLength(2);
    // Paid at the last second? Then there is no second invoice to pay twice.
    w.now += 700;
    w.provider.settled = true;
    await w.orders.renewInvoice(ORDER_ID);
    expect(w.record.paidAt).toBeDefined();
  });

  it('an invoice with too little time left to pay is not offered', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, expiry: EXPIRY_MARGIN_S })]] }));
    await w.orders.check();
    expect(w.record.problem).toMatch(/expired/);
  });
});

describe('interrupted, at every step, there is still only one order', () => {
  const only = async (w: World) => { const orders = (await w.shopReads()).filter((m) => m.rumor.tags.some((t) => t[0] === 'type' && t[1] === '1')); return new Set(orders.map((m) => m.rumor.id)).size; };

  it('before it was saved: nothing was sent, and the cart is as it was', async () => {
    const w = new World();
    w.storageFull = true;
    expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/couldn’t save the order.*Nothing was sent/) });
    for (const r of w.relays.values()) expect(r.received).toEqual([]);
  });

  it('saved but not sent: it goes out after the restart', async () => {
    const w = new World();
    let saved = '';
    w.beforePut = () => { saved ||= w.disk.get('orders') ?? ''; throw new Error('power cut'); };
    await w.place();
    expect(JSON.parse(saved)).toMatchObject([{ orderId: ORDER_ID, stage: 'sending' }]); // saved before the first send
    expect(await only(w)).toBe(0);
    w.beforePut = () => {};
    w.restart();
    await w.orders.work();
    expect(await only(w)).toBe(1);
    expect(w.record).toMatchObject({ stage: 'sent', outbox: [] });
  });

  it('a relay took it but the answer got lost: the retry is the same message', async () => {
    const w = new World();
    const [first] = SHOP_INBOX;
    w.publish(READ, inboxList(MERCHANT_SK, [first!]));
    const { put } = w.mailbox;
    w.mailbox.put = async (relays, wrap) => { await put(relays, wrap); return { accepted: [], refused: relays.map((url) => ({ url, reason: 'no answer in time' })) }; };
    expect(await w.place()).toMatchObject({ state: 'placed', waiting: expect.stringMatching(/keeps trying/) });
    expect(progress(w.record)).toBe('Not delivered yet');
    w.mailbox.put = put;
    w.restart();
    await w.orders.work();
    await w.orders.work();
    expect(w.relay(first!).events.filter((e) => e.kind === 1059)).toHaveLength(1);
    expect(new Set(w.relay(first!).received.map((e) => e.id)).size).toBe(1);
    expect(w.record.stage).toBe('sent');
  });

  it('cut off between the shop’s copy and the buyer’s: only the missing one is sent', async () => {
    const w = new World();
    w.beforePut = (url) => { if (url === MY_INBOX) throw new Error('power cut'); };
    await w.place();
    expect(w.record).toMatchObject({ stage: 'sent', outbox: [{ to: 'me' }] });
    w.beforePut = () => {};
    w.restart();
    await w.orders.work();
    expect(w.relay(SHOP_INBOX[0]!).received).toHaveLength(1);
    expect(w.relay(MY_INBOX).received).toHaveLength(1);
  });

  it('pressing "Place order" twice places one', async () => {
    const w = new World();
    const agreed = await w.draft();
    const [a, b] = await Promise.all([w.orders.place(w.form(), agreed, w.cartLines), w.orders.place(w.form(), agreed, w.cartLines)]);
    expect([a.state, b.state].sort()).toEqual(['placed', 'refused']);
    expect(await only(w)).toBe(1);
  });

  it('all the shop’s relays dead: kept, tried again for a day, then only when asked', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    expect(await w.place()).toMatchObject({ state: 'placed', waiting: expect.stringMatching(/None of the shop’s inbox relays/) });
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    w.now += 25 * 3600;
    await w.orders.work();
    expect(await only(w)).toBe(0);
    await w.orders.work(ORDER_ID);
    expect(await only(w)).toBe(1);
  });

  it('a shop that moved its inbox meanwhile gets it at the new one only', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    await w.place();
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    w.publish(READ, inboxList(MERCHANT_SK, [SHOP_INBOX[1]!], NOW + 5));
    await w.orders.work();
    expect(w.relay(SHOP_INBOX[0]!).received).toEqual([]);
    expect(w.relay(SHOP_INBOX[1]!).received).toHaveLength(1);
  });

  it('an invoice on screen survives a restart', async () => {
    const w = await payable();
    const { invoice } = w.record.payment!;
    w.restart();
    expect(w.record.payment!.invoice).toBe(invoice);
    w.provider.settled = true;
    await w.orders.work();
    expect(w.record).toMatchObject({ paidHow: 'proof', receipt: 'sent' });
  });
});

describe('checked again when placing', () => {
  const changedAfterReview = async (change: (w: World) => void) => {
    const w = new World();
    const agreed = await w.draft();
    change(w);
    const r = await w.orders.place(w.form(), agreed, w.cartLines);
    expect(w.phone.calls).toEqual([]);
    expect(w.history.records).toEqual([]);
    return r;
  };
  it('a new price, less stock or dearer shipping goes back to the buyer', async () => {
    const price = await changedAfterReview((w) => w.publish(READ, without(listing([['price', '22000', 'SATS']], 'mug', NOW), 'nothing'), signed(MERCHANT_SK, 30402, listing().tags.map((t) => (t[0] === 'price' ? ['price', '22000', 'SATS'] : t)), '', NOW)));
    expect(price).toMatchObject({ state: 'changed', checkup: { changes: ['“Hand-thrown mug” now costs 22,000 sats (it was 21,000 sats).'] } });
    expect(await changedAfterReview((w) => w.publish(READ, shippingEvent(undefined, ['9000', 'SATS'])))).toMatchObject({ state: 'changed' });
  });
  it('sold out, taken down or unreadable: refused', async () => {
    const tags = (over: string[][]) => listing().tags.filter((t) => !over.some((o) => o[0] === t[0])).concat(over);
    expect(await changedAfterReview((w) => w.publish(READ, signed(MERCHANT_SK, 30402, tags([['stock', '0']]), '', NOW)))).toMatchObject({ state: 'refused' });
    expect(await changedAfterReview((w) => w.publish(READ, signed(MERCHANT_SK, 5, [['a', MUG]], '', NOW)))).toMatchObject({ state: 'refused' });
    expect(await changedAfterReview((w) => w.publish(READ, signed(MERCHANT_SK, 5, [['e', listing().id]], '', NOW)))).toMatchObject({ state: 'refused' });
    expect(await changedAfterReview((w) => { for (const u of READ) w.relay(u).down = true; })).toMatchObject({ state: 'refused', reason: expect.stringMatching(/Couldn’t read/) });
  });
  it('somebody else’s deletion changes nothing', async () => {
    const w = new World();
    w.publish(READ, signed(generateSecretKey(), 5, [['a', MUG]], '', NOW));
    expect((await w.checkUp()).blockers).toEqual([]);
  });
  it('a country the shipping option doesn’t cover: refused', async () => {
    const w = new World();
    await expect(w.draft(w.form({ delivery: { ...w.form().delivery, country: 'US' } }))).rejects.toThrow(/doesn’t deliver to US/);
  });
  it('a stale rate is refreshed, and no rate means no order', async () => {
    const usd = signed(MERCHANT_SK, 30402, listing().tags.map((t) => (t[0] === 'price' ? ['price', '21', 'USD'] : t)), '', NOW);
    const w = new World();
    w.publish(READ, usd);
    w.cartLines = w.linesFor(usd);
    const agreed = await w.draft();
    w.now += 301;
    w.refreshed = { USD: 50_000 };
    expect(await w.orders.place(w.form(), agreed, w.cartLines)).toMatchObject({ state: 'changed' });
    w.now += 301;
    w.refreshed = null;
    expect(await w.orders.place(w.form(), agreed, w.cartLines)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/exchange rate/) });
  });
  it('shipping through a collection counts, with the product’s extra cost on every option', async () => {
    const w = new World();
    const viaCollection = signed(MERCHANT_SK, 30402, [...listing().tags.filter((t) => t[0] !== 'shipping_option'), ['shipping_option', `30405:${MERCHANT}:all`, '300']], '', NOW);
    w.publish(READ, viaCollection, signed(MERCHANT_SK, 30405, [['d', 'all'], ['title', 'All'], ['shipping_option', SHIP]], '', NOW));
    expect((await w.draft()).shippingSats).toBe(2300);
  });
  it('things this TV can’t order: options to choose from, subscriptions, nothing to ship with', async () => {
    const swap = (name: string, ...v: string[]) => signed(MERCHANT_SK, 30402, listing().tags.map((t) => (t[0] === name ? [name, ...v] : t)), '', NOW);
    for (const [ev, why] of [[swap('type', 'variable', 'physical'), /several options/], [swap('price', '5', 'USD', 'M'), /subscription/], [swap('shipping_option', `30406:${MERCHANT}:gone`), /no shipping option/]] as const) {
      const w = new World();
      w.publish(READ, ev);
      expect((await w.checkUp()).blockers.join()).toMatch(why);
    }
  });
  it('a digital order goes out with an email and no address', async () => {
    const w = new World();
    const ebook = signed(MERCHANT_SK, 30402, [['d', 'mug'], ['title', 'A book'], ['price', '900', 'SATS']], '', NOW); // no type: the spec says digital
    w.publish(READ, ebook);
    w.cartLines = w.linesFor(ebook);
    await w.place(w.form({ shipping: null, note: '', delivery: { ...emptyDelivery(), email: 'buyer@example.com' } }));
    expect((await w.shopReads())[0]!.rumor.tags.slice(4)).toEqual([['amount', '900'], ['item', MUG, '1'], ['email', 'buyer@example.com']]);
  });
});

describe('cancelling', () => {
  it('tells the shop, to the spec, and stops everything else', async () => {
    const w = await payable();
    await w.orders.cancel(ORDER_ID);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-info'], ['type', '3'], ['order', ORDER_ID], ['status', 'cancelled']]);
    expect(w.record).toMatchObject({ cancelled: 'buyer', cancelNotice: 'sent' });
    expect(w.record.payment).toBeUndefined();
    w.now += 5;
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.record.payment).toBeUndefined();
  });
  it('is refused once paid, even if that is only found out now', async () => {
    const w = await payable();
    w.provider.settled = true;
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/already paid/);
    expect(w.record).toMatchObject({ receipt: 'sent', paidHow: 'proof' });
  });
  it('of an order that never got out: the order itself is no longer sent', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    await w.place();
    await w.orders.cancel(ORDER_ID);
    expect(w.record.cancelNotice).toBe('pending');
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    w.restart();
    await w.orders.work();
    expect(await typesSent(w)).toEqual(['16/3']);
    expect(w.record.cancelNotice).toBe('sent');
  });
  it('by the shop is shown, also after paying', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(says(w, 'cancelled'));
    await w.orders.check();
    expect(progress(w.record)).toBe('Cancelled by the shop');
  });
});

describe('reading the buyer’s inbox', () => {
  it('opens only what comes from a shop with an order, and looks at the rest once', async () => {
    const w = new World();
    await w.place();
    const friend = generateSecretKey();
    for (let i = 0; i < 3; i++) w.relay(MY_INBOX).events.push(await wrapFrom({ kind: 14, created_at: w.now + i, content: `private ${i}`, tags: [['p', w.phone.pubkey]] }, w.phone.pubkey, friend));
    await w.shopSays(shippingUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, status: 'shipped', tracking: 'TRK1' }));
    w.phone.calls.length = 0;
    await w.orders.check();
    // 5 outer layers (one is our own copy), and the inside of one: the shop's.
    expect(w.phone.calls.filter((c) => c === 'nip44Decrypt')).toHaveLength(6);
    expect(w.orders.reader.about(w.record)).toMatchObject([{ type: 'shipping', tracking: 'TRK1' }]);
    w.restart();
    w.phone.calls.length = 0;
    await w.orders.check();
    expect(w.phone.calls.filter((c) => c === 'nip44Decrypt')).toHaveLength(2); // only the shop's again
    expect([...w.disk.values()].join()).not.toMatch(/TRK1|private/);
  });
  it('a phone that stops answering loses nothing', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w));
    const { nip44Decrypt } = w.phone;
    w.phone.nip44Decrypt = async () => { throw new Error('timeout'); };
    expect(await w.orders.check()).toMatch(/did not answer/);
    w.phone.nip44Decrypt = nip44Decrypt;
    expect(await w.orders.check()).toBe('');
    expect(w.record.payment).toBeDefined();
  });
  it('says so when the buyer’s own relays can’t be reached', async () => {
    const w = new World();
    await w.place();
    w.relay(MY_INBOX).down = true;
    expect(await w.orders.check()).toMatch(/your own inbox relays/);
  });
  it('another account’s orders are left alone', async () => {
    const w = new World();
    await w.place();
    const other = new World();
    w.phone = other.phone;
    expect(await w.orders.check()).toBe('');
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/another Nostr account/);
  });
});

describe('order records', () => {
  it('from older versions still load, without what they used to hold', () => {
    const old = [{ orderId: 'o', merchant: MERCHANT, buyer: 'b', market: 'conduit', createdAt: 1, totalSats: 5, lines: [], mode: 'live', invoice: 'lnbc1', paid: true, receiptSent: true }, { junk: 1 }, null];
    const h = new OrderHistory({ load: () => old, save: () => {} });
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).not.toHaveProperty('market');
    expect(hasWork(h.records[0]!)).toBe(false);
    h.update('o', { status: 'shipped' });
    expect(h.get('o')!.status).toBe('shipped');
  });
});
