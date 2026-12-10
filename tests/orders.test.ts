/** An order from checkout to receipt, against a market in memory (helpers/world). */
import { describe, expect, it } from 'vitest';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { hasWork, inDoubt, isFinished, MAX_RECORDS, OrderHistory, ordersOf, progress, provenOf, reportedOf, shopSaysPaid, WATCH_S, type OrderRecord, type Saved } from '../src/lib/market/history';
import { Cart } from '../src/lib/market/cart';
import { OnlyWindow } from '../src/lib/market/lock';
import { parseProduct } from '../src/lib/market/parse';
import { MAX_OPENED, MAX_PER_SHOP } from '../src/lib/market/updates';
import { EXPIRY_MARGIN_S } from '../src/lib/pay/bolt11';
import { emptyDelivery, MAX_RATE_AGE_S } from '../src/lib/market/order';
import { createRumor, giftWrap } from '../src/lib/nostr/giftwrap';
import { ASK_FOR_TOTAL } from '../src/lib/market/gamma';
import { MERCHANT, MERCHANT_SK, fakeSigner, signed } from './helpers/fakes';
import { DEFAULT_PREIMAGE, makeInvoice, nodeId, sha256 } from './helpers/invoice';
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
async function invoiced(setup: (w: World) => void = () => {}) {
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
    const w = await invoiced();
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
      expect(w.due).toBeNull();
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

  const appFor = async (links: string[][]) => { const w = new World(); recommend(w, links); const { route } = await w.checkUp(); return route.kind === 'app' ? route.app : null; };
  it('an app link is the app’s own: a web page on a public host, or a phone app’s link', async () => {
    expect(await appFor([['android', 'intent:<bech32>#Intent;scheme=nostr;package=com.example.shop;end;', 'naddr']])).toMatchObject({ host: '', phone: 'android', link: expect.stringMatching(/^intent:naddr1[0-9a-z]+#Intent;scheme=nostr;package=com\.example\.shop;end;$/) });
    expect(await appFor([['ios', 'exampleshop:<bech32>']])).toMatchObject({ phone: 'ios', link: expect.stringMatching(/^exampleshop:naddr1/) });
    expect(await appFor([['ios', 'exampleshop:<bech32>'], ['web', 'https://app.example.com/<bech32>', 'naddr']])).toMatchObject({ phone: '', host: 'app.example.com' });
  });
  it('without a link that is safe to show, only its name is given: never a nostr: link some other app might take', async () => {
    const bad = [
      ['web', 'http://app.example.com/<bech32>', 'naddr'], ['web', 'https://localhost:5099/p/<bech32>', 'naddr'], ['web', 'exampleshop:<bech32>', 'naddr'],
      ['android', 'http://app.example.com/<bech32>'], ['android', 'javascript:alert(1)//<bech32>'], ['ios', 'tel:123456#<bech32>'], ['ios', 'lightning:lnbc1'], ['android', 'no link at all'],
      ['android', 'intent:<bech32>#Intent;S.browser_fallback_url=https%3A%2F%2Felsewhere.example;end;'],
    ];
    for (const link of [[], ...bad.map((b) => [b])]) expect(await appFor(link), JSON.stringify(link)).toEqual({ name: 'The shop’s app', link: '', host: '', phone: '' });
  });
  it('an app that doesn’t say it opens product listings doesn’t count', async () => {
    const w = new World();
    recommend(w);
    w.publish(READ, signed(HANDLER_SK, 31990, [['d', 'app'], ['k', '1'], ['web', 'https://app.example.com/<bech32>', 'naddr']], '{}', NOW + 1));
    expect((await w.checkUp()).route.kind).toBe('order');
  });
  it('the shop’s app comes before anything that would only stop an order from here', async () => {
    const w = new World();
    recommend(w);
    const agreed = await w.draft();
    // No inbox for the shop or for the buyer, no way to ship, and no exchange rate.
    w.drop(10050);
    w.drop(10050, w.phone.pubkey);
    w.drop(30406);
    w.refreshed = null;
    const c = await w.checkUp();
    expect(c.blockers).toHaveLength(2);
    expect(c.route).toMatchObject({ kind: 'app', app: { host: 'app.example.com' } });
    expect(await w.orders.place(w.form(), agreed, w.cartLines)).toMatchObject({ state: 'changed', checkup: { route: { kind: 'app' } } });
  });
  it('several items open the shop in its app, if the app can show one', async () => {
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
    expect(w.due).toBeNull();
    expect(w.requests.filter((u) => u.includes('/cb'))).toEqual([]);
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 5, content: 'On it!' }));
    await w.orders.check();
    expect(w.due).toMatchObject({ source: 'lightning-address', amountSats: TOTAL, verifyUrl: 'https://pay.provider.example/verify/0', provider: { host: 'wallet.example', description: 'Mug shop' }, payee: nodeId() });
    expect(await typesSent(w)).toEqual(['16/1', '16/2']);
    const [, told] = await w.shopReads();
    expect(told!.rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-payment'], ['type', '2'], ['order', ORDER_ID], ['amount', String(TOTAL)], ['payment', 'lightning', w.due!.invoice], ['expiration', String(w.due!.expiresAt)]]);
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
    expect(w.due).toMatchObject({ amountSats: TOTAL });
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
    expect(w.due).toBeNull();
  });
});

