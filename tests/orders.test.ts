/** An order from checkout to receipt, against a market in memory (helpers/world). */
import { describe, expect, it, vi } from 'vitest';
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { canCancel, claimStands, deliveryOf, hasWork, KEEP_TRYING_S, ownSay, retrying, stoppedRetrying, UNCONFIRMED, localHistoryStore, MAX_PRACTICE, OrderHistory, ordersOf, progress, provenOf, stepOf, unresolvedOf, type OrderRecord, type Saved } from '../src/lib/market/history';
import { SHOW_S, WATCH_S } from '../src/lib/market/orders';
import { Cart } from '../src/lib/market/cart';
import { parseProduct } from '../src/lib/market/parse';
import { MAX_OPENED, MAX_PER_SHOP, WRAP_BACKDATE_S } from '../src/lib/market/updates';
import { EXPIRY_MARGIN_S } from '../src/lib/pay/bolt11';
import { emptyDelivery, MAX_RATE_AGE_S } from '../src/lib/market/order';
import { createRumor, giftWrap, unwrap } from '../src/lib/nostr/giftwrap';
import { makeMailbox } from '../src/lib/nostr/mailbox';
import { LocalNet } from './helpers/servers';
import { MERCHANT, MERCHANT_SK, fakeSigner, signed } from './helpers/fakes';
import { DEFAULT_PREIMAGE, makeInvoice, nodeId, sha256 } from './helpers/invoice';
import { chat, paymentRequest, shippingUpdate, statusUpdate, wrapFrom } from './helpers/shop';
import { DIRECTORY, MARKET, MUG, MY_INBOX, MY_SECOND, NOW, ORDER_ID, READ, SHIP, SHOP_INBOX, World, inboxList, listing, profile, shippingEvent, without } from './helpers/world';

const TOTAL = 21_000 + 500 + 2_000, OTHER_BUYER = 'e'.repeat(64);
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
/** From now on the shop's relays clearly refuse the next message given to them, every time; everything else they take. */
const holdNext = (w: World) => {
  const put = w.mailbox.put;
  let held = '';
  w.mailbox.put = async (relays, wrap, ready) => {
    held ||= wrap.id;
    return wrap.id === held ? { accepted: [], refused: relays.map((url) => ({ url, reason: 'blocked: not this one' })) } : put(relays, wrap, ready);
  };
};
/** What the shop got, in the order it got it: "unpaid", "cancel", "receipt", or a chat's first words. */
const shopGot = async (w: World) => (await w.shopReads()).map((m) => {
  const type = m.rumor.tags.find((t) => t[0] === 'type')?.[1];
  if (m.rumor.kind === 16 && type === '3') return 'cancel';
  if (m.rumor.kind === 17) return 'receipt';
  if (m.rumor.kind === 14 && /I haven’t paid/.test(m.rumor.content)) return 'unpaid';
  return m.rumor.kind === 14 ? m.rumor.content.slice(0, 20) : `${m.rumor.kind}${type ? `/${type}` : ''}`;
});
/** The buyer's own copies in the buyer's inbox, opened with the buyer's key (not the phone, so nothing is counted). */
const mineGot = async (w: World) => {
  const me = fakeSigner(w.buyerSk), rumors = await Promise.all(w.relay(MY_INBOX).events.filter((e) => e.kind === 1059).map((e) => unwrap(e, me).catch(() => null)));
  return rumors.filter((r) => r?.pubkey === w.phone.pubkey).map((r) => r!);
};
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
    const h = new OrderHistory().open({ held: true });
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
      await w.orders.retry(ORDER_ID);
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

  it('looks the app up at the relay the shop names, exactly as written', async () => {
    const HINT = 'wss://hint.example/inbox/?tenant=shop', w = new World();
    w.relays.set(HINT, { events: [], asked: [], received: [] });
    w.publish(READ, signed(MERCHANT_SK, 31989, [['d', '30402'], ['a', `31990:${HANDLER}:app`, HINT, 'web']], '', NOW));
    w.publish([HINT], signed(HANDLER_SK, 31990, [['d', 'app'], ['k', '30402'], ['web', 'https://app.example.com/listing/<bech32>', 'naddr']], '{"name":"The shop’s app"}', NOW));
    expect((await w.checkUp()).route).toMatchObject({ kind: 'app' });
    expect(w.relays.get(HINT)!.asked.length).toBeGreaterThan(0);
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
    await w.orders.retry(ORDER_ID);
    expect(w.due).toBeNull();
    expect(w.requests.filter((u) => u.includes('/cb'))).toEqual([]);
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 5, content: 'On it!' }));
    await w.orders.check();
    expect(w.due).toMatchObject({ amountSats: TOTAL, verifyUrl: 'https://pay.provider.example/verify/0', provider: { host: 'wallet.example', description: 'Mug shop' }, payee: nodeId() });
    expect(await typesSent(w)).toEqual(['16/1', '16/2']);
    const [, told] = await w.shopReads();
    expect(told!.rumor.tags).toEqual([['p', MERCHANT], ['subject', 'order-payment'], ['type', '2'], ['order', ORDER_ID], ['amount', String(TOTAL)], ['payment', 'lightning', w.due!.invoice], ['expiration', String(w.due!.expiresAt)]]);
    // Nothing about the order reaches the provider.
    for (const u of w.requests) expect(decodeURIComponent(u)).not.toMatch(new RegExp(`${ORDER_ID}|comment|mug|${w.phone.pubkey}`));
  });

  it('lud16 with the setting on "straight-away": an invoice as soon as the inbox has been read', async () => {
    const w = new World();
    prefer(w, 'lud16');
    w.lud16Payment = 'straight-away';
    w.restart();
    w.dispatcher.goLive(true);
    await w.place();
    expect(w.provider.invoices).toEqual([]);
    await w.orders.check();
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
    expect(w.due).toMatchObject({ amountSats: TOTAL, expiresAt: w.now + 3600 });
    expect(w.due!.verifyUrl).toBeUndefined();
  });

  it('for another amount needs a yes, showing old and new', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: TOTAL + 700 }));
    await w.orders.check();
    expect(w.due).toBeNull();
    expect(w.record).toMatchObject({ totalSats: TOTAL, request: { amountSats: TOTAL + 700 } });
    expect(w.step).toBe('new-price');
    const { id } = w.record.request!;
    await expect(w.orders.answerPrice(ORDER_ID, 'f'.repeat(64), 'agreed')).rejects.toThrow(/another request/);
    await w.orders.answerPrice(ORDER_ID, id, 'agreed');
    expect(w.due).toMatchObject({ amountSats: TOTAL + 700 });
    await w.orders.check(); // and it stays accepted
    expect(w.record.request!.answer).toBe('agreed');
  });

  it('turned down stays turned down, and the next one is considered', async () => {
    const w = await placed();
    await w.shopSays(request(w, { sats: 99_999 }));
    await w.orders.check();
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'declined');
    await w.orders.check();
    expect([w.step, w.record.request!.answer, w.record.attempts]).toEqual(['declined', 'declined', []]);
    // Pressing yes afterwards, on a dialog left open, doesn't undo it.
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'agreed');
    expect([w.step, w.record.agreedSats]).toEqual(['declined', undefined]);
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
    expect(w.due).toMatchObject({ amountSats: TOTAL });
  });

  it('that runs out before its invoice does: not shown any more, but not over either', async () => {
    const w = await placed(), { now } = w;
    await w.shopSays(request(w, { expiration: now + 60 }));
    await w.orders.check();
    expect(w.due).toMatchObject({ requestId: w.record.request!.id, expiresAt: now + 3600 });
    expect(w.record.request!.expiresAt).toBe(now + 60);
    w.now += 60;
    expect(w.step).toBe('superseded');
    // A wallet that has scanned it can still pay it, so "not paid" isn't an answer yet.
    await expect(w.orders.sayNotPaid(ORDER_ID, w.current!.hash)).rejects.toThrow(/can still be paid/);
    w.now = now + 3600;
    expect(w.step).toBe('ran-out');
    const x = await placed();
    await x.shopSays(request(x, { expiration: x.now - 1 }));
    await x.orders.check();
    expect(x.record).not.toHaveProperty('request'); // expired before it was read: as if it never came
    expect(x.record).not.toHaveProperty('answered');
    // Asking for another is a general message about this order, to the shop only.
    await x.orders.say(ORDER_ID, 'A new invoice, please');
    expect((await x.shopReads()).at(-1)!.rumor).toMatchObject({ kind: 14, content: 'A new invoice, please', tags: [['p', MERCHANT], ['subject', ORDER_ID]] });
  });

  it.each<[string, (w: World) => Parameters<typeof request>[1]]>([
    ['another invoice', (w) => ({ pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '33'.repeat(32) })]] })],
    ['a lightning address', () => ({ pay: [['payment', 'lightning', 'till@wallet.example']] })],
    ['something other than Lightning', () => ({ pay: [['payment', 'bitcoin', 'bc1qexample']] })],
    ['the same invoice, for less time', (w) => ({ pay: [['payment', 'lightning', w.current!.invoice]], expiration: w.now + 40 })],
  ])('a newer request for the same amount takes the old code away: it now names %s', async (name, terms) => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { hash } = w.due!;
    w.now += 5;
    await w.shopSays(request(w, terms(w)));
    expect(await w.orders.check()).toBe('');
    const same = name.startsWith('the same');
    expect(w.step).toBe(same ? 'pay' : 'superseded');
    w.now += 40;
    await w.orders.check();
    expect(w.step).toBe('superseded');
    // Nothing else is offered, or fetched, until the first is done with.
    expect(w.record.attempts.map((a) => a.hash)).toEqual([hash]);
    expect(w.provider.invoices).toEqual([]);
  });

  it('a request sent twice, naming the same invoice, changes nothing', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', invoice]] }));
    await w.orders.check();
    expect(w.due!.invoice).toBe(invoice);
    expect(w.record.attempts).toHaveLength(1);
  });

  it('another amount with the same invoice: that code doesn’t come back once the new amount is agreed', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { sats: TOTAL + 5, pay: [['payment', 'lightning', invoice]] }));
    await w.orders.check();
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'agreed');
    expect(w.step).toBe('superseded');
  });

  it('a request takes away the invoice from the shop’s address too, and one the shop wasn’t told of yet is never sent', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(request(w));
    await w.orders.check();
    expect([w.step, w.record.attempts.length]).toEqual(['superseded', 1]);

    const x = new World();
    x.publish(READ, profile([['payment_preference', 'lud16']]));
    await x.place();
    await x.shopSays(says(x, 'pending'));
    for (const u of SHOP_INBOX) x.relay(u).refuses = 'blocked';
    await x.orders.check();
    expect(x.step).toBe('telling');
    x.now += 5;
    const wanted = makeInvoice({ sats: TOTAL, at: x.now, preimage: '35'.repeat(32) });
    await x.shopSays(request(x, { pay: [['payment', 'lightning', wanted]] }));
    await x.orders.check();
    for (const u of SHOP_INBOX) x.relay(u).refuses = undefined;
    await x.orders.work();
    expect(x.record.outbox).toEqual([]);
    expect(await typesSent(x)).toEqual(['16/1']);
    expect(x.record.attempts).toMatchObject([{ notPaid: true }, { invoice: wanted }]);
    expect(x.due!.invoice).toBe(wanted); // the first was never shown, so there is nothing to ask about it
  });

  it('a newer request waits until the first invoice is done with', async () => {
    const w = await placed();
    await w.shopSays(request(w));
    await w.orders.check();
    const { invoice } = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '33'.repeat(32) })]] }));
    await w.orders.check();
    expect(w.step).toBe('superseded');
    await expect(w.orders.sayNotPaid(ORDER_ID, w.current!.hash)).rejects.toThrow(/can still be paid/);
    w.now += 3596; // the first has run out
    await w.orders.check();
    expect(w.step).toBe('ran-out');
    const last = makeInvoice({ sats: TOTAL, at: w.now, preimage: '34'.repeat(32) });
    await w.shopSays(request(w, { pay: [['payment', 'lightning', last]] }));
    await w.orders.check();
    // The first may have been paid in its last second, so the buyer is asked before a new one shows.
    expect(w.record.attempts.map((a) => a.invoice)).toEqual([invoice]);
    await expect(w.orders.sayNotPaid(ORDER_ID, sha256('00'.repeat(32)))).rejects.toThrow(/no such invoice/); // an answer about something else
    expect(w.step).toBe('ran-out');
    await w.orders.sayNotPaid(ORDER_ID, w.current!.hash);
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
    expect(w.step).toBe('reported');
    expect(unresolvedOf(w.record)).toMatchObject([{ settledAt: w.now }]);
    await w.orders.work();
    expect(await receipts(w)).toEqual([]);
    // The proof turns up later: from the provider, or from the buyer's own wallet.
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage);
    expect(await receipts(w)).toHaveLength(1);
  });

  it('whatever the shop says, it is the shop’s word: no receipt comes of it', async () => {
    for (const status of ['confirmed', 'processing', 'completed']) {
      const w = await shopInvoice();
      w.now += 30;
      await w.shopSays(says(w, status));
      await w.orders.check();
      await w.orders.work();
      expect(w.step, status).toBe(status === 'completed' ? 'completed' : 'moved-on');
      expect(progress(w.record)).not.toMatch(/^Paid/);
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
    expect(w.due).not.toBeNull();
    // Nor is one that arrives on its own first, with the request following later.
    const x = new World();
    await x.place();
    await x.shopSays(says(x, 'confirmed'));
    await x.orders.check();
    expect(x.step).toBe('moved-on');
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
    await expect(w.orders.prove(ORDER_ID, 'lnbc1')).rejects.toThrow(/64 letters and numbers/);
    await expect(w.orders.prove(ORDER_ID, '99'.repeat(32))).rejects.toThrow(/isn’t the proof for this order’s invoice/);
    expect(await receipts(w)).toEqual([]);
    await w.orders.prove(ORDER_ID, ` ${DEFAULT_PREIMAGE.toUpperCase().replace(/(.{8})/g, '$1 ')}`);
    expect((await receipts(w)).map((r) => r.tags[3])).toEqual([['payment', 'lightning', invoice, DEFAULT_PREIMAGE]]);
  });

  describe('"I didn’t pay it" after "I’ve paid"', () => {
    const texts = async (w: World) => (await w.shopReads()).filter((m) => m.rumor.kind === 14).map((m) => m.rumor.content);
    it('not delivered yet: that message isn’t sent any more, and the shop is told in case a relay had it', async () => {
      const w = await shopInvoice(), { hash } = w.due!;
      for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
      await w.orders.sayPaid(ORDER_ID, hash);
      expect(w.record.outbox.map((o) => o.what)).toContain('paid');
      w.now += 4000;
      for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
      await w.orders.sayNotPaid(ORDER_ID, hash);
      expect(w.record.outbox).toEqual([]);
      expect(w.record.attempts).toMatchObject([{ notPaid: true }]);
      expect(w.record.attempts[0]).not.toHaveProperty('notice');
      await w.orders.work();
      expect(await texts(w)).toEqual([expect.stringContaining(`I haven’t paid the invoice with payment hash ${hash}`)]);
    });
    it.each([['delivered', true], ['perhaps delivered', false]])('%s, and the phone says no to the correction: "I’ve paid" is taken back all the same, and no other invoice comes before the correction', async (_name, delivered) => {
      const w = await shopInvoice(), { hash } = w.due!, { signEvent } = w.phone;
      if (!delivered) for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
      await w.orders.sayPaid(ORDER_ID, hash);
      w.now += 4000;
      for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
      w.phone.signEvent = async () => { throw new Error('denied'); };
      expect(await w.orders.sayNotPaid(ORDER_ID, hash)).toMatch(/Your phone said no.*still has to hear that you didn’t pay/);
      expect(w.record.attempts).toMatchObject([{ notPaid: true, correction: 'pending' }]);
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).not.toContain('paid');
      expect(hasWork(w.record)).toBe(true);
      // The shop asks again meanwhile.
      w.now += 5;
      await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '44'.repeat(32) })]] }));
      await w.orders.check();
      expect(w.record.attempts).toHaveLength(1);
      w.restart();
      await w.orders.work(); // still no
      w.phone.signEvent = signEvent;
      w.restart();
      await w.orders.work();
      expect(await texts(w)).toEqual([...(delivered ? [expect.stringContaining('I’ve paid')] : []), expect.stringContaining(`I haven’t paid the invoice with payment hash ${hash}`)]);
      expect(w.record.attempts[0]).toMatchObject({ correction: 'sent' });
      await w.orders.check();
      expect([w.record.attempts.length, w.step]).toEqual([2, 'pay']);
    });
    it('while the provider is asked once more, "I’ve paid" is already taken back, also through a restart', async () => {
      const w = await invoiced(), { hash, expiresAt } = w.due!;
      for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
      await w.orders.sayPaid(ORDER_ID, hash);
      expect(w.record.outbox.map((o) => o.what)).toContain('paid');
      w.now = expiresAt + 1;
      let during = '';
      const push = w.requests.push.bind(w.requests);
      w.requests.push = (...urls: string[]) => { if (urls.some((u) => u.includes('/verify/'))) during ||= w.disk.get('orders')!; return push(...urls); };
      await w.orders.sayNotPaid(ORDER_ID, hash);
      expect(during).not.toBe('');
      w.disk.set('orders', during); // the power went while the provider was asked
      w.restart();
      for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
      await w.orders.work();
      expect(await texts(w)).toEqual([expect.stringContaining('I haven’t paid')]);
    });
    it('cut off while the provider is asked: after a restart it is asked again before the shop is told anything', async () => {
      const w = await invoiced(), { hash, expiresAt } = w.due!;
      await w.orders.sayPaid(ORDER_ID, hash);
      w.now = expiresAt + 1;
      let during = '';
      const push = w.requests.push.bind(w.requests);
      w.requests.push = (...urls: string[]) => { if (urls.some((u) => u.includes('/verify/'))) during ||= w.disk.get('orders')!; return push(...urls); };
      for (const u of SHOP_INBOX) w.relay(u).refuses = 'error: try later';
      await w.orders.sayNotPaid(ORDER_ID, hash);
      w.disk.set('orders', during); // the power went while the provider was asked
      w.restart();
      expect(w.record.attempts[0]).toMatchObject({ correction: 'pending', verifying: true });
      w.pay(0, ''); // and the provider now says it was paid
      for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
      await w.orders.work();
      expect(await texts(w)).toEqual([expect.stringContaining('I’ve paid')]);
      expect(w.record.attempts[0]).toMatchObject({ correction: 'pending', reopened: true }); // held for the buyer's answer, not sent
      expect(w.record.attempts[0]).not.toHaveProperty('verifying');
    });
    it('a proof after that drops the correction that hasn’t gone yet', async () => {
      const w = await invoiced(), { hash, expiresAt } = w.due!;
      await w.orders.sayPaid(ORDER_ID, hash);
      w.now = expiresAt + 1;
      for (const u of SHOP_INBOX) w.relay(u).refuses = 'error: try later';
      await w.orders.sayNotPaid(ORDER_ID, hash);
      expect(w.record.outbox.map((o) => o.what)).toContain('unpaid');
      await w.orders.prove(ORDER_ID, '21'.repeat(32));
      expect(w.record.outbox.map((o) => o.what)).not.toContain('unpaid');
      expect(w.record.attempts[0]).not.toHaveProperty('correction');
      for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
      await w.orders.work();
      expect(await texts(w)).toEqual([expect.stringContaining('I’ve paid')]);
      expect(await receipts(w)).toHaveLength(1);
    });
    it('never put in an envelope: there is nothing to put right', async () => {
      const w = await shopInvoice(), { hash } = w.due!, { signEvent } = w.phone;
      w.phone.signEvent = async () => { throw new Error('denied'); };
      await expect(w.orders.sayPaid(ORDER_ID, hash)).rejects.toThrow();
      w.phone.signEvent = signEvent;
      w.now += 4000;
      await w.orders.sayNotPaid(ORDER_ID, hash);
      await w.orders.work();
      expect(await texts(w)).toEqual([]);
    });
  });

  it('the proof still counts after "I didn’t pay it", and once the shop has moved on', async () => {
    const w = await shopInvoice(), { hash } = w.due!;
    w.now += 4000;
    await w.shopSays(says(w, 'processing'));
    await w.orders.check();
    expect(w.step).toBe('moved-on');
    await w.orders.sayNotPaid(ORDER_ID, hash);
    expect(w.current).toMatchObject({ notPaid: true });
    await w.orders.prove(ORDER_ID, DEFAULT_PREIMAGE);
    expect(w.step).toBe('paid');
    expect(await receipts(w)).toHaveLength(1);
  });

  it('an invoice too long for a code is not offered, and says why', async () => {
    for (const [filler, step] of [[2700, 'pay'], [3300, 'stuck'], [4500, 'stuck']] as const) {
      const w = new World();
      await w.place();
      await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, filler })]] }));
      await w.orders.check();
      expect([w.step, w.record.problem], String(filler)).toEqual([step, step === 'pay' ? undefined : 'The invoice can’t be used. It is too long to show as a QR code.']);
    }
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
    expect(w.step).toBe('telling');
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    await w.orders.work();
    expect(w.due).not.toBeNull();
    // One that runs out before it could be told is dropped, not sent late. It was never shown, so nobody is asked about it.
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
    expect(x.record.attempts).toMatchObject([{ notPaid: true }]);
    expect(await typesSent(x)).toEqual(['16/1']);
  });
});