describe('the shop’s payment request', () => {
  const placed = async () => { const w = new World(); await w.place(); w.now += 60; return w; };

  it('for the agreed amount is offered at once', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.due).toMatchObject({ source: 'shop-request', amountSats: TOTAL, expiresAt: w.now + 3600 });
    expect(w.due!.verifyUrl).toBeUndefined();
  });

  it('for another amount needs a yes, showing old and new', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: TOTAL + 700 }));
    await w.orders.check();
    expect(w.due).toBeNull();
    expect(w.record).toMatchObject({ totalSats: TOTAL, request: { amountSats: TOTAL + 700, agreed: false } });
    const { id } = w.record.request!;
    await expect(w.orders.acceptAmount(ORDER_ID, 'f'.repeat(64))).rejects.toThrow(/another request/);
    await w.orders.acceptAmount(ORDER_ID, id);
    expect(w.due).toMatchObject({ amountSats: TOTAL + 700 });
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
    expect(w.due).toMatchObject({ amountSats: TOTAL });
  });

  it('is ignored from anyone but the shop, for another order, or with a forged author', async () => {
    const w = await placed();
    const stranger = generateSecretKey();
    await w.shopSays(request(w), stranger);
    // The shop's own seal, rightly signed, around a message that says somebody else wrote it: the
    // reader knows this sender, so it is the author check inside that has to stop it.
    const inner = createRumor(request(w), getPublicKey(stranger));
    const shopSeal = signed(MERCHANT_SK, 13, [], encrypt(JSON.stringify(inner), getConversationKey(MERCHANT_SK, w.phone.pubkey)), w.now);
    const once = generateSecretKey();
    w.relay(MY_INBOX).events.push(signed(once, 1059, [['p', w.phone.pubkey]], encrypt(JSON.stringify(shopSeal), getConversationKey(once, w.phone.pubkey)), w.now));
    await w.shopSays(request(w, { order: 'another-order' }));
    // A stranger's seal around a message that claims to be from the shop.
    const forger = fakeSigner(stranger);
    const forged = { ...createRumor(request(w), MERCHANT) };
    await expect(giftWrap(forged, w.phone.pubkey, forger)).rejects.toThrow(/something other/);
    const seal = signed(stranger, 13, [], encrypt(JSON.stringify(forged), getConversationKey(stranger, w.phone.pubkey)), w.now);
    const key = generateSecretKey();
    w.relay(MY_INBOX).events.push(signed(key, 1059, [['p', w.phone.pubkey]], encrypt(JSON.stringify(seal), getConversationKey(key, w.phone.pubkey)), w.now));
    await w.orders.check();
    expect(w.record).not.toHaveProperty('request');
    expect(w.record.attempts).toEqual([]);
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
      expect(w.due).toBeNull();
      expect(w.record.problem).toMatch(why);
    }
  });

  it('may name a lightning address, which is then asked for the amount', async () => {
    const w = await placed();
    await w.shopSays(request(w, { pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    expect(w.requests[0]).toBe('https://wallet.example/.well-known/lnurlp/till');
    expect(w.due).toMatchObject({ source: 'shop-request', amountSats: TOTAL });
  });

  it('runs out at its own expiration or its invoice’s, whichever is sooner', async () => {
    const w = await placed();
    await w.shopSays(request(w, { expiration: w.now + 120 }));
    await w.orders.check();
    expect(w.due!.expiresAt).toBe(w.now + 120);
    const x = await placed();
    await x.shopSays(request(x, { expiration: x.now - 1 }));
    await x.orders.check();
    expect(x.record).not.toHaveProperty('request'); // expired before it was read: as if it never came
    expect(x.record).not.toHaveProperty('answered');
    // Asking for another is a general message about this order, to the shop only.
    await x.orders.say(ORDER_ID, 'A new invoice, please');
    expect((await x.shopReads()).at(-1)!.rumor).toMatchObject({ kind: 14, content: 'A new invoice, please', tags: [['p', MERCHANT], ['subject', ORDER_ID]] });
  });

  it('a second request for the same amount doesn’t replace an invoice being paid', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.now += 5;
    const again = request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '33'.repeat(32) })]] });
    await w.shopSays(again);
    await w.orders.check();
    expect(w.due!.invoice).toBe(invoice);
    w.now += 3596; // the first has run out, the second has some seconds left: not enough
    await w.orders.check();
    expect(w.due).toBeNull();
    const last = makeInvoice({ sats: TOTAL, at: w.now, preimage: '34'.repeat(32) });
    await w.shopSays(request(w, { pay: [['payment', 'lightning', last]] }));
    await w.orders.check();
    // The first may have been paid in its last second, so the buyer is asked before a new one shows.
    expect(w.due).toBeNull();
    expect(inDoubt(w.record, w.now).map((a) => a.invoice)).toEqual([invoice]);
    await w.orders.sayNotPaid(ORDER_ID, [sha256('00'.repeat(32))]); // an answer about something else
    expect(w.due).toBeNull();
    await w.orders.sayNotPaid(ORDER_ID, inDoubt(w.record, w.now).map((a) => a.hash));
    expect(w.due?.invoice).toBe(last);
  });
});