describe('one unresolved invoice at a time', () => {
  const invoices = async (w: World) => (await typesSent(w)).filter((t) => t === '16/2').length;

  it('a new amount takes the code off the screen, and nothing replaces it until the first is done with', async () => {
    const w = await invoiced(), first = w.due!;
    w.provider.down = true; // its provider can't say right now
    w.now += 5;
    const next = makeInvoice({ sats: TOTAL + 700, at: w.now, preimage: '44'.repeat(32) });
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', next]] }));
    await w.orders.check();
    // The newest request is kept, though the order is still about the first invoice.
    expect(w.record.request).toMatchObject({ amountSats: TOTAL + 700, lightning: next });
    expect(w.step).toBe('superseded');
    // Agreeing doesn't show the second, nor does a restart, and the first can still be paid.
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'agreed');
    w.restart();
    await w.orders.check();
    expect(w.step).toBe('superseded');
    await expect(w.orders.sayNotPaid(ORDER_ID, first.hash)).rejects.toThrow(/can still be paid/);
    expect(w.record.attempts).toEqual([first]);
    // Run out, and not paid: the buyer says so, and only then comes the second.
    w.now = first.expiresAt;
    await w.orders.check();
    expect(w.step).toBe('ran-out');
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    expect(w.due).toMatchObject({ invoice: next, amountSats: TOTAL + 700 });
    expect(w.record.attempts).toMatchObject([{ hash: first.hash, notPaid: true }, { invoice: next }]);
  });

  it('time alone never ends it: not a day, not a hundred, whether or not anybody still asks the provider', async () => {
    const w = await invoiced(), first = w.due!;
    for (const days of [1, 2, 30, 100, 400]) {
      w.now = first.expiresAt + days * 24 * 3600;
      await w.orders.work();
      await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: sha256(`${days}`) })]] }));
      await w.orders.check();
      expect([w.step, w.record.attempts.length], `${days} days`).toEqual(['ran-out', 1]);
      w.restart();
    }
    // Even then the buyer's word goes on with the shop's newest request.
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    expect(w.due!.offeredAt).toBe(w.now);
  });

  it('paid after all: one receipt, and no second invoice ever', async () => {
    const w = await invoiced(), first = w.due!;
    w.now += 700;
    await w.orders.check();
    expect(w.provider.invoices).toHaveLength(1); // a second isn't even asked for
    w.pay();
    await w.orders.sayNotPaid(ORDER_ID, first.hash); // in the very moment the buyer says otherwise
    expect([w.step, w.record.attempts.length, w.provider.invoices.length]).toEqual(['paid', 1, 1]);
    await w.orders.check();
    await w.orders.work();
    expect(w.record.attempts).toMatchObject([{ provenAt: w.now, receipt: 'sent' }]);
  });

  it('both paid all the same: both are found, each with its receipt, and it isn’t called "Paid"', async () => {
    const w = await invoiced(), first = w.due!;
    w.now += 700;
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    const second = w.due!;
    expect(second.hash).not.toBe(first.hash);
    expect(await invoices(w)).toBe(2);
    w.pay(0);
    w.pay(1);
    await w.orders.work();
    expect(provenOf(w.record).map((a) => a.hash)).toEqual([first.hash, second.hash]);
    const sent = (await w.shopReads()).filter((m) => m.rumor.kind === 17).map((m) => m.rumor.tags[3]);
    expect(sent).toEqual([['payment', 'lightning', first.invoice, w.provider.invoices[0]!.preimage], ['payment', 'lightning', second.invoice, w.provider.invoices[1]!.preimage]]);
    expect(w.step).toBe('paid-other');
  });

  it('the buyer says no, and then the provider says yes: the second goes away until the buyer is sure', async () => {
    const w = await invoiced(), first = w.due!;
    w.now += 700;
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    const second = w.due!;
    w.pay(0, ''); // "settled", with no proof
    await w.orders.pollPayment(ORDER_ID);
    expect(w.step).toBe('reported');
    expect(unresolvedOf(w.record)[0]!.hash).toBe(first.hash);
    // Asked again with that in mind, the buyer's word stands, however often the provider repeats it.
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    for (let i = 0; i < 3; i++) await w.orders.pollPayment(ORDER_ID);
    expect(w.due!.hash).toBe(second.hash);
    // Proof is another matter.
    w.pay(0);
    await w.orders.pollPayment(ORDER_ID);
    expect(w.due).toBeNull();
    expect(provenOf(w.record).map((a) => a.hash)).toEqual([first.hash]);
  });

  it('the provider says it only as the buyer says no: asked once more', async () => {
    const w = await invoiced(), { hash } = w.due!;
    w.now += 700;
    w.pay(0, '');
    await expect(w.orders.sayNotPaid(ORDER_ID, hash)).rejects.toThrow(/just said that it was paid/);
    expect(w.step).toBe('reported');
    await w.orders.sayNotPaid(ORDER_ID, hash);
    expect(w.due!.hash).not.toBe(hash);
  });

  it('after "I’ve paid": the shop isn’t told otherwise when the provider says it is paid after all', async () => {
    const w = await invoiced(), { hash } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    w.now += 700;
    w.pay(0, '');
    await expect(w.orders.sayNotPaid(ORDER_ID, hash)).rejects.toThrow(/just said that it was paid/);
    expect(w.record.attempts[0]).toMatchObject({ correction: 'pending', reopened: true }); // held for the buyer's answer, not sent
    await w.orders.work();
    expect((await w.shopReads()).filter((m) => m.rumor.kind === 14).map((m) => m.rumor.content)).toEqual([expect.stringContaining('I’ve paid')]);
  });

  it('an invoice belongs to one order for good: reused for another, or for this one, it is refused', async () => {
    const w = new World(), other = '7c1f2f0e-0000-4000-8000-000000000002';
    await w.place();
    w.now += 60;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now })]] }));
    await w.orders.check();
    expect(w.record.attempts).toHaveLength(1);
    // Another invoice with the same hash is the same thing to a wallet.
    w.now = w.current!.expiresAt;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, expiry: 7200 })]] }));
    await w.orders.sayNotPaid(ORDER_ID, w.current!.hash);
    expect([w.step, w.record.attempts.length]).toEqual(['stuck', 1]);
    // Nor for the next order, once this one is over (one is open at a time).
    await w.orders.cancel(ORDER_ID);
    w.cartLines = w.linesFor(listing());
    expect((await w.place(w.form({ orderId: other }))).state).toBe('placed');
    w.now += 60;
    await w.shopSays(request(w, { order: other, pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now })]] }));
    await w.orders.check();
    expect(w.history.get(other)).toMatchObject({ attempts: [], problem: expect.stringMatching(/used before/) });
    // Nor will storage take it, or let go of one, or change one.
    const a = w.record.attempts[0]!, no = /belongs to one order/;
    expect(() => w.history.update(other, { attempts: [a] })).toThrow(no);
    for (const attempts of [[], [{ ...a, hash: 'ab' }], [{ ...a, amountSats: 1 }], [{ ...a, expiresAt: 1 }], [a, a], [a, { ...a, hash: 'cd' }, { ...a, hash: 'cd' }]]) expect(() => w.history.update(ORDER_ID, { attempts })).toThrow(no);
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
    expect(progress(w.record)).toBe('Cancelled, but paid');
    expect((await typesSent(w)).slice(-2)).toEqual(['16/3', '17']);
  });

  it('asking the provider ends a day after it ran out, and changes nothing by ending', async () => {
    const w = await invoiced();
    const asked = () => w.requests.filter((u) => u.includes('/verify/')).length;
    w.now = w.due!.expiresAt + WATCH_S - 1;
    await w.orders.work();
    expect(asked()).toBe(1);
    w.now += 1;
    await w.orders.work();
    expect(asked()).toBe(1);
    expect(w.step).toBe('ran-out');
    // The buyer's answer is still worth one question.
    w.pay();
    await w.orders.sayNotPaid(ORDER_ID, w.current!.hash);
    expect(w.step).toBe('paid');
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
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'agreed');
    expect(w.record.agreedSats).toBe(TOTAL + 700);
    w.now += 5;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '55'.repeat(32) })]] }));
    await w.orders.check();
    expect(w.record.request).toMatchObject({ amountSats: TOTAL });
    expect(w.record.request).not.toHaveProperty('answer');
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
    w.mailbox.put = async (relays, wrap) => { await put(relays, wrap); return { accepted: [], refused: relays.map((url) => ({ url, reason: 'publish timed out', unclear: true as const })) }; };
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

  it('while an order with a shop is being placed, no other is, whatever cart or number it comes from', async () => {
    const w = new World(), agreed = await w.draft(), changes: string[] = [];
    w.deps.onChange = () => { changes.push(w.orders.underWay(MERCHANT, w.phone.pubkey)); };
    const { signEvent } = w.phone;
    let approve = () => {};
    w.phone.signEvent = async (t) => { await new Promise<void>((r) => { approve = r; }); return signEvent(t); };
    const first = w.orders.place(w.form(), agreed, w.cartLines);
    expect(changes).toEqual([ORDER_ID]);
    expect(w.orders.underWay(MERCHANT, OTHER_BUYER)).toBe('');
    const form = w.form({ orderId: 'second' });
    expect(await w.orders.place(form, await w.draft(form), w.cartLines.map((l) => ({ ...l, rev: 'changed' })))).toMatchObject({ state: 'refused', reason: expect.stringMatching(/already being placed/) });
    // Somebody else, signed in meanwhile, isn't told what this one is doing.
    expect(await w.orders.place(form, { ...(await w.draft(form)), buyer: OTHER_BUYER }, w.cartLines)).toEqual({ state: 'refused', reason: 'Try again in a moment.' });
    w.phone.signEvent = signEvent;
    await vi.waitFor(() => { approve(); expect(w.history.records).toHaveLength(1); });
    expect((await first).state).toBe('placed');
    expect(w.orders.underWay(MERCHANT, w.phone.pubkey)).toBe('');
    expect(changes.at(-1)).toBe('');
    expect(await only(w)).toBe(1);
    // A refusal ends it too.
    const x = new World(), terms = await x.draft();
    x.phone.signEvent = async () => { throw new Error('denied'); };
    expect((await x.orders.place(x.form(), terms, x.cartLines)).state).toBe('refused');
    expect(x.orders.underWay(MERCHANT, x.phone.pubkey)).toBe('');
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
    expect(await w.show()).toBe('code'); // read first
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
  it('a marketplace that doesn’t answer: refused, however many others do, as only it may know what changed', async () => {
    const news: ((w: World) => void)[] = [
      () => {},
      (w) => w.publish([MARKET], signed(MERCHANT_SK, 30402, listing().tags.map((t) => (t[0] === 'price' ? ['price', '22000', 'SATS'] : t)), '', NOW)),
      (w) => w.publish([MARKET], signed(MERCHANT_SK, 5, [['a', MUG]], '', NOW)),
      (w) => { for (const u of READ) if (u !== MARKET) w.relay(u).events = w.relay(u).events.filter((e) => e.kind !== 30402); }, // listed nowhere else
    ];
    for (const change of news) {
      expect(await changedAfterReview((w) => { change(w); w.relay(MARKET).down = true; })).toMatchObject({ state: 'refused', reason: expect.stringMatching(/Couldn’t read the shop’s listing.*Try again/) });
      const w = new World();
      change(w);
      w.relay(MARKET).down = true;
      expect(await w.checkUp()).toMatchObject({ shopCant: false, lines: [], changes: [], blockers: { length: 1 } });
      // It goes away as soon as the marketplace answers again.
      w.relay(MARKET).down = false;
      expect((await w.checkUp()).blockers.join()).not.toMatch(/Couldn’t read/);
    }
    // The others don't count like that: half of them is enough.
    const w = new World();
    for (const u of READ) if (u !== MARKET) w.relay(u).down = true;
    expect((await w.checkUp()).blockers).toEqual([]);
  });
  it('the same for what delivery costs, should the marketplace go away in the middle', async () => {
    const w = new World(), { ask } = w.mailbox;
    w.publish([MARKET], shippingEvent(undefined, ['9000', 'SATS']));
    w.mailbox.ask = async (relays, filters, must) => { w.relay(MARKET).down = filters.some((f) => f.kinds?.includes(30406)); return ask(relays, filters, must); };
    expect(await w.checkUp()).toMatchObject({ shopCant: false, blockers: [expect.stringMatching(/Couldn’t read the shop’s shipping options/)] });
  });
  it('a newer version that only the catalogue got to see is not passed over', async () => {
    const w = new World(), { check } = w;
    const dearer = signed(MERCHANT_SK, 30402, listing().tags.map((t) => (t[0] === 'price' ? ['price', '22000', 'SATS'] : t)), '', NOW);
    w.deps.check = async (a) => ({ product: parseProduct(dearer, NOW), sure: (await check(a)).sure });
    expect((await w.checkUp()).blockers).toEqual([expect.stringMatching(/Couldn’t read the shop’s listing/)]);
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

describe('no order without a known total', () => {
  const cases: [string, string[][], RegExp][] = [
    ['a weight limit', [['weight-max', '2', 'kg']], /weight or size limit/], ['a size limit', [['dim-max', '10x10x10', 'cm']], /weight or size limit/],
    ['a price by weight', [['price-weight', '100', 'SATS', 'kg']], /depends on the weight/], ['by size', [['price-volume', '1', 'SATS', 'l']], /depends on the weight, size/], ['by distance', [['price-distance', '1', 'SATS', 'km']], /or distance/],
    ['one region', [['region', 'GB-SCT']], /only part of a country/], ['pickup from nowhere', [['service', 'Pickup']], /where to pick things up/], ['pickup with only a map square', [['service', 'pickup'], ['g', 'gcpvj0']], /where to pick things up/],
    ['no country', [['country']], /where it delivers/], ['no service', [['service']], /where it delivers, or how/], ['a service nobody knows', [['service', 'drone']], /where it delivers, or how/],
    ['no name', [['title']], /no name/], ['a blank name', [['title', ' ']], /no name/], ['an empty price', [['price', '', 'SATS']], /price can’t be read/], ['a price that isn’t plain', [['price', '0x10', 'SATS']], /price can’t be read/],
    ['a price in words', [['price', 'free', 'SATS']], /lists no/], ['out of date', [['expiration', String(NOW)]], /lists no/],
  ];
  it('a shipping option this TV can’t price or promise isn’t offered, and nothing can be sent', async () => {
    for (const [name, tags, why] of cases) {
      const w = new World(), own = new Set(tags.map((t) => t[0]));
      const ev = signed(MERCHANT_SK, 30406, [...shippingEvent().tags.filter((t) => !own.has(t[0])), ...tags.filter((t) => t.length > 1)], '', NOW);
      w.publish(READ, ev);
      const c = await w.checkUp();
      expect([c.options, c.shopCant], name).toEqual([[], true]);
      await refused(w, why);
      // The same if it only comes out when placing.
      const x = new World(), agreed = await x.draft();
      x.publish(READ, ev);
      expect((await x.orders.place(x.form(), agreed, x.cartLines)).state, name).toBe('refused');
      expect(x.phone.calls).toEqual([]);
    }
  });
  it('an extra cost counts as nothing only if it was left out', async () => {
    const extra = (...v: string[]) => signed(MERCHANT_SK, 30402, [...without(listing(), 'shipping_option').tags, ['shipping_option', SHIP, ...v]], '', NOW);
    for (const [v, sats] of [[[], 0], [[''], 0], [['0'], 0], [['12.5'], 13]] as [string[], number][]) {
      const w = new World();
      w.publish(READ, extra(...v));
      expect((await w.draft()).shippingSats, v.join()).toBe(2000 + sats);
    }
    for (const v of ['500 sats', 'free', '-5', 'NaN', '1e999', ' ']) {
      const w = new World();
      w.publish(READ, extra(v));
      await refused(w, /extra cost for one of these things can’t be read/);
      // The same through a collection.
      const x = new World(), all = `30405:${MERCHANT}:all`;
      x.publish(READ, signed(MERCHANT_SK, 30402, [...without(listing(), 'shipping_option').tags, ['shipping_option', all, v]], '', NOW), signed(MERCHANT_SK, 30405, [['d', 'all'], ['title', 'All'], ['shipping_option', SHIP]], '', NOW));
      await refused(x, /extra cost for one of these things can’t be read/);
    }
    const w = new World();
    w.publish(READ, signed(MERCHANT_SK, 30402, [...without(listing(), 'price').tags, ['price', '', 'SATS']], '', NOW));
    await refused(w, /can’t read the price/);
  });
  it('a shipping option or collection that was taken back, has run out or wasn’t read to the end doesn’t count', async () => {
    const all = `30405:${MERCHANT}:all`, collection = (tags: string[][] = []) => signed(MERCHANT_SK, 30405, [['d', 'all'], ['title', 'All'], ['shipping_option', SHIP], ...tags], '', NOW - 1000);
    const through = signed(MERCHANT_SK, 30402, [...without(listing(), 'shipping_option').tags, ['shipping_option', all]], '', NOW);
    const gone = (tag: string[], at = NOW - 500) => signed(MERCHANT_SK, 5, [tag], '', at);
    const viaCollection = () => { const w = new World(); w.publish(READ, through, collection()); return w; };
    expect((await viaCollection().checkUp()).blockers).toEqual([]);
    for (const w of [new World(), viaCollection()]) {
      w.publish([READ[0]!], gone(['a', SHIP]));
      await refused(w, /lists no/);
    }
    for (const tag of [['a', all], ['e', collection().id]]) { const w = viaCollection(); w.publish([READ[0]!], tag[0] === 'e' ? gone(['e', w.relay(READ[0]!).events.find((e) => e.kind === 30405)!.id]) : gone(tag)); await refused(w, /lists no/); }
    const ended = viaCollection();
    ended.publish(READ, collection([['expiration', String(NOW - 1)]]));
    await refused(ended, /lists no/);
    // A deletion that names only the option's event, among many newer ones.
    const byId = new World();
    byId.publish([READ[0]!], gone(['e', shippingEvent().id], NOW - 900), ...Array.from({ length: 600 }, (_, i) => gone(['e', 'f'.repeat(63) + (i % 10)], NOW - 100 + i)));
    await refused(byId, /lists no/);
    // Deleted and then listed again counts; somebody else's deletion doesn't.
    const back = new World();
    back.publish(READ, gone(['a', SHIP], NOW - 2000), signed(generateSecretKey(), 5, [['a', SHIP]], '', NOW));
    expect((await back.checkUp()).blockers).toEqual([]);
    const cut = new World(), ask = cut.mailbox.ask;
    cut.mailbox.ask = async (relays, filters, must) => ({ ...(await ask(relays, filters, must)), cut: filters[0]!.kinds![0] === 30406 });
    await refused(cut, /Couldn’t read the shop’s shipping options/);
  });
  it('an option, or the collection that names it, that runs out while the phone is asked isn’t ordered', async () => {
    const all = `30405:${MERCHANT}:all`, soon = ['expiration', String(NOW + 30)];
    const through = signed(MERCHANT_SK, 30402, [...without(listing(), 'shipping_option').tags, ['shipping_option', all]], '', NOW);
    for (const setup of [
      (w: World) => w.publish(READ, shippingEvent([['country', 'GB', 'DE'], soon])),
      (w: World) => { w.publish(READ, through, signed(MERCHANT_SK, 30405, [['d', 'all'], ['title', 'All'], ['shipping_option', SHIP], soon], '', NOW - 1000)); w.cartLines = w.linesFor(through); },
    ]) {
      const w = new World(), { signEvent } = w.phone;
      setup(w);
      w.phone.signEvent = async (t) => { w.now += 60; return signEvent(t); };
      expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/just run out at the shop.*Nothing was sent/) });
      expect(w.history.records).toEqual([]);
      for (const r of w.relays.values()) expect(r.received).toEqual([]);
    }
  });

  it('another option that can be priced is still offered', async () => {
    const w = new World(), air = `30406:${MERCHANT}:air`, ev = signed(MERCHANT_SK, 30402, [...listing().tags, ['shipping_option', air]], '', NOW);
    w.publish(READ, ev, signed(MERCHANT_SK, 30406, [['d', 'air'], ['title', 'Air'], ['price', '9', 'SATS'], ['country', 'GB'], ['service', 'express'], ['weight-max', '1', 'kg']], '', NOW));
    w.cartLines = w.linesFor(ev);
    const c = await w.checkUp();
    expect([c.blockers, c.options.map((o) => o.coord)]).toEqual([[], [SHIP]]);
    await expect(w.draft(w.form({ shipping: air }))).rejects.toThrow();
  });
  it('pickup with a place is an option like any other, and says where', async () => {
    const w = new World();
    w.publish(READ, signed(MERCHANT_SK, 30406, [['d', 'post'], ['title', 'Pickup'], ['price', '0', 'SATS'], ['country', 'GB'], ['service', 'pickup'], ['location', 'Stall 4, Testville']], '', NOW));
    expect((await w.checkUp()).options).toMatchObject([{ service: 'pickup', place: 'Stall 4, Testville' }]);
    expect((await w.place()).state).toBe('placed');
  });
  it('pickup says the place and its town together, and an address with its town is enough', async () => {
    for (const [tags, at] of [
      [[['location', 'Stall 4'], ['pickup-city', 'Testville']], 'Stall 4, Testville'],
      [[['pickup-address', '1 Test Street'], ['pickup-city', 'Testville']], '1 Test Street, Testville'],
      [[['location', 'Stall 4, Testville'], ['pickup-city', 'Testville']], 'Stall 4, Testville'],
      [[['location', 'Stall 4, testville '], ['pickup-city', 'Testville']], 'Stall 4, testville'],
      [[['pickup-address', '12 York Road'], ['pickup-city', 'York']], '12 York Road, York'],
    ] as const) {
      const w = new World();
      w.publish(READ, signed(MERCHANT_SK, 30406, [['d', 'post'], ['title', 'Pickup'], ['price', '0', 'SATS'], ['country', 'GB'], ['service', 'pickup'], ...tags.map((t) => [...t])], '', NOW));
      const c = await w.checkUp();
      expect(c.options.map((o) => o.pickupAt), at).toEqual([at]);
      expect((await w.place()).state, at).toBe('placed');
    }
    const w = new World();
    w.publish(READ, signed(MERCHANT_SK, 30406, [['d', 'post'], ['title', 'Pickup'], ['price', '0', 'SATS'], ['country', 'GB'], ['service', 'pickup'], ['pickup-city', 'Testville']], '', NOW));
    expect((await w.checkUp()).options).toEqual([]);
  });
  it('a country the option may or may not cover is a no; a country’s name this TV knows counts as its code', async () => {
    const w = new World();
    w.publish(READ, shippingEvent([['country', 'FR', 'Ruritania']]));
    await expect(w.draft()).rejects.toThrow(/doesn’t say clearly whether it delivers to GB/);
    for (const whole of ['United Kingdom', 'UK', 'GB', 'GBR']) {
      const x = new World();
      x.publish(READ, shippingEvent([['country', whole]]));
      await expect(x.draft(), whole).resolves.toMatchObject({ shipping: { coord: SHIP } });
    }
  });
  it('any region tag leaves an option unclear, an empty first value too: Cardiff against ["region", "", "GB-SCT"]', async () => {
    for (const region of [['region', '', 'GB-SCT'], ['region', 'GB-SCT'], ['region']]) {
      const w = new World(), form = w.form({ delivery: { ...w.form().delivery, city: 'Cardiff', postcode: 'CF10 1AA' } });
      w.publish(READ, shippingEvent([['country', 'GB'], region]));
      expect((await w.checkUp()).options, region.join()).toEqual([]);
      await expect(w.place(form), region.join()).rejects.toThrow();
      for (const r of w.relays.values()) expect(r.received, region.join()).toEqual([]);
    }
  });
  it('a part of a country isn’t proof of the whole: Scotland doesn’t cover an address in Cardiff, nor Great Britain one in Belfast', async () => {
    for (const [part, city, postcode] of [['Scotland', 'Cardiff', 'CF10 1AA'], ['England', 'Cardiff', 'CF10 1AA'], ['Wales', 'Belfast', 'BT1 1AA'], ['Northern Ireland', 'Cardiff', 'CF10 1AA'], ['Great Britain', 'Belfast', 'BT1 1AA'], ['Britain', 'Belfast', 'BT1 1AA']] as const) {
      const w = new World(), form = w.form({ delivery: { ...w.form().delivery, city, postcode } });
      w.publish(READ, shippingEvent([['country', part]]));
      await expect(w.draft(form), part).rejects.toThrow(/doesn’t say clearly whether it delivers to GB/);
      await expect(w.place(form), part).rejects.toThrow(/doesn’t say clearly/);
      for (const r of w.relays.values()) expect(r.received, part).toEqual([]);
    }
  });
});

describe('a listing that doesn’t say whether it is posted or digital', () => {
  const unsaid = (w: World, ...drop: string[]) => { const ev = without(listing(), 'type', ...drop); w.publish(READ, ev); w.cartLines = w.linesFor(ev); };
  it('is digital, as the spec says, if it names no way to ship', async () => {
    const w = new World();
    unsaid(w, 'shipping_option');
    expect(await w.checkUp()).toMatchObject({ unstated: '', blockers: [], lines: [{ format: 'digital' }] });
  });
  it('is asked about if it does, before any address: and the answer decides what is sent', async () => {
    const w = new World();
    unsaid(w);
    expect(await w.checkUp()).toMatchObject({ unstated: MUG, blockers: [] });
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
  const two = (w: World, secondSays: boolean) => {
    const pen = secondSays ? listing([], 'pen') : without(listing([], 'pen'), 'type'), mug = without(listing(), 'type');
    w.publish(READ, mug, pen);
    w.cartLines = w.linesFor(mug, pen);
  };
  it('two of them in one cart can’t be ordered together', async () => {
    const w = new World();
    two(w, false);
    const c = await w.checkUp();
    expect([c.blockers.length, c.shopCant]).toEqual([1, true]);
    await refused(w, /Ordering them one at a time works/, w.form({ posted: true }));
  });
  it('the answer decides which shipping options cover the whole cart', async () => {
    const w = new World(), only = `30406:${MERCHANT}:only-pens`;
    const mug = without(listing(), 'type'), pen = signed(MERCHANT_SK, 30402, [...listing([], 'pen').tags.filter((t) => t[0] !== 'shipping_option'), ['shipping_option', only]], '', NOW);
    w.publish(READ, mug, pen, signed(MERCHANT_SK, 30406, [['d', 'only-pens'], ['title', 'Pen post'], ['price', '7', 'SATS'], ['country', 'GB'], ['service', 'standard']], '', NOW));
    w.cartLines = w.linesFor(mug, pen);
    expect((await w.checkUp()).blockers).toEqual([]);
    await expect(w.draft(w.form({ posted: true, shipping: only }))).rejects.toThrow(/no way to post/);
    expect((await w.draft(w.form({ posted: false, shipping: only }))).shippingSats).toBe(7);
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
  it.each(['down', 'refused'] as const)('of an order that never got to the shop (%s): neither it nor a cancellation is sent, and a new order goes alone', async (how) => {
    const w = new World();
    for (const u of SHOP_INBOX) if (how === 'down') w.relay(u).down = true; else w.relay(u).refuses = 'blocked: not now';
    await w.place();
    expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, !!o.tried])).toEqual([['order', false]]);
    expect(await w.orders.cancel(ORDER_ID)).toBe('');
    expect([w.step, w.record.cancelNotice, w.record.outbox.filter((o) => o.to === 'shop')]).toEqual(['cancelled', undefined, []]);
    expect(ownSay(w.record, 'cancel')?.text).toMatch(/^Cancelled on this TV\. The order never reached the shop/);
    for (const u of SHOP_INBOX) w.relay(u).down = w.relay(u).refuses = undefined;
    w.restart();
    await w.orders.work();
    expect(await typesSent(w)).toEqual([]);
    // The replacement is the only order the shop ever gets.
    const next = 'order-two';
    const form = w.form({ orderId: next });
    w.dispatcher.goLive(true);
    expect(await w.orders.place(form, await w.draft(form), w.cartLines.map((l) => ({ ...l, rev: 'again' })))).toMatchObject({ state: 'placed' });
    w.restart();
    await w.orders.work();
    const got = await w.shopReads();
    expect(got.map((m) => [m.rumor.kind, m.rumor.tags.find((t) => t[0] === 'order')?.[1]])).toEqual([[16, next]]);
  });
  it('of an order that may have got to the shop (no answer in time): the cancellation goes, and the order itself no more', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
    await w.place();
    expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, !!o.tried])).toEqual([['order', true]]);
    await w.orders.cancel(ORDER_ID);
    expect(w.record.cancelNotice).toBe('pending');
    for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
    w.restart();
    await w.orders.work();
    expect([await typesSent(w), w.record.cancelNotice, w.record.outbox]).toEqual([['16/3'], 'sent', []]);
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
    expect(await w.orders.check()).toMatch(/didn’t answer\. If you removed Sofa from your signer, pair again\./);
    w.phone.nip44Decrypt = nip44Decrypt;
    expect(await w.orders.check()).toBe('');
    expect(w.due).not.toBeNull();
  });
  it('what was in an envelope runs out with the envelope, also once it has been opened', async () => {
    const w = new World();
    await w.place();
    const once = generateSecretKey(), seal = signed(MERCHANT_SK, 13, [], encrypt(JSON.stringify(createRumor(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: 'Today only' }), MERCHANT)), getConversationKey(MERCHANT_SK, w.phone.pubkey)), w.now);
    w.relay(MY_INBOX).events.push(signed(once, 1059, [['p', w.phone.pubkey], ['expiration', String(w.now + 60)]], encrypt(JSON.stringify(seal), getConversationKey(once, w.phone.pubkey)), w.now));
    await w.orders.check();
    expect(w.orders.conversation(ORDER_ID)).toMatchObject([{ note: 'Today only', expiresAt: w.now + 60 }]);
    w.now += 60;
    expect(w.orders.conversation(ORDER_ID)).toEqual([]);
  });
  it('an order too old to be followed is still read when the buyer asks about it', async () => {
    const w = new World();
    await w.place();
    w.now += 100 * 24 * 3600;
    await w.shopSays(request(w));
    await w.orders.check();
    expect(w.record).not.toHaveProperty('answered');
    await w.orders.check(ORDER_ID);
    expect(w.due).toMatchObject({ amountSats: TOTAL });
  });
  it('says so when the buyer’s own relays can’t be reached', async () => {
    const w = new World();
    await w.place();
    w.relay(MY_INBOX).down = true;
    expect(await w.orders.check()).toMatch(/no full answer from my-inbox\.example\. .*remove it from your message relays/);
  });
  it('a phone that won’t open a message is only asked when the buyer checks; until it has, no code shows', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(request(w));
    const { nip44Decrypt } = w.phone, shopWrap = w.relay(MY_INBOX).events.at(-1)!;
    let asked = 0;
    w.phone.nip44Decrypt = async (peer, text) => { if (text === shopWrap.content) { asked++; throw new Error('rejected'); } return nip44Decrypt(peer, text); };
    expect(await w.orders.check()).toMatch(/wouldn’t open/);
    for (let i = 0; i < 5; i++) expect(await w.orders.check()).toMatch(/wouldn’t open/);
    expect(asked).toBe(6); // once for each press
    expect(await w.show()).toMatch(/wouldn’t open/);
    expect(w.record.attempts).toEqual([]);
    // It isn't in the way of the rest.
    await w.shopSays(says(w, 'processing'));
    await w.orders.check();
    expect(w.record.orderStatus).toBe('processing');
    expect(w.record.request).toBeUndefined();
    w.phone.nip44Decrypt = nip44Decrypt;
    expect(await w.orders.check()).toBe('');
    expect(w.record.request).toBeDefined();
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

describe('an old message among many newer ones', () => {
  it('is noted down before room is made, also if that only works the second time', async () => {
    for (const full of [false, true]) {
      const w = new World();
      await w.place();
      await w.shopSays(request(w));
      const { nip44Decrypt } = w.phone, last = w.relay(MY_INBOX).events.at(-1)!;
      for (let i = 0; i < MAX_PER_SHOP + 10; i++) await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now + 1 + i }));
      w.now += 400;
      // Opened last of all, when there is no room left.
      w.phone.nip44Decrypt = async (peer, text) => { if (text === last.content) throw new Error('denied'); return nip44Decrypt(peer, text); };
      for (let i = 0; i < 6; i++) await w.orders.check();
      expect(w.orders.conversation(ORDER_ID)).toHaveLength(MAX_PER_SHOP);
      w.phone.nip44Decrypt = nip44Decrypt;
      w.storageFull = full;
      await w.orders.check();
      w.storageFull = false;
      if (full) { expect(w.record.request).toBeUndefined(); await w.orders.check(); }
      expect(w.due).not.toBeNull();
    }
  }, 90_000);
});