describe('paying: what is said, what is reported and what is proven are three things', () => {
  const shopInvoice = async () => { const w = new World(); await w.place(); w.now += 60; await w.shopSays(request(w)); await w.orders.check(); return w; };
  const receipts = async (w: World) => (await w.shopReads()).filter((m) => m.rumor.kind === 17).map((m) => m.rumor);

  it('a proof that fits the invoice goes into the receipt, once', async () => {
    const w = await invoiced();
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(false);
    const { invoice } = w.due!;
    w.pay();
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(true);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor).toMatchObject({ kind: 17, content: '' });
    expect(rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-receipt'], ['order', ORDER_ID], ['payment', 'lightning', invoice, w.provider.invoices[0]!.preimage], ['amount', String(TOTAL)]]);
    expect(w.record.attempts).toMatchObject([{ provenAt: w.now, receipt: 'sent' }]);
    expect([...w.disk.values()].join()).not.toContain(w.provider.invoices[0]!.preimage);
    await w.orders.pollPayment(ORDER_ID);
    await w.orders.work();
    expect(await receipts(w)).toHaveLength(1);
    expect(progress(w.record)).toBe('Paid');
  });

  it('a proof for some other payment is not believed', async () => {
    const w = await invoiced();
    w.pay(0, '99'.repeat(32));
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(false);
    expect(w.record.attempts[0]).not.toHaveProperty('provenAt');
    expect(w.due).not.toBeNull();
  });

  it('a provider that says "settled" without a proof: reported, with no receipt', async () => {
    const w = await invoiced();
    w.pay(0, '');
    expect(await w.orders.pollPayment(ORDER_ID)).toBe(false);
    expect(w.due).toBeNull(); // nobody should pay it again
    expect(provenOf(w.record)).toEqual([]);
    expect(reportedOf(w.record)).toMatchObject([{ settledAt: w.now }]);
    await w.orders.work();
    expect(await receipts(w)).toEqual([]);
    // The proof turns up later: from the provider, or from the buyer's own wallet.
    await w.orders.prove(ORDER_ID, w.current!.hash, w.provider.invoices[0]!.preimage);
    expect(await receipts(w)).toHaveLength(1);
  });

  it('whatever the shop says, it is the shop’s word: no receipt comes of it', async () => {
    for (const status of ['confirmed', 'processing', 'completed']) {
      const w = await shopInvoice();
      w.now += 30;
      await w.shopSays(says(w, status));
      await w.orders.check();
      await w.orders.work();
      expect(shopSaysPaid(w.record), status).toBe(true);
      expect(w.due).toBeNull();
      expect(provenOf(w.record)).toEqual([]);
      expect(await typesSent(w)).toEqual(['16/1']);
    }
  });

  it('"confirmed" from before there was an invoice is not about that invoice', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(says(w, 'confirmed'));
    w.now += 30;
    await w.shopSays(request(w));
    await w.orders.check();
    await w.orders.check();
    expect(shopSaysPaid(w.record)).toBe(false);
    expect(w.due).not.toBeNull();
    // Nor is one that arrives on its own first, with the request following later.
    const x = new World();
    await x.place();
    await x.shopSays(says(x, 'confirmed'));
    await x.orders.check();
    expect(shopSaysPaid(x.record)).toBe(true);
    x.now += 30;
    await x.shopSays(request(x));
    await x.orders.check();
    expect(x.due).not.toBeNull();
  });

  it('"I’ve paid" is an ordinary message about the invoice that was on screen, and no receipt', async () => {
    const w = await shopInvoice();
    const { hash } = w.due!;
    await expect(w.orders.sayPaid(ORDER_ID, 'f'.repeat(64))).rejects.toThrow(/no such invoice/);
    // While the question was on screen, the shop asked for another amount.
    w.now += 5;
    await w.shopSays(request(w, { sats: TOTAL + 9, pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL + 9, at: w.now, preimage: '44'.repeat(32) })]] }));
    await w.orders.check();
    await w.orders.sayPaid(ORDER_ID, hash);
    expect(w.record.attempts).toMatchObject([{ hash, amountSats: TOTAL, saidPaidAt: w.now, notice: 'sent' }]);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor).toMatchObject({ kind: 14, tags: [['p', MERCHANT], ['subject', ORDER_ID]] });
    expect(rumor.content).toContain(`${TOTAL} sats, payment hash ${hash}`);
    expect(await receipts(w)).toEqual([]);
  });

  it('the proof from the buyer’s wallet is checked against that invoice', async () => {
    const w = await shopInvoice();
    const { hash, invoice } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    await expect(w.orders.prove(ORDER_ID, hash, 'lnbc1')).rejects.toThrow(/64 letters and numbers/);
    await expect(w.orders.prove(ORDER_ID, hash, '99'.repeat(32))).rejects.toThrow(/isn’t the proof for this invoice/);
    expect(await receipts(w)).toEqual([]);
    await w.orders.prove(ORDER_ID, hash, ` ${DEFAULT_PREIMAGE.toUpperCase().replace(/(.{8})/g, '$1 ')}`);
    expect((await receipts(w)).map((r) => r.tags[3])).toEqual([['payment', 'lightning', invoice, DEFAULT_PREIMAGE]]);
  });

  it('storage itself refuses a receipt without proof', async () => {
    const w = await invoiced();
    const { provenAt: _, ...a } = { ...w.due!, provenAt: 0 };
    expect(() => w.history.update(ORDER_ID, { attempts: [{ ...a, receipt: 'pending' }] })).toThrow(/without proof/);
  });

  it('a receipt is still owed after a relay failure and a restart, and then sent: the same one', async () => {
    const w = await invoiced();
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    w.pay();
    await w.orders.pollPayment(ORDER_ID);
    expect(w.current).toMatchObject({ receipt: 'pending', provenAt: w.now });
    const id = w.record.outbox.find((o) => o.what === 'receipt' && o.to === 'shop')!.wrap.id;
    w.restart();
    expect(hasWork(w.record)).toBe(true);
    await w.orders.work();
    expect(w.current!.receipt).toBe('pending');
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    await w.orders.work();
    expect(w.current!.receipt).toBe('sent');
    expect(w.relay(SHOP_INBOX[0]!).events.some((e) => e.id === id)).toBe(true);
    expect(await receipts(w)).toHaveLength(1);
  });

  it('is still owed when the phone doesn’t answer, and the phone isn’t pestered', async () => {
    const w = await invoiced();
    const { signEvent } = w.phone;
    let asked = 0;
    w.phone.signEvent = async () => { asked++; throw new Error('timeout'); };
    w.pay();
    await w.orders.pollPayment(ORDER_ID);
    expect(w.current).toMatchObject({ receipt: 'pending', preimage: w.provider.invoices[0]!.preimage });
    for (let i = 0; i < 5; i++) { w.now += 60; await w.orders.work(); }
    expect(asked).toBe(1);
    w.restart();
    w.phone.signEvent = signEvent;
    await w.orders.work();
    expect(w.current).toMatchObject({ receipt: 'sent' });
  });

  it('an invoice with too little time left to pay is not offered', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, expiry: EXPIRY_MARGIN_S })]] }));
    await w.orders.check();
    expect(w.record.problem).toMatch(/expired/);
  });

  it('a code appears only once the message that goes with it has reached the shop', async () => {
    const w = new World();
    w.publish(READ, profile([['payment_preference', 'lud16']]));
    await w.place();
    await w.shopSays(says(w, 'pending'));
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked';
    await w.orders.check();
    expect(w.current).toMatchObject({ amountSats: TOTAL });
    expect(w.due).toBeNull();
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    await w.orders.work();
    expect(w.due).not.toBeNull();
    // One that runs out before it could be told is dropped, not sent late.
    const x = new World();
    x.publish(READ, profile([['payment_preference', 'lud16']]));
    await x.place();
    await x.shopSays(says(x, 'pending'));
    for (const u of SHOP_INBOX) x.relay(u).refuses = 'blocked';
    await x.orders.check();
    x.now += 700;
    for (const u of SHOP_INBOX) x.relay(u).refuses = undefined;
    await x.orders.work();
    expect(x.record.outbox).toEqual([]);
    expect(await typesSent(x)).toEqual(['16/1']);
  });
});

describe('nobody pays twice without being asked', () => {
  it('a new amount takes the first invoice off the screen, but it is still watched', async () => {
    const w = await invoiced();
    const first = w.due!;
    w.provider.down = true; // and its provider can't say right now
    w.now += 5;
    const next = makeInvoice({ sats: TOTAL + 700, at: w.now, preimage: '44'.repeat(32) });
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', next]] }));
    await w.orders.check();
    expect(w.due).toBeNull();
    expect(w.record.attempts).toMatchObject([{ hash: first.hash, verifyUrl: first.verifyUrl }]);
    // Agreeing to the new amount doesn't show the second invoice either.
    await w.orders.acceptAmount(ORDER_ID, w.record.request!.id);
    expect(w.due).toBeNull();
    expect(inDoubt(w.record, w.now).map((a) => a.hash)).toEqual([first.hash]);
    w.restart();
    await w.orders.check();
    expect(w.due).toBeNull();
    // The first settles after all: one receipt, and no second invoice at all.
    w.provider.down = false;
    w.pay(0);
    await w.orders.work();
    expect(w.record.attempts).toMatchObject([{ hash: first.hash, provenAt: w.now, receipt: 'sent' }]);
    expect(w.record.attempts).toHaveLength(1);
    await w.orders.sayNotPaid(ORDER_ID, [first.hash]);
    expect(w.due).toBeNull();
  });

  it('the buyer says no: the second is shown, and the first is still checked, so paying both comes out', async () => {
    const w = await invoiced();
    const first = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    await w.orders.sayNotPaid(ORDER_ID, [first.hash]);
    await w.orders.acceptAmount(ORDER_ID, w.record.request!.id);
    const second = w.due!;
    expect(second).toMatchObject({ amountSats: TOTAL + 700, source: 'shop-request' });
    expect(second.hash).not.toBe(first.hash);
    w.pay(0);
    w.pay(1);
    await w.orders.work();
    expect(provenOf(w.record).map((a) => a.hash)).toEqual([first.hash, second.hash]);
    const sent = (await w.shopReads()).filter((m) => m.rumor.kind === 17).map((m) => m.rumor.tags[3]);
    expect(sent).toEqual([['payment', 'lightning', first.invoice, w.provider.invoices[0]!.preimage], ['payment', 'lightning', second.invoice, w.provider.invoices[1]!.preimage]]);
  });

  it('the buyer says no, and then the provider says yes: the second goes away until the buyer is sure', async () => {
    const w = await invoiced();
    const first = w.due!;
    w.now += 700;
    await w.orders.sayNotPaid(ORDER_ID, [first.hash]);
    const second = w.due!;
    expect(second.hash).not.toBe(first.hash);
    w.pay(0, ''); // "settled", with no proof
    await w.orders.pollPayment(ORDER_ID);
    expect(w.due).toBeNull();
    expect(inDoubt(w.record, w.now, second.hash).map((a) => a.hash)).toEqual([first.hash]);
    // Asked again with that in mind, the buyer's word stands, however often the provider repeats it.
    await w.orders.sayNotPaid(ORDER_ID, [first.hash]);
    for (let i = 0; i < 3; i++) await w.orders.pollPayment(ORDER_ID);
    expect(w.due!.hash).toBe(second.hash);
    expect(reportedOf(w.record)).toEqual([]);
    // Proof is another matter.
    w.pay(0);
    await w.orders.pollPayment(ORDER_ID);
    expect(w.due).toBeNull();
    expect(provenOf(w.record).map((a) => a.hash)).toEqual([first.hash]);
  });

  it('one that ran out needs the same word before another is fetched', async () => {
    const w = await invoiced();
    const first = w.due!;
    w.now += 700;
    await w.orders.renewInvoice(ORDER_ID);
    expect(w.due).toBeNull();
    expect(w.provider.invoices).toHaveLength(1); // not even asked for
    await w.orders.sayNotPaid(ORDER_ID, [first.hash]);
    expect(w.due!.invoice).not.toBe(first.invoice);
    expect((await typesSent(w)).filter((t) => t === '16/2')).toHaveLength(2);
    // Paid at the last second? Then there is no third.
    w.now += 700;
    w.pay();
    await w.orders.renewInvoice(ORDER_ID);
    expect(provenOf(w.record)).toHaveLength(1);
    expect(w.provider.invoices).toHaveLength(2);
  });

  it('cancelled while the payment was on its way: it is found, proven and told, not lost', async () => {
    const w = await invoiced();
    w.provider.down = true;
    await w.orders.cancel(ORDER_ID);
    expect(w.record).toMatchObject({ cancelled: 'buyer', cancelNotice: 'sent', attempts: [{ amountSats: TOTAL }] });
    expect(w.due).toBeNull();
    w.restart();
    w.provider.down = false;
    w.pay();
    await w.orders.work();
    expect(w.record.attempts).toMatchObject([{ provenAt: w.now, receipt: 'sent' }]);
    expect(w.record.cancelled).toBe('buyer');
    expect((await typesSent(w)).slice(-2)).toEqual(['16/3', '17']);
  });

  it('watching ends a day after it ran out', async () => {
    const w = await invoiced();
    const asked = () => w.requests.filter((u) => u.includes('/verify/')).length;
    w.now = w.due!.expiresAt + WATCH_S - 1;
    await w.orders.work();
    expect(asked()).toBe(1);
    w.now += 1;
    await w.orders.work();
    expect(asked()).toBe(1);
  });
});