describe('what the buyer confirmed', () => {
  it('is what is sent, or nothing is', async () => {
    const w = new World(), agreed = await w.draft();
    for (const form of [w.form({ delivery: { ...w.form().delivery, email: 'other@mail.example' } }), w.form({ note: 'Red after all' })]) {
      expect(await w.orders.place(form, agreed, w.cartLines)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/aren’t the ones you confirmed.*Nothing was sent/) });
    }
    expect(w.phone.calls.filter((c) => c !== 'sign:22242')).toEqual([]);
    expect(w.history.records).toEqual([]);
  });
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
      ['cancel', () => o.cancel(ORDER_ID)], ['sayPaid', () => o.sayPaid(ORDER_ID, hash)], ['prove', () => o.prove(ORDER_ID, w.provider.invoices[0]!.preimage)],
      ['sayNotPaid', () => o.sayNotPaid(ORDER_ID, hash)], ['retry', () => o.retry(ORDER_ID)], ['accept', () => o.answerPrice(ORDER_ID, 'x', 'agreed')], ['decline', () => o.answerPrice(ORDER_ID, 'x', 'declined')],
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
    await o.check();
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

describe('one open order at a time', () => {
  const OTHER = '7c1f2f0e-0000-4000-8000-000000000002';
  const second = async (w: World) => { w.cartLines = w.linesFor(listing()); return w.place(w.form({ orderId: OTHER })); };
  const atShop = (w: World) => w.relay(SHOP_INBOX[0]!).received.length;

  it('while one is open, the order code refuses another and sends nothing; cancelled, completed or received, it is closed', async () => {
    for (const close of ['cancelled', 'completed', 'received'] as const) {
      const w = new World();
      expect((await w.place()).state).toBe('placed');
      const sent = atShop(w);
      expect(await second(w)).toEqual({ state: 'refused', reason: expect.stringMatching(/^Finish your current order first/) });
      expect([w.history.get(OTHER), atShop(w), w.orders.openOrder(w.phone.pubkey)]).toEqual([undefined, sent, ORDER_ID]);
      w.now += 60;
      if (close === 'received') {
        expect(await w.orders.received(ORDER_ID)).toMatch(/has sent/); // not before it is on its way
        await w.shopSays(shippingUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, status: 'shipped' }));
        await w.orders.check();
        expect(await w.orders.received(ORDER_ID)).toBe('');
        expect([atShop(w), progress(w.record, w.now)]).toEqual([sent, 'Received']); // the buyer's word, kept here, sent nowhere
      } else {
        await w.shopSays(says(w, close));
        await w.orders.check();
      }
      expect(w.orders.openOrder(w.phone.pubkey)).toBe('');
      expect((await second(w)).state).toBe('placed');
      expect(w.orders.openOrder(w.phone.pubkey)).toBe(OTHER);
    }
  });

  it('a paid order closed on this TV: nothing is sent, the TV can order again, and no later message reopens payment', async () => {
    const w = await invoiced();
    expect(await w.orders.closeHere(ORDER_ID)).toMatch(/can’t be cancelled/); // while it can be cancelled, that is the way
    const { hash } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    expect(w.step).toBe('reported');
    const sent = atShop(w), invoices = w.provider.invoices.length;
    expect(await w.orders.closeHere(ORDER_ID)).toBe('');
    expect([atShop(w), progress(w.record, w.now), w.orders.openOrder(w.phone.pubkey)]).toEqual([sent, 'Closed on this TV', '']);
    // The shop asks again, at the agreed amount and at another, and writes: shown at the next check, and no more.
    for (const sats of [TOTAL, TOTAL + 50]) {
      w.now += 60;
      await w.shopSays(request(w, { sats, pay: [['payment', 'lightning', makeInvoice({ sats, at: w.now })]] }));
      await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: `Still there? ${sats}` }));
      expect(await w.orders.check()).toBe('');
      expect(w.orders.conversation(ORDER_ID)).toContainEqual(expect.objectContaining({ type: 'message', note: `Still there? ${sats}` }));
      expect([w.step, w.due, await w.show(), w.provider.invoices.length, w.record.attempts.length]).toEqual(['closed', null, '', invoices, 1]);
      expect(canCancel(w.record, w.now)).toBe(false);
      await w.orders.retry(ORDER_ID).catch(() => {});
      expect(w.record.request).toBeUndefined(); // shown, but no new terms for a finished order
      await w.orders.answerPrice(ORDER_ID, w.orders.conversation(ORDER_ID).filter((m) => m.type === 'payment-request').at(-1)!.id, 'agreed').catch(() => {});
      expect([await w.show(), w.provider.invoices.length, w.record.attempts.length]).toEqual(['', invoices, 1]);
    }
    expect((await second(w)).state).toBe('placed');
  });

  it('finished is for good: later news is shown, but brings no invoice, no code, no Cancel, and doesn’t open it again', async () => {
    // Received.
    const w = await invoiced();
    await w.shopSays(shippingUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, status: 'shipped' }));
    await w.orders.check();
    expect(await w.orders.received(ORDER_ID)).toBe('');
    const invoices = w.provider.invoices.length, attempts = w.record.attempts.length, asked = w.relay(MY_INBOX).asked.length;
    w.restart();
    for (const later of [() => request(w, { sats: TOTAL + 10 }), () => request(w), () => says(w, 'pending'), () => says(w, 'cancelled')]) {
      w.now += 5;
      await w.shopSays(later());
      await w.orders.check();
      await w.orders.retry(ORDER_ID).catch(() => {});
      const label = w.record.orderStatus === 'cancelled' ? 'Received · shop now says: cancelled' : 'Received';
      expect([w.step, progress(w.record, w.now), w.record.cancelled, w.record.request, canCancel(w.record, w.now), w.orders.openOrder(w.phone.pubkey)]).toEqual(['received', label, undefined, undefined, false, '']);
      expect([w.provider.invoices.length, w.record.attempts.length]).toEqual([invoices, attempts]);
    }
    const reads = w.relay(MY_INBOX).asked.length;
    expect(await w.show()).toBe(''); // not even read for
    expect(w.relay(MY_INBOX).asked.length).toBe(reads);
    expect(reads).toBeGreaterThan(asked);
    // Completed, and then "pending" and a new request: still completed, and the next order is the only open one.
    const x = new World();
    await x.place();
    x.now += 60;
    await x.shopSays(says(x, 'completed'));
    await x.orders.check();
    expect((await second(x)).state).toBe('placed');
    for (const later of [() => says(x, 'pending'), () => request(x)]) {
      x.now += 5; // each newer than the "completed"
      await x.shopSays(later());
      await x.orders.check();
      expect([x.step, x.record.attempts, x.orders.openOrder(x.phone.pubkey), await x.show()]).toEqual(['completed', [], OTHER, '']);
    }
    expect(x.record.orderStatus).toBe('pending'); // shown as the shop says it, all the same
  });

  it('a stored end that isn’t a time this TV wrote is ignored: the order stays open', async () => {
    const w = new World();
    await w.place();
    for (const bad of ['TRACK-788', null, Infinity]) {
      w.history.update(ORDER_ID, { receivedAt: bad as unknown as number, closedAt: bad as unknown as number, completedAt: bad as unknown as number });
      expect([w.orders.openOrder(w.phone.pubkey), w.step]).toEqual([ORDER_ID, 'waiting']);
    }
  });

  it('an invoice queued for the shop never reaches it once the order is finished, after a restart too', async () => {
    for (const how of ['closed here', 'stored that way'] as const) {
      const w = new World();
      w.publish(READ, profile([['payment_preference', 'lud16']]));
      await w.place();
      await w.shopSays(says(w, 'pending'));
      for (const u of SHOP_INBOX) w.relay(u).down = true; // the shop's inbox is down
      await w.orders.check();
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['payment-request']);
      w.now += 5;
      await w.shopSays(says(w, 'confirmed'));
      await w.orders.check();
      if (how === 'closed here') {
        expect(await w.orders.closeHere(ORDER_ID)).toBe('');
        expect(w.record.outbox).toEqual([]);
      } else w.history.update(ORDER_ID, { closedAt: w.now }); // the last guard, right before it goes
      w.restart();
      for (const u of SHOP_INBOX) w.relay(u).down = false;
      await w.orders.work();
      await w.orders.check();
      await w.orders.work();
      expect(await typesSent(w), how).toEqual(['16/1']);
      expect(w.record.outbox.filter((o) => o.to === 'shop')).toEqual([]);
    }
  });

  it('the reviewer’s case: "I’ve paid" told, then taken back while the shop’s inbox is down, then completed: the correction still goes', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    expect(w.current!.notice).toBe('sent');
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked';
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.current).toMatchObject({ correction: 'pending' });
    expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['unpaid']);
    w.now += 5;
    await w.shopSays(says(w, 'completed'));
    await w.orders.check();
    expect(w.step).toBe('completed');
    expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['unpaid']); // still owed
    expect(w.current).toMatchObject({ correction: 'pending' });
    w.restart();
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    await w.orders.work();
    const said = (await w.shopReads()).map((m) => m.rumor.tags.find((t) => t[0] === 'subject')?.[1] ?? m.rumor.content.slice(0, 40));
    expect([await typesSent(w), w.current!.correction, w.record.outbox]).toEqual([['16/1', '16/2', '14', '14'], 'sent', []]);
    expect(said).toHaveLength(4);
  });

  it('a relay took "I’ve paid" but its answer got lost, then the order was completed: the claim can still be taken back', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, put = w.mailbox.put;
    // The relay keeps it; its answer never reaches this TV.
    w.mailbox.put = async (relays, wrap, ready) => { await put(relays, wrap, ready); return { accepted: [], refused: relays.map((url) => ({ url, reason: 'publish timed out', unclear: true as const })) }; };
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    expect([w.current!.notice, w.record.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, o.tried])]).toEqual(['tried', [['paid', true]]]);
    w.mailbox.put = put;
    w.now += 5;
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    await w.shopSays(says(w, 'completed'));
    await w.orders.check();
    expect(w.step).toBe('completed');
    // It is told no more, but it may be with the shop: the buyer may still take it back.
    expect([w.current!.notice, w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)]).toEqual(['tried', []]);
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    const before = w.relay(SHOP_INBOX[0]!).received.length, asked = w.phone.calls.length;
    await w.orders.work(ORDER_ID);
    await expect(w.orders.cancel(ORDER_ID)).rejects.toThrow(/paid/); // which looks at what is owed first
    expect([w.relay(SHOP_INBOX[0]!).received.length, w.phone.calls.length]).toEqual([before, asked]); // and it isn't written again
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    w.now = expiresAt;
    w.restart();
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    expect(await w.orders.sayNotPaid(ORDER_ID, hash)).toBe('');
    expect([w.current!.correction, w.record.outbox]).toEqual(['sent', []]);
    const said = (await w.shopReads()).filter((m) => m.rumor.kind === 14).map((m) => m.rumor.content);
    expect(said).toEqual([expect.stringMatching(/I’ve paid/), expect.stringMatching(/I haven’t paid/)]);
  });

  it('taking back an "I’ve paid" that may have reached the shop keeps the buyer’s own copy of it', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
    w.relay(MY_INBOX).refuses = 'blocked: not now';
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    const mine = w.record.outbox.find((o) => o.what === 'paid' && o.to === 'me')!.wrap.id;
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
    w.relay(MY_INBOX).refuses = undefined;
    expect(await w.orders.sayNotPaid(ORDER_ID, hash)).toBe('');
    expect(w.record.attempts.find((a) => a.hash === hash)!.correction).toBe('sent');
    expect(w.record.outbox.filter((o) => o.what === 'paid' || o.what === 'unpaid')).toEqual([]);
    expect(w.relay(MY_INBOX).events.some((e) => e.id === mine)).toBe(true);
  });

  it('finishing keeps the buyer’s own copy of a message the shop may have, and drops the one of a message it can’t', async () => {
    for (const how of ['unanswered', 'refused'] as const) {
      const w = await invoiced();
      for (const u of SHOP_INBOX) if (how === 'unanswered') w.relay(u).unanswered = true; else w.relay(u).refuses = 'blocked: not now';
      w.relay(MY_INBOX).refuses = 'blocked: not now';
      await w.orders.say(ORDER_ID, 'Hello').catch(() => {});
      const mine = w.record.outbox.find((o) => o.what === 'message' && o.to === 'me')!.wrap.id;
      w.now += 5;
      await w.shopSays(says(w, 'completed'));
      await w.orders.check();
      expect(w.record.outbox.map((o) => `${o.what} to ${o.to}`), how).toEqual(how === 'unanswered' ? ['message to me'] : []);
      for (const u of [...SHOP_INBOX, MY_INBOX]) { w.relay(u).unanswered = false; w.relay(u).refuses = undefined; }
      w.restart();
      await w.orders.work(ORDER_ID);
      expect(w.relay(MY_INBOX).events.some((e) => e.id === mine), how).toBe(how === 'unanswered');
    }
  });

  it('an "I’ve paid" that never left the queue is never told, nor taken back', async () => {
    for (const first of ['taken back', 'completed'] as const) {
      const w = await invoiced(), { hash, expiresAt } = w.due!;
      // An earlier message is refused, so "I've paid" waits behind it, never tried.
      for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked';
      await w.orders.say(ORDER_ID, 'Hello').catch(() => {});
      await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
      // A clear no from every relay: not with the shop, as if never tried.
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, !!o.tried])).toEqual([['message', false], ['paid', false]]);
      expect(w.current!.notice).toBe('pending');
      const complete = async () => { w.now += 5; await w.shopSays(says(w, 'completed')); await w.orders.check(); };
      if (first === 'completed') await complete();
      w.now = Math.max(w.now, expiresAt);
      expect(await w.orders.sayNotPaid(ORDER_ID, hash)).toBe('');
      expect(w.current!.correction, first).toBeUndefined();
      if (first === 'taken back') await complete();
      expect(w.step).toBe('completed');
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what), first).toEqual([]);
      w.restart();
      for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
      await w.orders.work();
      const said = (await w.shopReads()).filter((m) => m.rumor.kind === 14).map((m) => m.rumor.content);
      expect(said, first).toEqual([]);
      expect(w.record.outbox).toEqual([]);
    }
  });

  it.each(['refused', 'unanswered'] as const)('the reviewer’s case: an invoice, "I’ve paid" or a request for a new invoice that didn’t get through (%s), then the shop cancels: none of it is ever delivered', async (how) => {
    for (const what of ['payment-request', 'paid', 'ask'] as const) {
      const w = new World();
      w.publish(READ, profile([['payment_preference', 'lud16']]));
      await w.place();
      w.now += 60;
      await w.shopSays(says(w, 'pending'));
      const bad = (on: boolean) => { for (const u of SHOP_INBOX) if (how === 'refused') w.relay(u).refuses = on ? 'blocked: not now' : undefined; else w.relay(u).unanswered = on; };
      if (what === 'payment-request') bad(true);
      await w.orders.check();
      bad(true);
      if (what === 'paid') await w.orders.sayPaid(ORDER_ID, w.due!.hash).catch(() => {});
      if (what === 'ask') await w.orders.say(ORDER_ID, 'Please send a new Lightning invoice').catch(() => {});
      const kept = new Set(w.relays.get(SHOP_INBOX[0]!)!.events.map((e) => e.id)), queued = w.record.outbox.filter((o) => o.to === 'shop');
      expect(queued.map((o) => [o.what, !!o.tried]), what).toEqual([[what === 'ask' ? 'message' : what, how === 'unanswered']]);
      w.now += 5;
      await w.shopSays(says(w, 'cancelled'));
      await w.orders.check();
      expect([w.step, w.record.outbox.filter((o) => o.to === 'shop')], what).toEqual([what === 'paid' ? 'cancelled-reported' : 'cancelled', []]);
      bad(false);
      w.restart();
      await w.orders.work();
      await w.orders.check();
      await w.orders.work();
      const late = w.relays.get(SHOP_INBOX[0]!)!.events.filter((e) => !kept.has(e.id)).map((e) => e.id);
      expect(late, what).toEqual([]);
      expect(late.some((id) => queued.some((o) => o.wrap.id === id)), what).toBe(false);
    }
  });

  it('the reviewer’s case: a correction, or a cancellation, behind a chat message the shop’s relay won’t take: it goes all the same', async () => {
    for (const notice of ['correction', 'cancellation'] as const) {
      const w = notice === 'correction' ? await invoiced() : new World();
      if (notice === 'cancellation') await w.place();
      const { hash, expiresAt } = w.due ?? { hash: '', expiresAt: 0 };
      if (notice === 'correction') await w.orders.sayPaid(ORDER_ID, hash);
      // The relay takes everything but this one chat message.
      const put = w.mailbox.put;
      let held = '', holding = true;
      w.mailbox.put = async (relays, wrap, ready) => {
        if (holding && !held) held = wrap.id;
        return wrap.id === held ? { accepted: [], refused: relays.map((url) => ({ url, reason: 'blocked: spam' })) } : put(relays, wrap, ready);
      };
      await w.orders.say(ORDER_ID, 'Hello');
      holding = false;
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['message']);
      if (notice === 'correction') { w.now = expiresAt; await w.orders.sayNotPaid(ORDER_ID, hash); } else await w.orders.cancel(ORDER_ID);
      w.restart();
      await w.orders.work();
      const types = await typesSent(w);
      if (notice === 'correction') {
        expect([w.record.attempts.find((a) => a.hash === hash)!.correction, (await w.shopReads()).filter((m) => m.rumor.kind === 14).map((m) => m.rumor.content.slice(0, 12))]).toEqual(['sent', [expect.stringMatching(/^I’ve paid/), expect.stringMatching(/^I haven’t/)]]);
        // The chat still waits, and so does the next invoice behind it.
        expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['message', 'payment-request']);
      } else {
        expect([types.at(-1), w.record.cancelNotice, w.record.outbox.filter((o) => o.to === 'shop')]).toEqual(['16/3', 'sent', []]);
      }
    }
  });

  it('a receipt with its proof doesn’t wait behind a message no relay takes: a chat on an open order, or a cancellation', async () => {
    for (const behind of ['chat', 'cancellation'] as const) {
      const w = await invoiced();
      holdNext(w);
      if (behind === 'chat') await w.orders.say(ORDER_ID, 'Hello').catch(() => {});
      else await w.orders.cancel(ORDER_ID).catch(() => {});
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what), behind).toEqual([behind === 'chat' ? 'message' : 'cancel']);
      w.provider.invoices[0]!.settled = true;
      await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {});
      w.restart();
      await w.orders.work();
      expect([w.current!.receipt, (await shopGot(w)).at(-1)], behind).toEqual(['sent', 'receipt']);
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what), behind).toEqual([behind === 'chat' ? 'message' : 'cancel']);
    }
  });

  it('cancelling saves the cancellation and retires what it makes stale before anything is sent: then the correction, then the cancellation', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    await w.orders.say(ORDER_ID, 'Please send a new Lightning invoice').catch(() => {});
    w.now = expiresAt;
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(expect.arrayContaining(['message', 'unpaid']));
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    const before = (await shopGot(w)).length;
    expect(await w.orders.cancel(ORDER_ID)).toBe('');
    expect((await shopGot(w)).slice(before)).toEqual(['unpaid', 'cancel']);
    expect([w.record.outbox, ownSay(w.record, 'cancel')]).toEqual([[], { text: 'Cancelled. The shop’s inbox relay accepted it.', ok: true }]);
  });

  it('the buyer’s copy of an invoice message the shop may have survives its cleanup: a newer request with completion in one read, or running out', async () => {
    for (const how of ['newer and completed', 'ran out'] as const) {
      const w = new World();
      w.publish(READ, profile([['payment_preference', 'lud16']]));
      await w.place();
      w.now += 60;
      await w.shopSays(says(w, 'pending'));
      for (const u of SHOP_INBOX) w.relay(u).unanswered = true; // it keeps it, and the answer is lost
      w.relay(MY_INBOX).refuses = 'blocked: not now';
      await w.orders.check();
      const mine = w.record.outbox.find((o) => o.what === 'payment-request' && o.to === 'me')!.wrap.id;
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, !!o.tried])).toEqual([['payment-request', true]]);
      for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
      w.relay(MY_INBOX).refuses = undefined;
      if (how === 'newer and completed') {
        w.now += 5;
        await w.shopSays(request(w, { pay: [['payment', 'lightning', 'till@wallet.example']] }));
        w.now += 1;
        await w.shopSays(says(w, 'completed'));
        await w.orders.check();
      } else w.now = w.record.attempts[0]!.expiresAt;
      w.restart();
      await w.orders.work();
      expect([w.relay(MY_INBOX).events.some((e) => e.id === mine), w.record.outbox.filter((o) => o.what === 'payment-request')], how).toEqual([true, []]);
    }
  });

  it('no new order to a shop that hasn’t had the cancellation of the last one', async () => {
    const w = new World();
    await w.place();
    holdNext(w);
    await w.orders.cancel(ORDER_ID).catch(() => {});
    expect([w.record.cancelNotice, ownSay(w.record, 'cancel')?.ok]).toEqual(['pending', false]);
    const form = w.form({ orderId: 'order-two' });
    expect(await w.orders.place(form, await w.draft(form), w.cartLines.map((l) => ({ ...l, rev: 'again' })))).toMatchObject({ state: 'refused', reason: expect.stringMatching(/cancellation of the last order hasn’t reached the shop/) });
    expect((await shopGot(w)).filter((x) => x === '16/1')).toHaveLength(1);
  });

  it('a finished order asks the phone to sign each owed message once: retries send the saved one', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, put = w.mailbox.put;
    w.mailbox.put = async (relays, wrap, ready) => { await put(relays, wrap, ready); return { accepted: [], refused: relays.map((url) => ({ url, reason: 'publish timed out', unclear: true as const })) }; };
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    w.mailbox.put = put;
    w.now += 5;
    await w.shopSays(says(w, 'completed'));
    await w.orders.check();
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    w.now = expiresAt;
    // Reading the inbox decrypts; only what is signed or encrypted is counted.
    const writes = () => w.phone.calls.filter((c) => c !== 'nip44Decrypt').length, before = writes();
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    const signed = writes() - before, wrap = w.record.outbox.find((o) => o.what === 'unpaid' && o.to === 'shop')!.wrap.id;
    expect(signed).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) { w.restart(); await w.orders.work(); await w.orders.retry(ORDER_ID).catch(() => {}); }
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    w.restart();
    await w.orders.work();
    expect([writes() - before, w.relay(SHOP_INBOX[0]!).events.some((e) => e.id === wrap), (await shopGot(w)).filter((x) => x === 'unpaid')]).toEqual([signed, true, ['unpaid']]);
  });

  it('the reviewer’s case: the phone says no to the correction only; the cancellation still goes on recovery', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, { signEvent } = w.phone;
    await w.orders.sayPaid(ORDER_ID, hash);
    w.now = expiresAt;
    w.phone.signEvent = async () => { throw new Error('away'); };
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    await w.orders.cancel(ORDER_ID).catch(() => {});
    expect([w.record.attempts.find((a) => a.hash === hash)!.correction, w.record.cancelNotice, w.record.outbox.filter((o) => o.to === 'shop')]).toEqual(['pending', 'pending', []]);
    // Back, but it says no to the first thing it is asked: the correction.
    let first = true;
    w.phone.signEvent = async (t) => { if (first) { first = false; throw new Error('no'); } return signEvent(t); };
    w.restart();
    await w.orders.work();
    expect([w.record.attempts.find((a) => a.hash === hash)!.correction, w.record.cancelNotice, (await shopGot(w)).at(-1)]).toEqual(['pending', 'sent', 'cancel']);
    w.restart();
    await w.orders.work();
    expect([w.record.attempts.find((a) => a.hash === hash)!.correction, (await shopGot(w)).filter((x) => x === 'unpaid' || x === 'cancel')]).toEqual(['sent', ['cancel', 'unpaid']]);
  });

  it.each(['refused', 'unreadable'] as const)('the buyer’s copy of a receipt the shop has goes to the buyer’s inbox even while a chat for the shop is stuck (shop inbox %s)', async (how) => {
    const w = await invoiced();
    holdNext(w);
    await w.orders.say(ORDER_ID, 'Hello').catch(() => {});
    w.relay(MY_INBOX).down = true;
    w.provider.invoices[0]!.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {});
    // The page says what became of the receipt itself, not of the stuck chat.
    expect([w.current!.receipt, ownSay(w.record, 'receipt', w.current!.hash)]).toEqual(['sent', { text: 'That’s right. The shop’s inbox relay accepted it.', ok: true }]);
    const mine = w.record.outbox.find((o) => o.what === 'receipt' && o.to === 'me')!.wrap.id;
    w.relay(MY_INBOX).down = false;
    // The shop's inbox list can't be used any more: what is for the shop waits, the buyer's own copy doesn't.
    if (how === 'unreadable') w.publish(READ, inboxList(MERCHANT_SK, ['ws://plain.example'], NOW + 100));
    w.restart();
    await w.orders.work();
    expect([w.relay(MY_INBOX).events.some((e) => e.id === mine), w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)]).toEqual([true, ['message']]);
  });

  it('the buyer’s copy of a message the shop clearly didn’t take isn’t sent ahead of it', async () => {
    const w = await invoiced();
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    await w.orders.say(ORDER_ID, 'Hello').catch(() => {});
    const mine = w.record.outbox.find((o) => o.what === 'message' && o.to === 'me')!.wrap.id;
    await w.orders.work();
    expect(w.relay(MY_INBOX).events.some((e) => e.id === mine)).toBe(false);
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    await w.orders.work();
    expect([w.relay(MY_INBOX).events.some((e) => e.id === mine), (await shopGot(w)).at(-1)]).toEqual([true, 'Hello']);
  });

  it('each invoice’s notice is tried on its own: a receipt the phone won’t sign doesn’t hold back another invoice’s receipt', async () => {
    const w = await invoiced(), first = w.due!, { signEvent } = w.phone;
    // The first runs out and a second comes; both end up paid, the first in its last moments.
    w.now = first.expiresAt;
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    const second = w.record.attempts.find((a) => a.hash !== first.hash)!;
    expect(second).toBeTruthy();
    w.phone.signEvent = async () => { throw new Error('away'); };
    for (const i of w.provider.invoices) i.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {});
    await w.orders.prove(ORDER_ID, w.provider.invoices[1]!.preimage).catch(() => {});
    expect(w.record.attempts.map((a) => a.receipt)).toEqual(['pending', 'pending']);
    let no = 1; // back, and says no to the first thing it is asked: the first receipt
    w.phone.signEvent = async (t) => { if (no > 0) { no--; throw new Error('no'); } return signEvent(t); };
    w.restart();
    await w.orders.work();
    expect(w.record.attempts.map((a) => a.receipt)).toEqual(['pending', 'sent']);
  });

  it('proof entered after a correction the shop may have: the correction’s buyer copy still goes', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
    w.relay(MY_INBOX).down = true;
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.outbox.filter((o) => o.what === 'unpaid').map((o) => [o.to, !!o.tried])).toEqual([['shop', true], ['me', false]]);
    const mine = w.record.outbox.find((o) => o.what === 'unpaid' && o.to === 'me')!.wrap.id;
    w.provider.invoices[0]!.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {});
    expect(w.record.outbox.filter((o) => o.what === 'unpaid').map((o) => o.to)).toEqual(['me']);
    for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
    w.relay(MY_INBOX).down = false;
    w.restart();
    await w.orders.work();
    expect([w.relay(MY_INBOX).events.some((e) => e.id === mine), w.current!.receipt]).toEqual([true, 'sent']);
  });

  it('cancelling an order the shop has just cancelled says so', async () => {
    const w = new World();
    await w.place();
    await w.shopSays(says(w, 'cancelled'));
    await w.orders.check();
    expect(await w.orders.cancel(ORDER_ID)).toBe('');
    expect(ownSay(w.record, 'cancel')).toEqual({ text: 'The shop had already cancelled this order.', ok: true });
    expect((await shopGot(w)).filter((x) => x === 'cancel')).toEqual([]);
  });

  it('a phone that stops between the two seals is asked only for the buyer’s next time', async () => {
    const w = await invoiced(), { signEvent } = w.phone;
    let seals = 0;
    w.phone.signEvent = async (t) => { if (t.kind === 13 && ++seals === 2) throw new Error('away'); return signEvent(t); }; // the shop's seal, then not the buyer's
    w.provider.invoices[0]!.settled = true;
    // The shop's receipt goes at once; the proof's own outcome is that, not the buyer's seal.
    const done = await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage);
    expect([done.hash, w.current!.receipt, w.record.outbox, w.record.copiesOwed?.map((c) => c.what), ownSay(w.record, 'receipt', done.hash)?.text]).toEqual([w.current!.hash, 'sent', [], ['receipt'], 'That’s right. Sent to the shop; your own copy will follow.']);
    const shopWrap = w.relay(SHOP_INBOX[0]!).events.at(-1)!.id;
    w.restart();
    await w.orders.work();
    // One more seal, the buyer's; the shop's saved wrap is the one that goes.
    expect([seals, w.current!.receipt, w.record.outbox]).toEqual([3, 'sent', []]);
    expect([w.relay(SHOP_INBOX[0]!).events.some((e) => e.id === shopWrap), (await shopGot(w)).filter((x) => x === 'receipt')]).toEqual([true, ['receipt']]);
    expect(w.relay(MY_INBOX).events.filter((e) => w.relay(SHOP_INBOX[0]!).events.every((s) => s.id !== e.id)).length).toBeGreaterThan(0);
  });

  it.each(['receipt', 'cancel'] as const)('the reviewer’s case: the worker sends the shop’s %s while the phone rests; the buyer’s copy is still made after, the same message', async (what) => {
    const w = what === 'receipt' ? await invoiced() : new World(), { signEvent } = w.phone;
    if (what === 'cancel') await w.place();
    let seals = 0;
    w.phone.signEvent = async (t) => { if (t.kind === 13 && ++seals === 2) throw new Error('away'); return signEvent(t); }; // the shop's seal, then not the buyer's
    if (what === 'receipt') { w.provider.invoices[0]!.settled = true; await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {}); }
    else await w.orders.cancel(ORDER_ID).catch(() => {});
    expect(w.record.copiesOwed?.map((c) => c.what)).toEqual([what]);
    // The phone is resting, but the worker still sends what is signed: the shop has it now.
    await w.orders.work();
    const shop = (await w.shopReads()).filter((m) => (what === 'receipt' ? m.rumor.kind === 17 : m.rumor.tags.some((t) => t[0] === 'type' && t[1] === '3')));
    expect([shop.length, w.record.outbox, w.record.copiesOwed?.length, what === 'receipt' ? [w.current!.receipt, !!w.current!.preimage] : w.record.cancelNotice]).toEqual([1, [], 1, what === 'receipt' ? ['sent', true] : 'sent']);
    w.now += 71; // later, and the phone is back
    w.restart();
    await w.orders.work();
    const mine = (await mineGot(w)).filter((r) => r.kind === shop[0]!.rumor.kind && (what === 'receipt' || r.tags.some((t) => t[0] === 'type' && t[1] === '3')));
    expect([seals, mine.map((r) => [r.id, r.created_at]), w.record.copiesOwed, w.record.outbox]).toEqual([3, [[shop[0]!.rumor.id, shop[0]!.rumor.created_at]], undefined, []]);
    if (what === 'receipt') expect(w.current!.preimage).toBeUndefined(); // kept no longer than the buyer's copy needed it
  });

  it('a correction’s buyer copy made 71 seconds later is the very message the shop got', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, { signEvent } = w.phone;
    await w.orders.sayPaid(ORDER_ID, hash);
    w.now = expiresAt;
    let seals = 0;
    w.phone.signEvent = async (t) => { if (t.kind === 13 && ++seals === 2) throw new Error('away'); return signEvent(t); };
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.copiesOwed?.map((c) => c.what)).toEqual(['unpaid']);
    w.now += 71;
    w.restart();
    await w.orders.work();
    const shop = (await w.shopReads()).filter((m) => /I haven’t paid/.test(m.rumor.content)), mine = (await mineGot(w)).filter((r) => /I haven’t paid/.test(r.content));
    expect([shop.length, mine.map((r) => r.id)]).toEqual([1, [shop[0]!.rumor.id]]);
  });

  it('the reviewer’s case: a refused correction, then the provider says paid, then “I’ve paid”: the shop already has the claim, so nothing new is sent', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    const before = (await shopGot(w)).length;
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.outbox.filter((o) => o.what === 'unpaid').map((o) => [o.to, !!o.tried])).toEqual([['shop', false], ['me', false]]);
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' }); // paid, without the proof
    await w.orders.pollPayment(ORDER_ID);
    expect(w.current!.settledAt).toBeTruthy();
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    // The first claim was taken and no correction got anywhere: it is withdrawn here, and nothing new goes.
    expect(await w.orders.sayPaid(ORDER_ID, hash)).toBe('The shop already has your message that you’ve paid, so pressing this sends nothing new.');
    await w.orders.work();
    const got = (await shopGot(w)).slice(before);
    expect([got.length, w.record.outbox, w.current!.notice, w.current!.reopened, w.current!.correction]).toEqual([0, [], 'sent', undefined, undefined]);
    expect((await mineGot(w)).some((r) => /I haven’t paid/.test(r.content))).toBe(false);
  });

  it('a proof’s toast is about its own invoice: another invoice the phone won’t sign doesn’t decide it', async () => {
    const w = await invoiced(), first = w.due!, { signEvent } = w.phone;
    w.now = first.expiresAt;
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    const second = w.record.attempts.find((a) => a.hash !== first.hash)!;
    w.phone.signEvent = async () => { throw new Error('away'); };
    for (const i of w.provider.invoices) i.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {});
    let no = 1; // back, and says no to the first thing it is asked: the first invoice's receipt
    w.phone.signEvent = async (t) => { if (no > 0) { no--; throw new Error('no'); } return signEvent(t); };
    const done = await w.orders.prove(ORDER_ID, w.provider.invoices[1]!.preimage);
    expect([done, ownSay(w.record, 'receipt', done.hash)]).toEqual([{ hash: second.hash, waiting: '' }, { text: 'That’s right. The shop’s inbox relay accepted it.', ok: true }]);
    expect(w.record.attempts.map((a) => a.receipt)).toEqual(['pending', 'sent']);
  });

  it.each(['unpaid', 'receipt'] as const)('the reviewer’s case: the phone won’t sign the buyer’s copy of “I’ve paid”; the shop still gets the new %s', async (next) => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, { signEvent, nip44Encrypt } = w.phone;
    // The phone refuses every seal for the buyer's own inbox (it knows by whom the seal is locked for).
    let lockedFor = '';
    w.phone.nip44Encrypt = async (peer, text) => { lockedFor = peer; return nip44Encrypt(peer, text); };
    w.phone.signEvent = async (t) => { if (t.kind === 13 && lockedFor === w.phone.pubkey) throw new Error('no'); return signEvent(t); };
    await w.orders.sayPaid(ORDER_ID, hash);
    expect([w.current!.notice, w.record.copiesOwed?.map((c) => c.what)]).toEqual(['sent', ['paid']]);
    if (next === 'unpaid') {
      w.now = expiresAt;
      await w.orders.sayNotPaid(ORDER_ID, hash);
    } else {
      w.provider.invoices[0]!.settled = true;
      const done = await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage);
      expect(ownSay(w.record, 'receipt', done.hash)).toEqual({ text: 'That’s right. Sent to the shop; your own copy will follow.', ok: true });
    }
    for (let i = 0; i < 2; i++) { w.now += 3600; w.restart(); await w.orders.work(); }
    expect([(await shopGot(w)).filter((x) => x === next), w.record.copiesOwed?.map((c) => c.what)]).toEqual([[next], ['paid', next]]);
    // The phone agrees again: both of the buyer's copies are made, the same messages the shop got.
    w.phone.signEvent = signEvent;
    w.restart();
    await w.orders.work();
    const shop = (await w.shopReads()).filter((m) => m.rumor.kind === 17 || /I’ve paid|I haven’t paid/.test(m.rumor.content)).map((m) => m.rumor.id), mine = (await mineGot(w)).map((r) => r.id);
    expect([w.record.copiesOwed, shop.length, shop.every((id) => mine.includes(id))]).toEqual([undefined, 2, true]);
  });

  it.each(['delivered', 'unanswered', 'cut off'] as const)('the reviewer’s case: “I didn’t pay it” as the provider says paid, then “I didn’t pay it” again: the shop still gets the correction (“I’ve paid” %s)', async (how) => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, put = w.mailbox.put;
    if (how === 'unanswered') for (const u of SHOP_INBOX) w.relay(u).unanswered = true;
    // Cut off right after the try began: nothing says whether a relay got it.
    if (how === 'cut off') w.mailbox.put = async (relays, wrap, ready) => { if (ready?.()) throw new Error('cut off'); return put(relays, wrap, ready); };
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    expect(w.current!.notice).toBe(how === 'delivered' ? 'sent' : 'tried');
    for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
    w.mailbox.put = put;
    w.now = expiresAt;
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' }); // the provider says paid, without the proof, just then
    await expect(w.orders.sayNotPaid(ORDER_ID, hash)).rejects.toThrow(/provider has just said that it was paid/);
    const a = () => w.record.attempts.find((x) => x.hash === hash)!;
    expect([a().correction, a().reopened, a().toldPaid]).toEqual(['pending', true, true]); // held for the answer; the shop's claim isn't forgotten
    w.restart();
    expect([a().correction, a().reopened]).toEqual(['pending', true]); // still to be answered after a restart
    await w.orders.sayNotPaid(ORDER_ID, hash); // checked the wallet: no
    w.restart();
    await w.orders.work();
    expect([(await shopGot(w)).filter((x) => x === 'unpaid'), a().correction, a().toldPaid]).toEqual([['unpaid'], 'sent', undefined]);
  });

  it.each(['again', 'paid'] as const)('the reviewer’s case: news from the provider holds a queued correction until the buyer answers (%s)', async (answer) => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash);
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.outbox.filter((o) => o.what === 'unpaid').map((o) => o.to)).toEqual(['shop', 'me']);
    // Next run: the provider says paid, and the relays are back. The question is open again, so nothing goes.
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' });
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    const mine = w.record.outbox.find((o) => o.what === 'unpaid' && o.to === 'me')!.wrap.id;
    await w.orders.work();
    const a = () => w.record.attempts.find((x) => x.hash === hash)!;
    expect([a().reopened, (await shopGot(w)).includes('unpaid'), w.relay(MY_INBOX).events.some((e) => e.id === mine)]).toEqual([true, false, false]);
    if (answer === 'again') {
      await w.orders.sayNotPaid(ORDER_ID, hash);
      expect([(await shopGot(w)).filter((x) => x === 'unpaid'), a().correction, a().reopened]).toEqual([['unpaid'], 'sent', undefined]);
    } else {
      await w.orders.sayPaid(ORDER_ID, hash);
      await w.orders.work();
      expect([(await shopGot(w)).includes('unpaid'), w.record.outbox.some((o) => o.what === 'unpaid'), a().reopened]).toEqual([false, false, undefined]);
    }
  });

  it('the reviewer’s case: once the proof is saved, the queued “I’ve paid, no proof” for that invoice never goes', async () => {
    const w = await invoiced(), { hash } = w.due!;
    holdNext(w); // the shop's relays won't take "I've paid"
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    expect(w.record.outbox.filter((o) => o.what === 'paid').map((o) => [o.to, !!o.tried])).toEqual([['shop', false], ['me', false]]);
    w.provider.invoices[0]!.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage);
    expect(w.record.outbox.filter((o) => o.what === 'paid')).toEqual([]); // gone in the same write, with the buyer's copy that never had a shop message to follow
    w.restart();
    await w.orders.work();
    const got = await shopGot(w);
    expect([got.includes('receipt'), got.some((x) => x.startsWith('I’ve paid'))]).toEqual([true, false]);
  });

  it('the reviewer’s case: a renewed “I’ve paid” every shop relay refused, then taken back: the buyer’s inbox has only the first claim and the correction', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    await w.orders.sayPaid(ORDER_ID, hash); // the first claim: the shop has it
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true; // the correction may have arrived: the claim isn't sure any more
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    for (const u of SHOP_INBOX) Object.assign(w.relay(u), { unanswered: false, refuses: 'blocked: not now' });
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' });
    await w.orders.work(); // the provider reopens the question
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {}); // a renewed claim, refused by every relay
    expect(w.record.outbox.filter((o) => o.what === 'paid').map((o) => [o.to, !!o.tried])).toEqual([['shop', false], ['me', false]]);
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {}); // and taken back
    expect(w.record.outbox.some((o) => o.what === 'paid')).toBe(false);
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    w.restart();
    await w.orders.work();
    const claims = (await mineGot(w)).filter((r) => /I’ve paid/.test(r.content)), corrections = (await mineGot(w)).filter((r) => /I haven’t paid/.test(r.content));
    const shopClaims = (await w.shopReads()).filter((m) => /I’ve paid/.test(m.rumor.content)).map((m) => m.rumor.id);
    // Corrections: the buyer keeps the copy of the first (it may have reached the shop), and has the one that did.
    expect([claims.map((r) => r.id), corrections.length, (await shopGot(w)).filter((x) => x === 'unpaid').length]).toEqual([shopClaims, 2, 1]);
    expect(shopClaims.length).toBe(1);
  });

  it.each([
    ['the claim taken, the correction stored with its answer lost', 'taken', 'ackLost', false],
    ['the claim never stored, the correction refused', 'unanswered', 'refused', false],
    ['the claim taken, the correction refused', 'taken', 'refused', true],
  ] as const)('the reviewer’s case: “I’ve paid” on a finished order says the shop has it only when that is sure (%s)', async (_name, claim, correction, sure) => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    const set = (how: 'taken' | 'unanswered' | 'ackLost' | 'refused' | 'ok') => { for (const u of SHOP_INBOX) Object.assign(w.relay(u), { unanswered: how === 'unanswered', ackLost: how === 'ackLost', refuses: how === 'refused' ? 'blocked: not now' : undefined }); };
    set(claim);
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    w.now = expiresAt;
    set(correction);
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    set('ok');
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' });
    await w.orders.work(); // the provider reopens the question
    await w.shopSays(says(w, 'cancelled'));
    await w.orders.check(); // and the order is finished
    if (correction === 'ackLost') expect((await shopGot(w)).filter((x) => x === 'unpaid')).toEqual(['unpaid']); // really stored
    const before = (await w.shopReads()).length;
    expect(await w.orders.sayPaid(ORDER_ID, hash)).toBe(sure ? 'The shop already has your message that you’ve paid, so pressing this sends nothing new.'
      : 'Withdrawn here, and nothing was sent: this order is finished. The shop may not have your latest answer: enter the proof, or tell them from your Nostr app.');
    for (let i = 0; i < 2; i++) { w.restart(); await w.orders.work(); }
    expect([(await w.shopReads()).length, w.record.outbox.filter((o) => o.to === 'shop')]).toEqual([before, []]); // nothing more is sent
  });

  it('the reviewer’s case: retracting a refused renewed claim keeps the first claim’s buyer copy, signed late and queued next to it', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, { signEvent, nip44Encrypt } = w.phone;
    let lockedFor = '', mineAllowed = 0; // the phone signs the buyer's own seals only when allowed
    w.phone.nip44Encrypt = async (peer, text) => { lockedFor = peer; return nip44Encrypt(peer, text); };
    w.phone.signEvent = async (t) => { if (t.kind === 13 && lockedFor === w.phone.pubkey && mineAllowed-- <= 0) throw new Error('no'); return signEvent(t); };
    await w.orders.sayPaid(ORDER_ID, hash); // the first claim: the shop has it, the buyer's copy is owed
    const first = (await w.shopReads()).find((m) => /I’ve paid/.test(m.rumor.content))!.rumor.id;
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true; // the correction may have arrived: the claim isn't sure any more
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    for (const u of SHOP_INBOX) Object.assign(w.relay(u), { unanswered: false, refuses: 'blocked: not now' });
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' });
    await w.orders.work(); // reopened
    w.relay(MY_INBOX).down = true;
    mineAllowed = 1; // only the first claim's copy is approved
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {}); // a renewed claim, refused; the first claim's copy queued after it
    const outbox = w.record.outbox.filter((o) => o.what === 'paid');
    expect(outbox.map((o) => o.to)).toEqual(['shop', 'me']);
    expect(outbox[1]!.of).not.toBe(outbox[0]!.wrap.id);
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {}); // the renewed claim taken back
    expect(w.record.outbox.filter((o) => o.what === 'paid').map((o) => o.to)).toEqual(['me']);
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    w.relay(MY_INBOX).down = false;
    w.phone.signEvent = signEvent;
    w.restart();
    await w.orders.work();
    expect((await mineGot(w)).filter((r) => /I’ve paid/.test(r.content)).map((r) => r.id)).toEqual([first]);
  });

  it('the first claim’s late buyer copy, queued next to a refused renewed claim, goes to the buyer at once: it waits only for its own shop wrap', async () => {
    const w = await invoiced(), { hash, expiresAt } = w.due!, { signEvent, nip44Encrypt } = w.phone;
    let lockedFor = '', mineAllowed = 0;
    w.phone.nip44Encrypt = async (peer, text) => { lockedFor = peer; return nip44Encrypt(peer, text); };
    w.phone.signEvent = async (t) => { if (t.kind === 13 && lockedFor === w.phone.pubkey && mineAllowed-- <= 0) throw new Error('no'); return signEvent(t); };
    await w.orders.sayPaid(ORDER_ID, hash);
    const first = (await w.shopReads()).find((m) => /I’ve paid/.test(m.rumor.content))!.rumor.id;
    w.now = expiresAt;
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true; // the correction may have arrived: the claim isn't sure any more
    await w.orders.sayNotPaid(ORDER_ID, hash).catch(() => {});
    for (const u of SHOP_INBOX) Object.assign(w.relay(u), { unanswered: false, refuses: 'blocked: not now' });
    Object.assign(w.provider.invoices[0]!, { settled: true, proof: '' });
    await w.orders.work();
    mineAllowed = 1;
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {}); // the renewed claim is stuck; the first claim's copy isn't
    expect([(await mineGot(w)).filter((r) => /I’ve paid/.test(r.content)).map((r) => r.id), w.record.outbox.filter((o) => o.what === 'paid').map((o) => o.to)]).toEqual([[first], ['shop']]);
  });

  it.each(['taken', 'refused'] as const)('the reviewer’s case: A said unpaid, B claimed (%s), A proven, B run out: B can still be taken back, and a queued claim never goes', async (how) => {
    const w = await invoiced(), a = w.due!;
    w.now = a.expiresAt;
    await w.orders.sayNotPaid(ORDER_ID, a.hash); // A: not paid; B comes
    const b = w.record.attempts.find((x) => x.hash !== a.hash)!;
    if (how === 'refused') for (const u of SHOP_INBOX) w.relay(u).refuses = 'blocked: not now';
    await w.orders.sayPaid(ORDER_ID, b.hash).catch(() => {});
    const claimed = () => (w.record.attempts.find((x) => x.hash === b.hash)!);
    expect(claimed().notice).toBe(how === 'taken' ? 'sent' : 'pending');
    w.provider.invoices[0]!.settled = true;
    await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage).catch(() => {}); // A was paid after all
    w.now = b.expiresAt;
    w.restart();
    expect([stepOf(w.record, w.now), claimStands(claimed())]).toEqual(['paid', true]); // the page offers “I didn’t pay it” for B
    const before = (await shopGot(w)).filter((x) => x.startsWith('I’ve paid')).length;
    await w.orders.sayNotPaid(ORDER_ID, b.hash);
    for (const u of SHOP_INBOX) w.relay(u).refuses = undefined;
    for (let i = 0; i < 2; i++) { w.restart(); await w.orders.work(); }
    const got = await shopGot(w);
    // Taken: the correction goes. Refused: the claim never reached the shop, and never will.
    expect([got.filter((x) => x.startsWith('I’ve paid')).length, got.filter((x) => x === 'unpaid').length, claimed().correction]).toEqual(how === 'taken' ? [before, 1, 'sent'] : [before, 0, undefined]);
  });

  it('a claim stored with its answer lost says delivery isn’t confirmed, never that it isn’t in the shop’s inbox', async () => {
    const w = await invoiced(), { hash } = w.due!;
    for (const u of SHOP_INBOX) w.relay(u).ackLost = true;
    await w.orders.sayPaid(ORDER_ID, hash);
    expect([(await shopGot(w)).some((x) => x.startsWith('I’ve paid')), w.current!.notice, ownSay(w.record, 'paid', hash)]).toEqual([true, 'tried', { text: 'Delivery hasn’t been confirmed. This TV keeps trying.', ok: false }]);
  });

  it.each([['claim', 'paid', 'I’ve paid'], ['receipt', 'receipt', 'receipt'], ['correction', 'unpaid', 'unpaid']] as const)('a %s stored with its answer lost: its status, its toast and the queue’s word all say delivery isn’t confirmed', async (_name, what, got) => {
    const w = await invoiced(), { hash, expiresAt } = w.due!;
    if (what === 'unpaid') { await w.orders.sayPaid(ORDER_ID, hash); w.now = expiresAt; } // the claim taken, then taken back
    for (const u of SHOP_INBOX) w.relay(u).ackLost = true;
    const said = what === 'paid' ? await w.orders.sayPaid(ORDER_ID, hash)
      : what === 'receipt' ? (await w.orders.prove(ORDER_ID, w.provider.invoices[0]!.preimage)).waiting : await w.orders.sayNotPaid(ORDER_ID, hash);
    expect((await shopGot(w)).filter((x) => x.startsWith(got)).length).toBeGreaterThan(0); // really stored
    expect([deliveryOf(w.record, what, hash), ownSay(w.record, what, hash)?.text]).toEqual(['unconfirmed', expect.stringMatching(/hasn’t been confirmed\. This TV keeps trying\.$/)]);
    // The action's own word, from the queue, says the same.
    expect(said).toBe(UNCONFIRMED);
    // And so it stays after a restart and another run, from what was saved.
    w.restart();
    await w.orders.work();
    expect([deliveryOf(w.record, what, hash), ownSay(w.record, what, hash)?.text]).toEqual(['unconfirmed', expect.stringMatching(/hasn’t been confirmed\. This TV keeps trying\.$/)]);
  });

  it('an order stored with its answer lost reads as unconfirmed, and the shop’s first answer settles it as delivered', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).ackLost = true;
    expect(await w.place()).toEqual({ state: 'placed', waiting: UNCONFIRMED });
    expect([w.record.stage, deliveryOf(w.record, 'order'), progress(w.record, w.now)]).toEqual(['sending', 'unconfirmed', 'Delivery not confirmed']);
    expect((await typesSent(w)).filter((t) => t.startsWith('16/1'))).toHaveLength(1); // really stored
    for (const u of SHOP_INBOX) w.relay(u).ackLost = false;
    w.now += 60;
    await w.shopSays(says(w, 'pending'));
    await w.orders.check();
    // It answered about the order, so it has it: not sent again, and the buyer's own copy isn't lost with it.
    expect([w.record.stage, deliveryOf(w.record, 'order'), w.record.outbox.filter((o) => o.to === 'shop')]).toEqual(['sent', 'sent', []]);
    const sent = (await typesSent(w)).length;
    await w.orders.work();
    expect((await typesSent(w)).length).toBe(sent);
  });

  it('a chat from the shop isn’t its acknowledgement of the order: the order stays queued, and goes once a relay takes it', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).unanswered = true; // timed out, and not kept
    await w.place();
    const orders = async () => (await typesSent(w)).filter((t) => t.startsWith('16/1')).length;
    expect([w.record.stage, await orders()]).toEqual(['sending', 0]);
    w.now += 60;
    // The buyer's own copy got through, so the shop can be asked: it says it never had it.
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: 'I don’t have that order. Please send it again.' }));
    await w.orders.check();
    expect([w.record.answered, w.record.stage, w.record.outbox.some((o) => o.to === 'shop' && o.what === 'order')]).toEqual([true, 'sending', true]);
    for (const u of SHOP_INBOX) w.relay(u).unanswered = false;
    w.restart();
    await w.orders.work();
    expect([await orders(), w.record.stage]).toEqual([1, 'sent']);
  });

  it('“Message the shop” says where its own message is, never the order’s', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).ackLost = true; // the order is kept, its answer lost
    await w.place();
    const said = await w.orders.say(ORDER_ID, 'Hello');
    const mine = w.record.outbox.find((o) => o.to === 'shop' && o.what === 'message')!;
    // Behind the order, it was never tried: not "delivery hasn't been confirmed".
    expect([said, mine.tried, deliveryOf(w.record, 'message', mine.wrap.id), deliveryOf(w.record, 'order')]).toEqual(['Your message isn’t in the shop’s inbox yet. This TV keeps trying.', undefined, 'waiting', 'unconfirmed']);
  });

  it('past a day without getting through, the background run tries nothing more, and the words say so', async () => {
    const w = new World();
    for (const u of SHOP_INBOX) w.relay(u).ackLost = true;
    await w.place();
    w.now += KEEP_TRYING_S + 60;
    for (const u of SHOP_INBOX) w.relay(u).ackLost = false;
    const asked = SHOP_INBOX.map((u) => w.relay(u).received.length);
    w.restart();
    await w.orders.work();
    expect([SHOP_INBOX.map((u) => w.relay(u).received.length), stoppedRetrying(w.record, w.now), retrying(UNCONFIRMED, true)])
      .toEqual([asked, true, 'Delivery hasn’t been confirmed. This TV has stopped retrying. Press Send again now.']);
  });

  it('finishing, cancellation too, drops what was queued for the shop: no invoice, no "I’ve paid", no messages; a copy of what it has still goes', async () => {
    for (const end of ['cancelled', 'completed', 'received', 'closed'] as const) {
      const w = await invoiced(), { hash } = w.due!;
      if (end === 'received') { await w.shopSays(shippingUpdate({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, status: 'shipped' })); await w.orders.check(); }
      // Told to the shop, but the buyer's own copy is still to go.
      w.relay(MY_INBOX).refuses = 'blocked';
      await w.orders.say(ORDER_ID, 'Hello');
      const hello = w.record.outbox.find((o) => o.what === 'message' && o.to === 'me')!.wrap.id;
      // Then the shop's inbox is down, and more is queued.
      for (const u of SHOP_INBOX) w.relay(u).down = true;
      await w.orders.say(ORDER_ID, 'Please send a new Lightning invoice').catch(() => {});
      await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
      const sent = (await typesSent(w)).length;
      expect(w.record.outbox.filter((o) => o.to === 'shop').map((o) => o.what)).toEqual(['message', 'paid']);
      w.now += 5;
      if (end === 'cancelled') { await w.shopSays(says(w, 'cancelled')); await w.orders.check(); }
      else if (end === 'completed') { await w.shopSays(says(w, 'completed')); await w.orders.check(); }
      else if (end === 'received') expect(await w.orders.received(ORDER_ID)).toBe('');
      else expect(await w.orders.closeHere(ORDER_ID)).toBe('');
      expect(w.record.outbox.map((o) => `${o.what} to ${o.to}`), end).toEqual(['message to me']);
      expect(w.current!.notice).toBeUndefined();
      w.restart();
      for (const u of [...SHOP_INBOX, MY_INBOX]) w.relay(u).down = w.relay(u).refuses = undefined;
      await w.orders.work();
      expect((await typesSent(w)).length, end).toBe(sent);
      expect([w.record.outbox, w.relay(MY_INBOX).events.some((e) => e.id === hello)]).toEqual([[], true]);
      await expect(w.orders.sayPaid(ORDER_ID, hash)).rejects.toThrow(/finished/);
      await expect(w.orders.say(ORDER_ID, 'Still there?')).rejects.toThrow(/finished/);
    }
  });

  it.each([['never tried', false], ['tried before', true]] as const)('signed out while a shop relay is being connected to (%s): nothing goes, and it stays queued', async (_name, tried) => {
    const net = new LocalNet(), x = new World();
    try {
      const relay = await net.relay(SHOP_INBOX[0]!), Ws = net.WebSocket;
      for (const u of SHOP_INBOX) if (tried) x.relay(u).unanswered = true; else x.relay(u).down = true;
      await x.place();
      for (const u of SHOP_INBOX) x.relay(u).down = x.relay(u).unanswered = false;
      class SignOutWhileConnecting extends Ws { constructor(url: string | URL) { super(url); x.signedIn = false; } }
      const real = makeMailbox({ ordering: true, webSocket: SignOutWhileConnecting, waitMs: 600, graceMs: 100 });
      x.mailbox.put = (relays, wrap, ready) => real.put(relays.filter((u) => u === SHOP_INBOX[0]), wrap, ready);
      await x.orders.work();
      expect([relay.published, x.history.get(ORDER_ID)!.outbox.filter((o) => o.to === 'shop').map((o) => [o.what, !!o.tried])]).toEqual([[], [['order', tried]]]);
    } finally {
      net.close();
    }
  });

  it('right before it goes, a finished order’s queue is held to the same rule, and so is whose order it is', async () => {
    // Stored finished, with a message and an "I've paid" still queued (as an older build might have left it).
    const w = await invoiced(), { hash } = w.due!;
    for (const u of SHOP_INBOX) w.relay(u).down = true;
    await w.orders.say(ORDER_ID, 'Please send a new Lightning invoice').catch(() => {});
    await w.orders.sayPaid(ORDER_ID, hash).catch(() => {});
    const sent = (await typesSent(w)).length;
    w.history.update(ORDER_ID, { closedAt: w.now });
    w.restart();
    for (const u of SHOP_INBOX) w.relay(u).down = false;
    await w.orders.work();
    expect([(await typesSent(w)).length, w.record.outbox]).toEqual([sent, []]);
    // Signed out while the shop's relays are looked up: nothing is delivered, and it stays queued.
    const x = new World();
    for (const u of SHOP_INBOX) x.relay(u).refuses = 'blocked';
    await x.place();
    for (const u of SHOP_INBOX) x.relay(u).refuses = undefined;
    const before = x.relay(SHOP_INBOX[0]!).received.length, ask = x.mailbox.ask.bind(x.mailbox);
    x.mailbox.ask = async (relays, filters) => { const got = await ask(relays, filters); if (filters[0]?.kinds?.includes(10050) && filters[0].authors?.includes(MERCHANT)) x.signedIn = false; return got; };
    await x.orders.work();
    expect([x.relay(SHOP_INBOX[0]!).received.length, x.history.get(ORDER_ID)!.outbox.filter((o) => o.to === 'shop').map((o) => o.what)]).toEqual([before, ['order']]);
  });

  it('news after "completed" in the same reading is shown, but not taken as terms', async () => {
    const w = await invoiced();
    await w.shopSays(says(w, 'completed'));
    await w.shopSays(request(w, { sats: TOTAL + 500, at: w.now + 1 }));
    await w.orders.check();
    expect([w.step, w.record.request]).toEqual(['completed', undefined]);
    expect(w.orders.conversation(ORDER_ID)).toContainEqual(expect.objectContaining({ type: 'payment-request', amountSats: TOTAL + 500 }));
  });

  it('a stored end time that isn’t a positive whole number is dropped on loading, and never written back', async () => {
    const w = new World();
    await w.place();
    const saved = JSON.parse(w.disk.get('orders')!) as Saved;
    Object.assign(saved.orders[0]!, { receivedAt: 'TRACK-788', closedAt: 1.5, completedAt: -3 });
    w.disk.set('orders', JSON.stringify(saved));
    w.restart();
    expect([w.orders.openOrder(w.phone.pubkey), 'receivedAt' in w.record, 'closedAt' in w.record, 'completedAt' in w.record]).toEqual([ORDER_ID, false, false, false]);
    w.history.update(ORDER_ID, { problem: 'written again' });
    expect(w.disk.get('orders')).not.toMatch(/TRACK-788|receivedAt|closedAt|completedAt/);
  });

  it('two placed at once with different shops: only the first goes', async () => {
    const w = new World(), { signEvent } = w.phone, waiting: (() => void)[] = [];
    w.phone.signEvent = async (t) => { await new Promise<void>((r) => waiting.push(r)); return signEvent(t); };
    const first = w.place();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    const other = await w.orders.place({ ...w.form({ orderId: OTHER }), merchant: 'ab'.repeat(32) }, { ...(await w.draft(w.form({ orderId: OTHER }))), merchant: 'ab'.repeat(32) }, w.cartLines);
    expect(other).toEqual({ state: 'refused', reason: expect.stringMatching(/^Finish your current order first/) });
    w.phone.signEvent = signEvent;
    waiting.forEach((go) => go());
    expect((await first).state).toBe('placed');
  });

  it('practice orders aren’t held back by an open one', async () => {
    const w = new World();
    await w.place();
    w.dispatcher.goDryRun();
    expect((await second(w)).state).toBe('practice');
  });
});