describe('old, early, expired and crossed messages change nothing', () => {
  const placed = async () => { const w = new World(); await w.place(); w.now += 60; return w; };

  it('a shipping update doesn’t hide a cancellation, in whatever order they come', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      for (const together of [true, false]) {
        const w = await placed();
        await w.shopSays(request(w));
        await w.orders.check();
        w.now += 10;
        const messages = [says(w, 'cancelled'), shippingUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 5, status: 'processing' })];
        for (const i of order) { await w.shopSays(messages[i]!); if (!together) await w.orders.check(); }
        await w.orders.check();
        expect(w.record).toMatchObject({ cancelled: 'shop', orderStatus: 'cancelled', shippingStatus: 'processing' });
        expect(w.due).toBeNull();
        expect(progress(w.record)).toBe('Cancelled by the shop');
        // Nor does a later change of mind put an invoice back on screen.
        w.now += 20;
        await w.shopSays(says(w, 'pending'));
        await w.shopSays(request(w));
        await w.orders.check();
        expect(w.due).toBeNull();
      }
    }
  });

  it('after a restart, a relay that only has the older request doesn’t bring it back', async () => {
    const w = await placed();
    const old = await wrapFrom(request(w, { sats: 11_111, pay: [['payment', 'lightning', makeInvoice({ sats: 11_111, at: w.now, preimage: '55'.repeat(32) })]] }), w.phone.pubkey);
    w.now += 10;
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.restart();
    w.relay(MY_INBOX).events = [old];
    w.now += 10;
    await w.orders.check();
    expect(w.due!.invoice).toBe(invoice);
    expect(w.record.request!.amountSats).toBe(TOTAL);
    // The same for a status.
    const x = await placed();
    const was = await wrapFrom(says(x, 'pending'), x.phone.pubkey);
    x.now += 10;
    await x.shopSays(says(x, 'processing'));
    await x.orders.check();
    x.restart();
    x.relay(MY_INBOX).events = [was];
    await x.orders.check();
    expect(x.record.orderStatus).toBe('processing');
  });

  it('an expired request doesn’t take a good invoice away, nor one dated tomorrow', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.now += 10;
    await w.shopSays(request(w, { sats: 5, expiration: w.now - 1 }));
    await w.shopSays(request(w, { sats: 6, at: w.now + 24 * 3600 }));
    await w.shopSays(statusUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 24 * 3600, status: 'cancelled' }));
    await w.orders.check();
    expect(w.due!.invoice).toBe(invoice);
    expect(w.record).not.toHaveProperty('cancelled');
  });

  it('going back to the first amount after agreeing to another asks again', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: TOTAL + 700, expiration: w.now + 120, pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL + 700, at: w.now, expiry: 100 })]] }));
    await w.orders.check();
    await w.orders.acceptAmount(ORDER_ID, w.record.request!.id);
    expect(w.record.agreedSats).toBe(TOTAL + 700);
    w.now += 5;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '55'.repeat(32) })]] }));
    await w.orders.check();
    expect(w.record.request).toMatchObject({ amountSats: TOTAL, agreed: false });
    expect(w.due).toBeNull();
  });

  it('only a message that names this order counts as an answer to it', async () => {
    const w = new World();
    w.publish(READ, profile([['payment_preference', 'lud16']]));
    await w.place();
    w.now += 60;
    await w.shopSays(chat({ order: '', to: w.phone.pubkey, at: w.now, content: 'Hello from the shop!' }));
    await w.shopSays(chat({ order: 'another-order', to: w.phone.pubkey, at: w.now }));
    await w.shopSays({ kind: 17, created_at: w.now, content: '', tags: [['p', w.phone.pubkey], ['subject', 'order-receipt'], ['order', ORDER_ID], ['payment', 'lightning', 'x', 'y'], ['amount', '5']] });
    await w.shopSays({ ...says(w, 'pending'), tags: says(w, 'pending').tags.filter((t) => t[0] !== 'subject') });
    await w.orders.check();
    expect(w.record).not.toHaveProperty('answered');
    expect(w.record.attempts).toEqual([]);
    expect(w.provider.invoices).toEqual([]);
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
    expect(JSON.parse(saved)).toMatchObject({ orders: [{ orderId: ORDER_ID, stage: 'sending' }] }); // saved before the first send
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
    const w = await invoiced();
    const { invoice } = w.due!;
    w.restart();
    expect(w.due!.invoice).toBe(invoice);
    w.pay();
    await w.orders.work();
    expect(w.record.attempts).toMatchObject([{ provenAt: w.now, receipt: 'sent' }]);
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
    w.now += MAX_RATE_AGE_S + 1;
    w.refreshed = { USD: 50_000 };
    expect(await w.orders.place(w.form(), agreed, w.cartLines)).toMatchObject({ state: 'changed' });
    w.now += MAX_RATE_AGE_S + 1;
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

describe('delivery this TV can’t price or promise', () => {
  const limits: [string, string[][], RegExp][] = [
    ['a weight limit', [['weight-max', '2', 'kg']], /weight limit/], ['a size limit', [['dim-max', '10x10x10', 'cm']], /size limit/],
    ['a price by weight', [['price-weight', '100', 'SATS', 'kg']], /depends on the weight/], ['by size', [['price-volume', '1', 'SATS', 'l']], /on the size/], ['by distance', [['price-distance', '1', 'SATS', 'km']], /on the distance/],
    ['one region', [['region', 'GB-SCT']], /Only for GB-SCT/],
  ];
  it('goes out as a question: the order says so, and nothing is paid before the shop’s own figure', async () => {
    for (const [name, tags, why] of limits) {
      const w = new World();
      // Even a shop that takes payment straight to its lightning address.
      w.publish(READ, profile([['payment_preference', 'lud16']]), shippingEvent([['country', 'GB'], ...tags]));
      const c = await w.checkUp();
      expect(c.options[0]!.unsure.join(), name).toMatch(why);
      expect(await w.draft()).toMatchObject({ quote: true, totalSats: TOTAL });
      expect((await w.place()).state).toBe('placed');
      expect((await w.shopReads())[0]!.rumor.content).toBe(`${ASK_FOR_TOTAL}\n\nBlue if you have it`);
      expect(w.record).toMatchObject({ quote: true, pays: 'shop-request' });
      w.now += 60;
      await w.shopSays(says(w, 'pending'));
      await w.orders.check();
      await w.orders.renewInvoice(ORDER_ID);
      expect(w.requests).toEqual([]);
      w.now += 5;
      await w.shopSays(request(w, { sats: TOTAL + 900 }));
      await w.orders.check();
      expect(w.record.request).toMatchObject({ amountSats: TOTAL + 900, agreed: false });
      expect(w.due).toBeNull();
      await w.orders.acceptAmount(ORDER_ID, w.record.request!.id);
      expect(w.due).toMatchObject({ amountSats: TOTAL + 900 });
    }
  });
  it('a shipping option that gets a limit after the review goes back to the buyer', async () => {
    const w = new World(), agreed = await w.draft();
    w.publish(READ, shippingEvent([['country', 'GB'], ['weight-max', '1', 'kg']]));
    expect((await w.orders.place(w.form(), agreed, w.cartLines)).state).toBe('changed');
    expect(w.phone.calls).toEqual([]);
  });
});

describe('a listing that doesn’t say whether it is posted or digital', () => {
  const unsaid = (w: World, ...drop: string[]) => { const ev = without(listing(), 'type', ...drop); w.publish(READ, ev); w.cartLines = w.linesFor(ev); };
  it('is digital, as the spec says, if it names no way to ship', async () => {
    const w = new World();
    unsaid(w, 'shipping_option');
    expect(await w.checkUp()).toMatchObject({ unstated: [], blockers: [], lines: [{ format: 'digital' }] });
  });
  it('is asked about if it does, before any address: and the answer decides what is sent', async () => {
    const w = new World();
    unsaid(w);
    expect(await w.checkUp()).toMatchObject({ unstated: [MUG], blockers: [] });
    await expect(w.draft()).rejects.toThrow(/whether it has to be posted/);
    const emailOnly = w.form({ posted: false, shipping: null, note: '', delivery: { ...emptyDelivery(), email: 'buyer@example.com' } });
    expect((await w.place(emailOnly)).state).toBe('placed');
    expect((await w.shopReads())[0]!.rumor.tags.slice(4)).toEqual([['amount', '21000'], ['item', MUG, '1'], ['email', 'buyer@example.com']]);
    const x = new World();
    unsaid(x);
    expect((await x.place(x.form({ posted: true }))).state).toBe('placed');
    expect((await x.shopReads())[0]!.rumor.tags.map((t) => t[0])).toEqual(expect.arrayContaining(['shipping', 'address']));
  });
  it('is not held up by shipping that can’t be used, unless it has to be posted', async () => {
    const w = new World();
    unsaid(w);
    w.drop(30406);
    expect((await w.checkUp()).blockers).toEqual([]);
    await expect(w.draft(w.form({ posted: true }))).rejects.toThrow(/no way to post/);
    expect((await w.draft(w.form({ posted: false }))).physical).toBe(false);
  });
});

describe('a marketplace’s website is offered only when the shop itself can’t take the order', () => {
  it('no inbox, ecash, no shipping: yes. Relays that don’t answer, or things sold out: no', async () => {
    const cant = async (change: (w: World) => void) => { const w = new World(); change(w); const c = await w.checkUp(); return [c.shopCant, c.blockers.length > 0]; };
    expect(await cant(() => {})).toEqual([false, false]);
    expect(await cant((w) => w.drop(10050))).toEqual([true, true]);
    expect(await cant((w) => w.publish(READ, profile([['payment_preference', 'ecash']])))).toEqual([true, true]);
    expect(await cant((w) => w.drop(30406))).toEqual([true, true]);
    expect(await cant((w) => { for (const u of READ) w.relay(u).down = true; })).toEqual([false, true]);
    expect(await cant((w) => w.publish(READ, signed(MERCHANT_SK, 5, [['a', MUG]], '', NOW)))).toEqual([false, true]);
  });
});

describe('cancelling', () => {
  it('tells the shop, to the spec, and stops everything else', async () => {
    const w = await invoiced();
    await w.orders.cancel(ORDER_ID);
    const { rumor } = (await w.shopReads()).at(-1)!;
    expect(rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-info'], ['type', '3'], ['order', ORDER_ID], ['status', 'cancelled']]);
    expect(w.record).toMatchObject({ cancelled: 'buyer', cancelNotice: 'sent' });
    expect(w.due).toBeNull();
    w.now += 5;
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.due).toBeNull();
  });
  it('is refused once paid, even if that is only found out now', async () => {
    const w = await invoiced();
    w.pay();
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/has been paid/);
    expect(w.record.attempts).toMatchObject([{ provenAt: w.now, receipt: 'sent' }]);
    expect(w.record).not.toHaveProperty('cancelled');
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
    expect(w.orders.conversation(ORDER_ID)).toMatchObject([{ type: 'shipping', tracking: 'TRK1' }]);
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
    expect(w.due).not.toBeNull();
  });
  it('says so when the buyer’s own relays can’t be reached', async () => {
    const w = new World();
    await w.place();
    w.relay(MY_INBOX).down = true;
    expect(await w.orders.check()).toMatch(/your own inbox relays/);
  });
  it('a phone that says no is asked again, then left in peace; the rest is still read', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w));
    const { nip44Decrypt } = w.phone, shopWrap = w.relay(MY_INBOX).events.at(-1)!;
    let asked = 0;
    w.phone.nip44Decrypt = async (peer, text) => { if (text === shopWrap.content) { asked++; throw new Error('rejected'); } return nip44Decrypt(peer, text); };
    expect(await w.orders.check()).toMatch(/wouldn’t open/);
    for (let i = 0; i < 5; i++) await w.orders.check();
    expect(asked).toBe(3);
    w.phone.nip44Decrypt = nip44Decrypt;
    w.restart();
    await w.orders.check();
    expect(w.due).not.toBeNull();
  });
  it('gets through a busy inbox in steps, and a chatty shop doesn’t fill the memory', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w)); // the oldest of them all
    for (let i = 0; i < MAX_PER_SHOP + 10; i++) await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 1 + i, content: `${i}` }));
    w.now += 400;
    let rounds = 0;
    while (/more messages in your inbox/.test(await w.orders.check())) rounds++;
    expect(rounds).toBe(Math.ceil((MAX_PER_SHOP + 12) / MAX_OPENED) - 1);
    expect(w.orders.conversation(ORDER_ID)).toHaveLength(MAX_PER_SHOP);
    w.phone.calls.length = 0;
    await w.orders.check();
    expect(w.phone.calls.filter((c) => c === 'nip44Decrypt')).toEqual([]); // nothing is opened twice
  }, 20_000);
});