describe('one cart, one order', () => {
  /** Checkout as the app does it: the order id comes from the cart on disk. */
  const checkout = (w: World, cart: Cart) => {
    const lines = cart.forMerchant(MERCHANT), orderId = w.orders.intend(MERCHANT, lines);
    return { orderId, go: async () => { const form = w.form({ orderId }), c = await w.orders.checkUp(MERCHANT, lines); return w.orders.place(form, w.orders.draft(form, c, w.rates, w.phone.pubkey), lines); } };
  };
  const cartOn = (w: World) => new Cart({ load: () => JSON.parse(w.disk.get('cart') ?? '[]'), save: (l) => { w.disk.set('cart', JSON.stringify(l)); } }).open({ held: true });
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
    cart.clearOrdered(MERCHANT, cart.revision(MERCHANT));
    cart.add(parseProduct(listing(), NOW)!);
    w.history.update(w.history.records[0]!.orderId, { receivedAt: NOW }); // once the first is closed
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
});

describe('after a no, or a cancellation, it stops', () => {
  it('a price turned down: no falling back to the old price, the lightning address or the old code', async () => {
    const w = await invoiced(), first = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'declined');
    expect(w.step).toBe('superseded');
    w.now = first.expiresAt;
    await w.orders.sayNotPaid(ORDER_ID, first.hash);
    for (let i = 0; i < 3; i++) { w.restart(); await w.orders.check(); await w.orders.retry(ORDER_ID); await w.orders.work(); }
    expect([w.step, w.record.attempts.length, w.provider.invoices.length]).toEqual(['declined', 1, 1]);
    // Only something newer from the shop goes on, even at the old price.
    w.now += 5;
    await w.shopSays(request(w, { pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    expect(w.due).toMatchObject({ amountSats: TOTAL });
  });

  it('cancelled by the shop: what was still to be sent is dropped in the same write, the rest goes on', async () => {
    for (const by of ['shop', 'buyer'] as const) {
      const w = new World();
      w.publish(READ, profile([['payment_preference', 'lud16']]));
      await w.place();
      await w.shopSays(says(w, 'pending'));
      for (const u of SHOP_INBOX) w.relay(u).down = true;
      w.relay(MY_INBOX).refuses = 'blocked';
      await w.orders.check();
      expect(w.record.outbox.map((o) => `${o.what} to ${o.to}`)).toEqual(['payment-request to shop', 'payment-request to me']);
      const mine = w.record.outbox[1]!.wrap.id;
      w.now += 5;
      const writes: OrderRecord[] = [], set = w.disk.set.bind(w.disk);
      w.disk.set = (k, v) => { if (k === 'orders') writes.push((JSON.parse(v) as Saved).orders[0]!); return set(k, v); };
      if (by === 'shop') { await w.shopSays(says(w, 'cancelled')); await w.orders.check(); } else await w.orders.cancel(ORDER_ID);
      for (const r of writes) expect(r.outbox.some((o) => o.what === 'payment-request' && o.to === 'shop')).toBe(!r.cancelled);
      // It was never shown, so there is nothing to ask about it.
      expect(w.record).toMatchObject({ cancelled: by, attempts: [{ notPaid: true }] });
      expect(w.step).toBe('cancelled');
      for (const u of [...SHOP_INBOX, MY_INBOX]) w.relay(u).down = w.relay(u).refuses = undefined;
      w.restart();
      await w.orders.work();
      expect(await typesSent(w)).toEqual(by === 'shop' ? ['16/1'] : ['16/1', '16/3']);
      expect(w.record.outbox).toEqual([]);
      expect(w.relay(MY_INBOX).events.map((e) => e.id)).not.toContain(mine); // a copy of what the shop never had: dropped with it
    }
  });

  it('a payment for a cancelled order: reported until it is proven, and the receipt is sent', async () => {
    const w = new World();
    await w.place();
    w.now += 60;
    await w.shopSays(request(w));
    await w.orders.check();
    const { hash } = w.due!;
    w.now += 5;
    await w.shopSays(says(w, 'cancelled'));
    await w.orders.check();
    expect(progress(w.record)).toBe('Cancelled by the shop');
    // A finished order: no "I've paid" any more. A proof still makes a receipt, which the shop is owed.
    await expect(w.orders.sayPaid(ORDER_ID, hash)).rejects.toThrow(/finished/);
    expect(progress(w.record)).toBe('Cancelled by the shop');
    await w.orders.prove(ORDER_ID, DEFAULT_PREIMAGE);
    expect(progress(w.record)).toBe('Cancelled, but paid');
    expect(await typesSent(w)).toEqual(['16/1', '17']);
  });
});

describe('a code to pay shows only right after the shop’s latest word has been read', () => {
  it('is never there by itself: "Show code to pay" reads the whole inbox first, and the code goes after 90 seconds at most', async () => {
    const w = await invoiced();
    expect(w.step).toBe('pay');
    w.restart();
    w.relay(MY_INBOX).down = true;
    expect(await w.show()).toMatch(/Couldn’t read all of your inbox/);
    w.relay(MY_INBOX).down = false;
    expect(await w.orders.show(ORDER_ID)).toEqual({ hash: w.due!.hash, until: expect.closeTo(w.now + SHOW_S, 0), seconds: expect.closeTo(SHOW_S, 0) });
    // Never past the invoice's own end.
    w.now = w.due!.expiresAt - 30;
    expect(await w.orders.show(ORDER_ID)).toEqual({ hash: w.due!.hash, until: w.due!.expiresAt, seconds: 30 });
    // Nor less than a moment.
    w.now = w.due!.expiresAt - 5;
    expect(await w.show()).toMatch(/Try again/);
  });

  /** The phone takes `seconds` to open each message, and `meanwhile` happens while it opens the first. */
  const slowPhone = (w: World, seconds: number, meanwhile: () => Promise<void> = async () => {}) => {
    const { nip44Decrypt } = w.phone;
    let first = true;
    w.phone.nip44Decrypt = async (peer, text) => {
      w.now += seconds;
      if (first) { first = false; await meanwhile(); }
      return nip44Decrypt(peer, text);
    };
  };

  it('anything that comes in during the reveal means no code: the inbox is listened to throughout', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: 'Thanks!' }));
    slowPhone(w, 2, () => w.shopSays(says(w, 'cancelled')));
    expect(await w.show()).toMatch(/Try again/);
    expect(await w.show()).toBe('');
    expect(w.step).toBe('cancelled');
    // Also once everything has been read, while the provider is asked last of all.
    const x = await invoiced(), push = x.requests.push.bind(x.requests);
    let once = true;
    x.requests.push = (...urls: string[]) => { if (once && urls.some((u) => u.includes('/verify/'))) { once = false; void x.shopSays(says(x, 'cancelled')); } return push(...urls); };
    expect(await x.show()).toMatch(/Try again/);
    expect(x.ears).toBe(0);
    // A listener that stops is no listener.
    const y = await invoiced();
    y.requests.push = (...urls: string[]) => { if (urls.some((u) => u.includes('/verify/'))) y.relay(MY_INBOX).down = true; return push(...urls); };
    expect(await y.show()).toMatch(/Try again/);
  });

  it('something that comes in once the listening has begun means no code, even when the reading opens it', async () => {
    const w = await invoiced();
    w.now += 5;
    w.onListen = async () => { w.onListen = undefined; await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now, content: 'Hi' })); };
    expect(await w.show()).toMatch(/Try again/);
    expect(w.orders.conversation(ORDER_ID).map((m) => m.note)).toContain('Hi'); // it was read
    expect(await w.show()).toBe('code');
  });

  it('the reading uses the list that was read when the button was pressed, even if it is looked up again meanwhile', async () => {
    const w = await invoiced();
    w.onListen = async () => {
      w.onListen = undefined;
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX, MY_SECOND], w.now));
      (w.orders as unknown as { ownInbox: null }).ownInbox = null;
      await w.orders.myInbox(w.phone.pubkey);
    };
    w.relay(MY_SECOND).asked = [];
    expect(await w.show()).toBe('code'); // the known limit: don't change the list while an order is open
    expect(w.relay(MY_SECOND).asked).toEqual([]);
  });

  it('a reveal waiting behind a check does nothing once the page has been left', async () => {
    const w = await invoiced(), close = w.orders.pageOpen();
    w.now += 5;
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now }));
    const { nip44Decrypt } = w.phone, held: (() => void)[] = [];
    w.phone.nip44Decrypt = async (peer, text) => { await new Promise<void>((r) => held.push(r)); return nip44Decrypt(peer, text); };
    const checking = w.orders.check(ORDER_ID);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const showing = w.show();
    close();
    w.phone.nip44Decrypt = nip44Decrypt;
    held.forEach((go) => go());
    await checking;
    const asked = w.relay(MY_INBOX).asked.length;
    let listened = false;
    w.onListen = async () => { listened = true; };
    expect(await showing).toBe('');
    expect([w.relay(MY_INBOX).asked.length, listened]).toEqual([asked, false]);
    expect((w.orders as unknown as { reveals: Set<unknown> }).reveals.size).toBe(0); // and it is gone
  });

  it('the buyer’s own copies, sent during the reveal, are no news', async () => {
    const w = new World();
    w.publish(READ, profile([['payment_preference', 'lud16']]));
    await w.place();
    w.now += 60;
    await w.shopSays(says(w, 'pending'));
    expect(await w.show()).toBe('code'); // fetched the invoice, and told the shop and itself
  });

  it('the 90 seconds count from the start of the reading: a slow phone leaves less, and too little is "Try again"', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now }));
    slowPhone(w, 10);
    const start = w.now, r = await w.orders.show(ORDER_ID);
    expect(w.now - start).toBeGreaterThanOrEqual(20);
    expect(r).toMatchObject({ seconds: expect.closeTo(start + SHOW_S - w.now, 0) });
    await w.shopSays(chat({ order: ORDER_ID, to: w.phone.pubkey, at: w.now }));
    slowPhone(w, 45);
    expect(await w.show()).toMatch(/Try again/);
  });

  const shortCancel = (w: World, seconds: number) => { const c = says(w, 'cancelled'); return { ...c, tags: [...c.tags, ['expiration', String(w.now + seconds)]] }; };

  it('a cancellation still good when it was opened stays one, though it runs out before it is taken in', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(shortCancel(w, 20));
    const { signEvent } = w.phone, waiting: (() => void)[] = [];
    w.phone.signEvent = async (t) => { await new Promise<void>((r) => waiting.push(r)); return signEvent(t); };
    const busy = w.orders.say(ORDER_ID, 'Is it blue?');
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    const reading = w.orders.check(ORDER_ID);
    await new Promise((r) => setTimeout(r, 50));
    w.now += 30; // it runs out while the order is busy
    w.phone.signEvent = signEvent;
    waiting.forEach((go) => go());
    await busy;
    await reading;
    expect(w.step).toBe('cancelled');
  });

  it('a message that had run out by the time the phone had opened it counts for nothing', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(shortCancel(w, 15));
    slowPhone(w, 10); // a wrap and its seal: 20 seconds
    expect(await w.show()).toBe('code');
    expect(w.step).toBe('pay');
    expect(await typesSent(w)).not.toContain('14');
  });

  /** A second order, busy with the phone while the first one's code is revealed. */
  /** An order placed before this one and closed since: its later news isn't the reveal's business. */
  const closedOther = (w: World, closed: Partial<OrderRecord> = { receivedAt: w.now }) => {
    const other = '7c1f2f0e-0000-4000-8000-000000000002';
    w.history.add({ ...w.record, orderId: other, attempts: [], outbox: [], cartRev: 'another-cart', shippingStatus: 'shipped', ...closed });
    return other;
  };

  it('A received, B open: a reveal is only ever for B; A’s later news is shown at the next check and never brings a code', async () => {
    const w = await invoiced(), other = closedOther(w);
    expect(w.orders.openOrder(w.phone.pubkey)).toBe(ORDER_ID);
    const asked = w.relay(MY_INBOX).asked.length;
    expect(await w.orders.show(other)).toEqual({ problem: '' }); // a finished order: not even read for
    expect(w.relay(MY_INBOX).asked.length).toBe(asked);
    w.now += 60;
    const pay = [['payment', 'lightning', makeInvoice({ sats: TOTAL, at: w.now, preimage: '44'.repeat(32) })]];
    await w.shopSays(shippingUpdate({ order: other, to: w.phone.pubkey, at: w.now, status: 'delivered' }));
    await w.shopSays(paymentRequest({ order: other, to: w.phone.pubkey, at: w.now, sats: TOTAL, pay }));
    await w.shopSays(statusUpdate({ order: other, to: w.phone.pubkey, at: w.now + 1, status: 'pending' }));
    expect(await w.show()).toBe('code');
    await new Promise((r) => setTimeout(r, 100));
    expect(w.history.get(other)!.shippingStatus).toBe('shipped'); // the reveal took in only B's
    await w.orders.check();
    const a = w.history.get(other)!;
    expect([a.shippingStatus, a.orderStatus, a.request, a.attempts, stepOf(a, w.now), await w.orders.show(other)]).toEqual(['delivered', 'pending', undefined, [], 'received', { problem: '' }]);
    expect(w.orders.openOrder(w.phone.pubkey)).toBe(ORDER_ID);
  });

  it('another order being busy doesn’t hold up this one’s code', async () => {
    const w = await invoiced(), other = closedOther(w);
    w.now += 60;
    await w.shopSays(statusUpdate({ order: other, to: w.phone.pubkey, at: w.now, status: 'completed' }));
    // That order busy with something that takes its time (nothing can be sent for it any more, so held by hand).
    let release = () => {};
    const busy = (w.orders as unknown as { locked: (id: string, job: () => Promise<void>) => Promise<void> }).locked(other, () => new Promise<void>((r) => { release = r; }));
    w.now += 5;
    expect(await Promise.race([w.show(), new Promise((r) => setTimeout(() => r('held up'), 2000))])).toBe('code');
    release();
    await busy;
  });

  it('a provider that already knows it was paid: no code', async () => {
    const w = await invoiced();
    w.pay(0, '');
    expect(await w.show()).toBe('');
    expect(w.step).toBe('reported');
  });

  it('a payment note that has run out isn’t shown any more', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(request(w, { content: 'Pay by Friday', expiration: w.now + 30 }));
    await w.orders.check();
    expect(w.orders.conversation(ORDER_ID).map((m) => m.note)).toContain('Pay by Friday');
    w.now += 31;
    expect(w.orders.conversation(ORDER_ID).map((m) => m.note)).not.toContain('Pay by Friday');
  });

  it('waits while the order is busy with something else, and then reads', async () => {
    const w = await invoiced();
    w.now += 5;
    const { signEvent } = w.phone, waiting: (() => void)[] = [];
    w.phone.signEvent = async (t) => { await new Promise<void>((r) => waiting.push(r)); return signEvent(t); };
    const busy = w.orders.say(ORDER_ID, 'Is it blue?');
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    let shown = '';
    const showing = w.show().then((r) => { shown = r; });
    await w.shopSays(says(w, 'cancelled'));
    await new Promise((r) => setTimeout(r, 50));
    expect(shown).toBe('');
    w.phone.signEvent = signEvent;
    waiting.forEach((go) => go());
    await busy;
    await showing;
    expect([shown, w.step]).toEqual(['', 'cancelled']);
  });

  it('a cancellation, or a message the phone doesn’t open, means no code', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(says(w, 'cancelled'));
    const { nip44Decrypt } = w.phone;
    w.phone.nip44Decrypt = async () => { throw new Error('timeout'); };
    expect(await w.show()).toMatch(/may be more to read/);
    w.phone.nip44Decrypt = nip44Decrypt;
    expect(await w.show()).toBe('');
    expect(w.step).toBe('cancelled');
  });

  it('news that can’t be noted down means no code either', async () => {
    const w = await invoiced();
    w.now += 5;
    await w.shopSays(says(w, 'cancelled'));
    w.storageFull = true;
    expect(await w.show()).toMatch(/QuotaExceededError/);
    w.storageFull = false;
    expect(await w.show()).toBe('');
    expect(w.step).toBe('cancelled');
  });

  it('a newer request counts as soon as it is read, even if it runs out before it is taken in', async () => {
    const w = await invoiced(), old = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { expiration: w.now + 10 }));
    const { signEvent } = w.phone, waiting: (() => void)[] = [];
    w.phone.signEvent = async (t) => { await new Promise<void>((r) => waiting.push(r)); return signEvent(t); };
    const busy = w.orders.say(ORDER_ID, 'Is it blue?');
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    const reading = w.orders.check(ORDER_ID);
    await new Promise((r) => setTimeout(r, 50));
    w.now += 20; // it runs out meanwhile
    w.phone.signEvent = signEvent;
    waiting.forEach((go) => go());
    await busy;
    await reading;
    expect(w.record.request).toMatchObject({ expiresAt: w.now - 10 });
    expect(w.step).toBe('superseded');
    expect(unresolvedOf(w.record)).toMatchObject([{ hash: old.hash }]); // still there, to be settled
    expect(await w.show()).toBe('');
  });

  describe('every inbox relay of the buyer’s has to answer, to the end', () => {
    const gaps: [string, (w: World, on: boolean) => void, RegExp][] = [
      ['one of them is down', (w, on) => { w.relay(MY_SECOND).down = on; }, /no full answer from my-second-inbox\.example\. .*remove it from your message relays in your Nostr app/],
      ['one of them holds more than this TV reads', (w, on) => { w.relay(MY_SECOND).cut = on; }, /more messages than this TV can look through/],
      ['one of them can’t be used from here', (w, on) => { w.publish([DIRECTORY], signed(w.buyerSk, 10050, [MY_INBOX, MY_SECOND, ...(on ? ['ws://old.example'] : [])].map((r) => ['relay', r]), '', w.now + (on ? 0 : 1))); (w.orders as unknown as { ownInbox: null }).ownInbox = null; }, /names old\.example, which this TV can’t read/],
    ];
    const two = (w: World) => w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX, MY_SECOND]));
    it.each(gaps)('%s: no code, until it is read', async (_name, gap, why) => {
      const w = await invoiced(two);
      expect(w.step).toBe('pay');
      w.now += 5;
      gap(w, true);
      expect(await w.show()).toMatch(why);
      gap(w, false);
      expect(await w.show()).toBe('code');
    });
    it.each(gaps)('%s: no invoice is fetched, but a cancellation counts', async (_name, gap, why) => {
      const w = new World();
      w.publish(READ, profile([['payment_preference', 'lud16']]));
      two(w);
      await w.place();
      await w.shopSays(says(w, 'pending'));
      gap(w, true);
      expect(await w.orders.check()).toMatch(why);
      expect([w.step, w.provider.invoices, w.record.attempts]).toEqual(['answered', [], []]);
      w.now += 5;
      await w.shopSays(says(w, 'cancelled'));
      expect(await w.orders.check()).toMatch(why);
      expect(w.step).toBe('cancelled');
    });
    it('nor does a code stay when it can’t be found out where that inbox is', async () => {
      const w = await invoiced();
      w.now += 5;
      (w.orders as unknown as { ownInbox: null }).ownInbox = null; // looked up more than an hour ago
      for (const u of [...READ, DIRECTORY]) w.relay(u).down = true;
      expect(await w.show()).toMatch(/Couldn’t check where you receive private messages/);
    });
    it('a dead relay taken off the list isn’t missed any more', async () => {
      const w = await invoiced(two);
      w.relay(MY_SECOND).down = true;
      expect(await w.show()).toMatch(/no full answer/);
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX], w.now));
      expect(await w.show()).toBe('code');
    });
    it('an older list that a relay still has never takes a relay off the newest one, not even after a restart', async () => {
      const w = await invoiced(two);
      w.relay(MY_SECOND).down = true;
      w.now += 5;
      // A relay that hasn't heard of the newer list; then none that has a list at all.
      for (const older of [() => w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX], NOW - 2000)), () => w.drop(10050, w.phone.pubkey)]) {
        older();
        for (const restarted of [false, true]) {
          if (restarted) w.restart();
          expect(await w.show()).toMatch(/no full answer from my-second-inbox\.example/);
        }
      }
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX], w.now));
      expect(await w.show()).toBe('code');
    });
    it('of two lists from the same second, the one with the lower id counts, whichever comes first', async () => {
      for (const first of [DIRECTORY, READ[0]!]) {
        const w = new World(), at = NOW - 500;
        // Two lists signed in the same second: the one naming both relays has the lower id.
        let both: NostrEvent, one: NostrEvent, n = 0;
        do { both = signed(w.buyerSk, 10050, [['relay', MY_INBOX], ['relay', MY_SECOND]], String(n++), at); one = signed(w.buyerSk, 10050, [['relay', MY_INBOX]], '', at); } while (both.id > one.id);
        w.publish([first], one);
        w.publish([first === DIRECTORY ? READ[0]! : DIRECTORY], both);
        w.publish(READ, profile([['payment_preference', 'lud16']]));
        await w.place();
        w.now += 60;
        await w.shopSays(says(w, 'pending'));
        w.relay(MY_SECOND).down = true;
        expect(await w.show()).toMatch(/no full answer from my-second-inbox\.example/);
      }
    });
    it('a newer list is saved as soon as it is seen, also one with a relay this TV can’t read', async () => {
      const w = await invoiced();
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX, 'ws://old.example'], w.now));
      (w.orders as unknown as { ownInbox: null }).ownInbox = null;
      expect(await w.show()).toMatch(/names old\.example/);
      expect(JSON.parse(w.disk.get(`list:${w.phone.pubkey}`)!)).toMatchObject({ urls: [MY_INBOX, 'ws://old.example'] });
    });
    it('a newer list that can’t be saved on the TV means no code until it is', async () => {
      const w = await invoiced(), list = w.deps.listStore!, { save } = list;
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX, MY_SECOND], w.now));
      (w.orders as unknown as { ownInbox: null }).ownInbox = null;
      list.save = () => { throw new Error('QuotaExceededError'); };
      expect(await w.show()).toMatch(/couldn’t save which relays your inbox is on/);
      w.now += 5;
      await w.shopSays(says(w, 'cancelled'));
      expect(await w.orders.check()).toMatch(/couldn’t save/); // what is read still counts
      expect(w.step).toBe('cancelled');
      list.save = save;
      expect(await w.orders.check()).toBe('');
      expect(JSON.parse(w.disk.get(`list:${w.phone.pubkey}`)!)).toMatchObject({ urls: [MY_INBOX, MY_SECOND] });
    });
    it('a list with nothing this TV can read says what it names', async () => {
      const w = new World();
      w.publish([DIRECTORY], inboxList(w.buyerSk, ['ws://old.example', 'wss://192.168.1.5']));
      expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/names only old\.example, 192\.168\.1\.5, which this TV can’t read/) });
    });
    it('a list with a relay this TV can’t read: no order, and it says which', async () => {
      const w = new World();
      w.publish([DIRECTORY], inboxList(w.buyerSk, [MY_INBOX, 'ws://old.example']));
      expect(await w.place()).toMatchObject({ state: 'refused', reason: expect.stringMatching(/names old\.example, which this TV can’t read.*Nothing was sent/) });
      expect(w.history.records).toEqual([]);
    });
  });

  it('reading again finds a cancellation and new terms, also in a wrap dated two days back', async () => {
    for (const news of ['cancelled', 'superseded'] as const) {
      const w = await invoiced();
      w.now += 30;
      await w.shopSays(news === 'cancelled' ? says(w, 'cancelled') : request(w, { sats: TOTAL + 1 }));
      w.relay(MY_INBOX).asked = [];
      expect(await w.show()).toBe('');
      expect(w.step).toBe(news);
      expect(w.relay(MY_INBOX).asked).toMatchObject([{ since: Math.floor(w.record.createdAt - WRAP_BACKDATE_S) }]);
    }
  });

  const logins = (w: World) => w.phone.calls.filter((c) => c === 'sign:22242').length;

  it('an inbox that wants a login: the phone is asked once per connection (the reading’s and the listener’s) while the page is open, however often the code is shown', async () => {
    const w = new World();
    w.relay(MY_INBOX).wantsLogin = true;
    w.publish(READ, profile([['payment_preference', 'lud16']]));
    await w.place();
    await w.shopSays(says(w, 'pending'));
    w.phone.calls.length = 0;
    const close = w.orders.pageOpen();
    expect(await w.orders.check(ORDER_ID)).toBe('');
    for (let i = 0; i < 10; i++) { w.now += 20; expect(await w.show()).toBe('code'); }
    expect(logins(w)).toBe(2);
    await w.shopSays(says(w, 'cancelled'));
    expect(await w.show()).toBe('');
    expect(w.step).toBe('cancelled');
    expect(w.lines.size).toBe(1);
    close();
    expect(w.lines.size).toBe(0);
  });

  it('the connection is lost: the next press logs in again', async () => {
    const w = await invoiced((x) => { x.relay(MY_INBOX).wantsLogin = true; });
    const close = w.orders.pageOpen();
    await w.orders.check(ORDER_ID);
    w.lines.clear();
    w.phone.calls.length = 0;
    expect(await w.show()).toBe('code');
    expect(logins(w)).toBe(2); // the reading's connection again, and the listener's first
    w.lines.clear();
    w.phone.calls.length = 0;
    expect(await w.show()).toBe('code');
    expect(logins(w)).toBe(1);
    close();
  });

  it('without an order’s page open no connection is left, and signing out closes them all the same', async () => {
    const w = await invoiced((x) => { x.relay(MY_INBOX).wantsLogin = true; });
    expect(w.lines.size).toBe(0);
    const close = w.orders.pageOpen();
    await w.orders.check(ORDER_ID);
    expect(w.lines.size).toBe(1);
    w.orders.forget();
    expect(w.lines.size).toBe(0);
    close();
  });

  it('an agreed request without an invoice goes on from what is stored, without a new message', async () => {
    const w = new World();
    await w.place();
    w.now += 60;
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    // The power goes right after the yes was stored.
    w.history.update(ORDER_ID, { agreedSats: TOTAL + 700, request: { ...w.record.request!, answer: 'agreed' } });
    w.restart();
    w.relay(MY_INBOX).events = []; // and no relay has the request any more
    await w.orders.check();
    expect(w.due).toMatchObject({ amountSats: TOTAL + 700 });
  });

  it('an invoice that couldn’t be had is asked for again when the buyer says so, not by itself', async () => {
    const w = new World();
    w.publish(READ, profile([['payment_preference', 'lud16']]));
    await w.place();
    await w.shopSays(says(w, 'pending'));
    w.provider.down = true;
    await w.orders.check();
    expect(w.step).toBe('stuck');
    w.provider.down = false;
    await w.orders.check();
    expect([w.step, w.provider.invoices.length]).toEqual(['stuck', 0]);
    await w.orders.retry(ORDER_ID);
    expect(w.step).toBe('pay');
  });
});

describe('"Paid" means the agreed amount, proven', () => {
  it('another amount is put side by side with what was agreed, and no more invoices follow', async () => {
    const w = await invoiced(), first = w.due!;
    w.now += 5;
    await w.shopSays(request(w, { sats: TOTAL + 700, pay: [['payment', 'lightning', 'till@wallet.example']] }));
    await w.orders.check();
    await w.orders.answerPrice(ORDER_ID, w.record.request!.id, 'agreed');
    w.pay(0); // the old code, after agreeing to the new price
    await w.orders.work();
    expect(provenOf(w.record).map((a) => a.hash)).toEqual([first.hash]);
    expect([w.step, progress(w.record)]).toEqual(['paid-other', 'Paid, but not the agreed amount']);
    w.now += 700;
    await w.orders.check();
    await w.orders.retry(ORDER_ID);
    expect([w.step, w.record.attempts.length]).toEqual(['paid-other', 1]);
    // What the shop says about the order doesn't turn it into "Paid".
    await w.shopSays(says(w, 'completed'));
    await w.orders.check();
    expect(progress(w.record)).toBe('Paid, but not the agreed amount');
  });
  it('the shop’s progress is shown as its progress', async () => {
    for (const [status, shown] of [['processing', 'Being prepared'], ['completed', 'Completed'], ['confirmed', 'Payment confirmed by the shop']] as const) {
      const w = new World();
      await w.place();
      await w.shopSays(says(w, status));
      await w.orders.check();
      expect(w.step).toBe(status === 'completed' ? 'completed' : 'moved-on');
      expect(progress(w.record), status).toBe(shown);
    }
  });
});