describe('two people, one TV', () => {
  it('nobody reads, sends or changes another’s order, and nothing about it is different afterwards', async () => {
    const w = await invoiced();
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: 'Dear buyer' }));
    await w.orders.check();
    const owner = w.phone, { hash } = w.due!;
    expect(w.orders.conversation(ORDER_ID).some((m) => m.note === 'Dear buyer')).toBe(true);
    const before = w.disk.get('orders');
    for (const r of w.relays.values()) { r.received = []; r.asked = []; }
    w.requests.length = 0;
    const o = w.orders;
    const tries: [string, () => unknown][] = [
      ['cancel', () => o.cancel(ORDER_ID)], ['sayPaid', () => o.sayPaid(ORDER_ID, hash)], ['prove', () => o.prove(ORDER_ID, hash, w.provider.invoices[0]!.preimage)],
      ['sayNotPaid', () => o.sayNotPaid(ORDER_ID, [hash])], ['renew', () => o.renewInvoice(ORDER_ID)], ['accept', () => o.acceptAmount(ORDER_ID, 'x')], ['decline', () => o.declineAmount(ORDER_ID, 'x')],
      ['poll', () => o.pollPayment(ORDER_ID)], ['say', () => o.say(ORDER_ID, 'Hi')], ['read', () => o.conversation(ORDER_ID)],
    ];
    for (const who of ['nobody', 'somebody else'] as const) {
      w.signedIn = who !== 'nobody';
      w.phone = fakeSigner();
      o.forget();
      for (const [name, go] of tries) await expect((async () => go())(), `${who}: ${name}`).rejects.toThrow(who === 'nobody' ? /Sign in/ : /another Nostr account/);
      await o.work();
      await o.work(ORDER_ID);
      await o.check();
      expect(w.phone.calls).toEqual([]);
      expect(w.requests).toEqual([]);
      for (const r of w.relays.values()) { expect(r.received).toEqual([]); expect(r.asked).toEqual([]); }
      expect(w.disk.get('orders')).toBe(before);
      expect(ordersOf(w.history.records, who === 'nobody' ? '' : w.phone.pubkey, '0'.repeat(64))).toEqual([]);
    }
    // Back again: theirs as they left it, read afresh.
    w.signedIn = true;
    w.phone = owner;
    expect(ordersOf(w.history.records, owner.pubkey, '0'.repeat(64))).toHaveLength(1);
    expect(o.conversation(ORDER_ID)).toEqual([]);
    expect(w.due).toMatchObject({ hash });
  });

  it('signing out half-way through stops it there', async () => {
    const w = await invoiced();
    const { signEvent } = w.phone;
    // The phone answers, and by then somebody else is signed in.
    w.phone.signEvent = async (t) => { const s = await signEvent(t); w.signedIn = false; return s; };
    const before = w.disk.get('orders');
    await expect(w.orders.say(ORDER_ID, 'Hi')).rejects.toThrow(/Sign in/);
    expect(w.disk.get('orders')).toBe(before);
    const x = new World();
    const sign = x.phone.signEvent;
    x.phone.signEvent = async (t) => { const s = await sign(t); x.signedIn = false; return s; };
    expect(await x.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/signed out/) });
    expect(x.history.records).toEqual([]);
    for (const r of x.relays.values()) expect(r.received).toEqual([]);
  });

  it('what one of them skipped in their inbox is kept apart from the other’s', async () => {
    const w = new World();
    await w.place();
    await w.orders.check();
    expect([...w.disk.keys()].filter((k) => k.startsWith('skip:'))).toEqual([`skip:${w.phone.pubkey}`]);
  });
});