describe('order records', () => {
  const opened = (all: unknown) => new OrderHistory({ load: () => all, save: () => {} }).open({ held: true });
  it('from older versions: practice stays practice, a live one needs checking and is never dropped', () => {
    const old = { orderId: 'o', merchant: MERCHANT, buyer: 'b', market: 'conduit', createdAt: 1, totalSats: 5, lines: [], mode: 'live', invoice: 'lnbc1', paid: true, receiptSent: true };
    const kept = { orderId: 'o', merchant: MERCHANT, buyer: 'b', createdAt: 1, totalSats: 5, lines: [], mode: 'unclear', stage: 'sending', pays: 'shop-request', outbox: [], attempts: [] };
    for (const all of [[old, { junk: 1 }, null], { v: 2, orders: [old] }, { orders: [old] }, { v: 3, orders: [{ ...old, outbox: 'damaged' }] }]) expect(opened(all).records).toEqual([kept]);
    const h = opened([old, { ...old, orderId: 'p', mode: 'dry-run' }]);
    expect(h.records.map((r) => progress(r))).toEqual(['Needs checking', 'Not sent']);
    expect(h.records.some(hasWork)).toBe(false);
    expect(() => h.remove('o')).toThrow(/Only practice/);
    h.remove('p');
    expect(h.records).toHaveLength(1);
    expect(opened({ v: 3, orders: [{ orderId: 'x' }, 3], intents: 'no' }).records).toEqual([]);
    // One damaged invoice: that order needs checking, and the others load as they were.
    const fine = { ...kept, orderId: 'q', mode: 'live' };
    expect(opened({ v: 3, orders: [{ ...kept, mode: 'live', attempts: [null] }, fine] }).records).toEqual([kept, fine]);
    // A test version of v3 kept a deadline on the invoice: it is read without it.
    const attempt = { hash: 'h', invoice: 'lnbc1', amountSats: 5, expiresAt: 9, offeredAt: 1, payee: 'p' };
    expect(opened({ v: 3, orders: [{ ...kept, mode: 'live', attempts: [{ ...attempt, showUntil: 8 }] }] }).records[0]!.attempts).toEqual([attempt]);
  });

  it('the original data of an older version is put aside as it was, once', () => {
    const disk = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) });
    try {
      const open = () => new OrderHistory(localHistoryStore('orders')).open({ held: true }), old = JSON.stringify({ v: 2, orders: [{ orderId: 'o', merchant: MERCHANT, buyer: 'b', lines: [], totalSats: 5, mode: 'live', cartRev: 'r', attempts: [{ hash: 'h' }] }] });
      open().intend(MERCHANT, 'r');
      expect([...disk.keys()]).toEqual(['orders']); // nothing old: nothing to put aside
      disk.set('orders', old);
      open().intend(MERCHANT, 'r');
      expect(JSON.parse(disk.get('orders')!)).toMatchObject({ v: 3, orders: [{ orderId: 'o', mode: 'unclear' }] });
      expect(disk.get('orders-old')).toBe(old);
      open();
      disk.set('orders', '[]');
      open();
      expect(disk.get('orders-old')).toBe(old);
    } finally { vi.unstubAllGlobals(); }
  });

  it('only practice orders make room for new ones, however old or finished the others are', async () => {
    const w = new World();
    await w.place();
    const base = { ...w.record, outbox: [], createdAt: 1 };
    const h = new OrderHistory().open({ held: true });
    const add = (n: string, over: Partial<OrderRecord>) => h.add({ ...base, orderId: n, cartRev: n, ...over });
    add('waiting', {});
    add('delivered', { shippingStatus: 'delivered' });
    add('cancelled', { cancelled: 'buyer' });
    add('old', { mode: 'unclear' });
    for (let i = 0; i < MAX_PRACTICE + 5; i++) add(`practice ${i}`, { mode: 'dry-run' });
    expect(h.records).toHaveLength(MAX_PRACTICE + 4);
    expect(h.records.slice(-4).map((r) => r.orderId)).toEqual(['old', 'cancelled', 'delivered', 'waiting']);
  });

  it('can’t be read or changed without the lock', async () => {
    const w = new World();
    await w.place();
    const { record } = w, disk = w.disk.get('orders');
    const lock = { held: true }, h = new OrderHistory({ load: () => JSON.parse(disk!) as unknown, save: () => { throw new Error('written'); } });
    const no = /already open in another window/;
    const everything = () => {
      for (const go of [() => h.get(ORDER_ID), () => h.add({ ...record, orderId: 'n' }), () => h.update(ORDER_ID, {}), () => h.remove(ORDER_ID), () => h.remove('p'), () => h.intend(MERCHANT, 'r')]) expect(go).toThrow(no);
    };
    everything();
    expect(h.records).toEqual([]);
    expect(() => h.open({ held: false })).toThrow(no);
    expect(h.records).toEqual([]);
    h.open(lock);
    expect(h.get(ORDER_ID)).toEqual(record);
    lock.held = false;
    everything();
  });
});