describe('one cart, one order', () => {
  /** Checkout as the app does it: the order id comes from the cart on disk. */
  const checkout = (w: World, cart: Cart) => {
    const lines = cart.forMerchant(MERCHANT), orderId = w.orders.intend(MERCHANT, lines);
    return { orderId, go: async () => { const form = w.form({ orderId }), c = await w.orders.checkUp(MERCHANT, lines); return w.orders.place(form, w.orders.draft(form, c, w.rates, w.phone.pubkey), lines); } };
  };
  const cartOn = (w: World) => new Cart({ load: () => JSON.parse(w.disk.get('cart') ?? '[]'), save: (l) => { w.disk.set('cart', JSON.stringify(l)); } });
  const filled = (w: World) => { const cart = cartOn(w); cart.add(parseProduct(listing(), NOW)!); return cart; };
  const orders = async (w: World) => new Set((await w.shopReads()).filter((m) => m.rumor.tags.some((t) => t[0] === 'type' && t[1] === '1')).map((m) => m.rumor.id)).size;

  it('a power cut after the order was sent and before the cart was emptied: the cart can’t be ordered again', async () => {
    const w = new World();
    expect((await checkout(w, filled(w)).go()).state).toBe('placed');
    // …and here the TV goes off, so nothing empties the cart.
    w.restart();
    w.dispatcher.goLive(true);
    const cart = cartOn(w);
    expect(cart.count).toBe(1);
    expect(w.history.spent(cart.revision(MERCHANT))).toBe(true); // what the app empties it by at start-up
    expect(await checkout(w, cart).go()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/already been placed/) });
    expect(await orders(w)).toBe(1);
    // Wanting the same thing again is fine: that is a new cart.
    cart.clearMerchant(MERCHANT);
    cart.add(parseProduct(listing(), NOW)!);
    expect((await checkout(w, cart).go()).state).toBe('placed');
    expect(await orders(w)).toBe(2);
  });

  it('opening checkout again, or after a restart, goes on with the same order id; changing the cart starts another', () => {
    const w = new World(), cart = filled(w);
    const { orderId } = checkout(w, cart);
    expect(checkout(w, cart).orderId).toBe(orderId);
    w.restart();
    const later = cartOn(w);
    expect(checkout(w, later).orderId).toBe(orderId);
    later.setQuantity(MUG, 2);
    expect(checkout(w, later).orderId).not.toBe(orderId);
  });

  it('the order and the used-up intent are one write', async () => {
    const w = new World(), c = checkout(w, filled(w));
    const seen: Saved[] = [], set = w.disk.set.bind(w.disk);
    w.disk.set = (k, v) => { if (k === 'orders') seen.push(JSON.parse(v) as Saved); return set(k, v); };
    await c.go();
    for (const s of seen) expect(s.orders.length + s.intents.length).toBe(1);
  });

  it('a practice order doesn’t use up the cart', async () => {
    const w = new World(), cart = filled(w);
    w.dispatcher.goDryRun();
    expect((await checkout(w, cart).go()).state).toBe('practice');
    w.dispatcher.goLive(true);
    expect((await checkout(w, cart).go()).state).toBe('placed');
  });

  it('a second window can’t order or write at all', async () => {
    const w = new World();
    w.alone = false;
    const before = w.disk.get('orders');
    expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/another window/) });
    w.orders.intend(MERCHANT, w.cartLines);
    expect(w.disk.get('orders')).toBe(before);
    w.alone = true;
    await w.place();
    w.alone = false;
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/another window/);
    expect(w.record).not.toHaveProperty('cancelled');
    // Who is first is up to the browser.
    const queue: string[] = [];
    const locks = { request: async (name: string, _o: object, cb: (l: object | null) => unknown) => { const free = !queue.includes(name); if (free) queue.push(name); await cb(free ? {} : null); } } as unknown as LockManager;
    const [a, b, c] = [new OnlyWindow(), new OnlyWindow(), new OnlyWindow()];
    expect([await a.claim(locks), await b.claim(locks), await c.claim(null)]).toEqual([true, false, false]);
    expect([a.held, b.held, c.held]).toEqual([true, false, false]);
  });
});

describe('order records', () => {
  it('from before payment attempts were kept become practice: nothing to send, nothing to pay', () => {
    const old = [{ orderId: 'o', merchant: MERCHANT, buyer: 'b', market: 'conduit', createdAt: 1, totalSats: 5, lines: [], mode: 'live', invoice: 'lnbc1', paid: true, receiptSent: true }, { junk: 1 }, null];
    const h = new OrderHistory({ load: () => old, save: () => {} });
    expect(h.records).toEqual([{ orderId: 'o', merchant: MERCHANT, buyer: 'b', createdAt: 1, totalSats: 5, lines: [], mode: 'dry-run', stage: 'sending', pays: 'shop-request', outbox: [], attempts: [] }]);
    expect(hasWork(h.records[0]!)).toBe(false);
    expect(progress(h.records[0]!)).toBe('Not sent');
    expect(new OrderHistory({ load: () => ({ v: 2, orders: [{ orderId: 'x' }, 3], intents: 'no' }), save: () => {} }).records).toEqual([]);
  });

  it('make room for new ones only by dropping what is finished', async () => {
    const w = new World();
    await w.place();
    const base = w.record;
    const h = new OrderHistory(undefined, () => w.now);
    const add = (n: string, over: Partial<OrderRecord>) => h.add({ ...base, outbox: [], orderId: n, cartRev: n, ...over });
    add('waiting', {});
    add('delivered', { shippingStatus: 'delivered' });
    add('cancelled but might still be paid', { cancelled: 'buyer', attempts: [{ hash: 'h', source: 'shop-request', invoice: 'i', amountSats: 1, offeredAt: w.now, expiresAt: w.now + 60, payee: 'p' }] });
    for (let i = 0; i < MAX_RECORDS + 5; i++) add(`practice ${i}`, { mode: 'dry-run' });
    expect(h.records).toHaveLength(MAX_RECORDS);
    expect(h.records.slice(-2).map((r) => r.orderId)).toEqual(['cancelled but might still be paid', 'waiting']);
    expect(isFinished({ ...base, outbox: [] }, w.now + 91 * 24 * 3600)).toBe(true);
  });
});

