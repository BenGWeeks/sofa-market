import { nip19 } from 'nostr-tools';
import { describe, expect, it, vi } from 'vitest';
import { Dispatcher } from '../src/lib/market/dispatch';
import { orderMessage } from '../src/lib/market/gamma';
import { recordFromDraft } from '../src/lib/market/history';
import { Orders } from '../src/lib/market/orders';
import { marketplaceOf, phoneLink } from '../src/lib/market/phone';
import { publishToRelays } from '../src/lib/nostr/relays';
import { readConfig } from '../src/lib/config';
import { makeMailbox } from '../src/lib/nostr/mailbox';
import { createRumor, giftWrap } from '../src/lib/nostr/giftwrap';
import { ORDERING, OrderingOffError } from '../src/lib/ordering';
import { DEFAULT_PREIMAGE, makeInvoice, sha256 } from './helpers/invoice';
import { MERCHANT, fakeSigner, sampleProduct, signed, MERCHANT_SK } from './helpers/fakes';
import { DIRECTORY, ORDER_ID, READ, World } from './helpers/world';

describe('ordering is switched off', () => {
  it('is off in a normal build', () => {
    expect(ORDERING).toBe(false);
  });

  it('the dispatcher cannot be switched to live, and refuses to send: nothing is signed or published', async () => {
    const d = new Dispatcher(), w = new World();
    const mailbox = { ask: vi.fn(), ownInbox: vi.fn(), put: vi.fn() }, publish = vi.fn();
    expect(d.goLive(true)).toBe(false);
    const order = orderMessage(await w.draft());
    const parties = { buyer: w.phone.pubkey, shop: MERCHANT };
    const wrap = await giftWrap(createRumor(order, w.phone.pubkey), MERCHANT, w.phone);
    w.phone.calls.length = 0;
    for (const forced of [false, true]) {
      if (forced) d.mode = 'live'; // even if something forced it
      await expect(d.wrap(order, parties, w.phone, 'live')).rejects.toThrow(OrderingOffError);
      await expect(d.deliver(wrap, { recipient: MERCHANT, buyer: w.phone.pubkey, relays: ['wss://r.example'] }, mailbox, 'live')).rejects.toThrow(OrderingOffError);
      await expect(d.shareNote({ kind: 1, created_at: 1, content: '', tags: [] }, w.phone, publish, ['wss://r.example'])).rejects.toThrow(OrderingOffError);
    }
    expect(w.phone.calls).toEqual([]);
    expect(mailbox.put).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('a whole checkout comes to nothing: no signature, no message, no invoice, and no live order', async () => {
    for (const forced of [false, true]) {
      const w = new World(), dispatcher = new Dispatcher();
      if (forced) dispatcher.mode = 'live';
      const orders = new Orders({ dispatcher, history: w.history, mailbox: w.mailbox, relays: READ, marketRelays: [], directories: [DIRECTORY], check: w.check, fetch: w.fetch, account: () => ({ signer: w.phone, pubkey: w.phone.pubkey }), rates: () => w.rates, refreshRates: async () => w.rates, now: () => w.now });
      const r = await orders.place(w.form(), await w.draft(), w.cartLines);
      expect(r.state).toBe(forced ? 'refused' : 'practice');
      // Nor does a live order left over from another build get going again.
      if (!w.history.get(ORDER_ID)) w.history.add(recordFromDraft(await w.draft(), 'live', 'shop-request', 'rev-1', [{ what: 'order', to: 'shop', wrap: await giftWrap(createRumor(orderMessage(await w.draft()), w.phone.pubkey), MERCHANT, w.phone) }]));
      w.phone.calls.length = 0;
      await orders.work();
      await orders.work(ORDER_ID);
      // Not even with everything there to follow up: an invoice offered, a shop asking, a receipt owed.
      if (forced) {
        const invoice = makeInvoice({ sats: 5, at: w.now, preimage: DEFAULT_PREIMAGE }), hash = sha256(Buffer.from(DEFAULT_PREIMAGE, 'hex'));
        w.history.update(ORDER_ID, { stage: 'sent', answered: true, attempts: [{ hash, invoice, amountSats: 5, offeredAt: w.now, expiresAt: w.now + 600, payee: '' }] });
      }
      const follow = [() => orders.say(ORDER_ID, 'Hi'), () => orders.cancel(ORDER_ID), ...(forced ? [() => orders.sayPaid(ORDER_ID, w.current!.hash), () => orders.prove(ORDER_ID, DEFAULT_PREIMAGE)] : [])];
      for (const go of follow.reverse()) await expect(go()).rejects.toThrow();
      await orders.work(ORDER_ID);
      expect(w.phone.calls).toEqual([]);
      expect(w.requests).toEqual([]);
      for (const relay of w.relays.values()) expect(relay.received).toEqual([]);
    }
  });

  it('the mailbox won’t carry anything either', async () => {
    const opened = vi.fn();
    const webSocket = class { constructor() { opened(); throw new Error('no'); } } as unknown as typeof WebSocket;
    await expect(makeMailbox({ webSocket }).put(['wss://r.example'], signed(MERCHANT_SK, 1059, []))).rejects.toThrow(OrderingOffError);
    expect(opened).not.toHaveBeenCalled();
  });

  it('will not publish to a relay, whoever asks', async () => {
    await expect(publishToRelays(['wss://relay.damus.io'], signed(MERCHANT_SK, 1, []))).rejects.toThrow(OrderingOffError);
  });
});

describe('buy on your phone', () => {
  const p = (over = {}) => sampleProduct({ client: '', d: 'p1', tags: [], ...over });

  it('names a marketplace only when the listing shows where it came from', () => {
    expect(marketplaceOf(p({ d: 'product_1796847330321_tdmco' }))).toBe('plebeian');
    expect(marketplaceOf(p({ client: 'Plebeian Market' }))).toBe('plebeian');
    expect(marketplaceOf(p({ client: 'Conduit Merchant Portal' }))).toBe('conduit');
    expect(marketplaceOf(p({ client: 'Shopstr' }))).toBe('shopstr');
    expect(marketplaceOf(p({ tags: ['mugs', 'shopstr'] }))).toBe('shopstr');
    // Another app's listing, even one copying an id or a tag, isn't theirs.
    for (const no of [p(), p({ client: 'Barattolo', tags: ['shopstr'] }), p({ client: 'Postilla', d: 'product_1796847330321_tdmco' }), p({ client: 'not plebeian market' }), p({ d: 'product_1' }), p({ client: 'Conduits' })]) expect(marketplaceOf(no)).toBeNull();
  });

  it('opens the listing on that marketplace’s own site', () => {
    const open = (over = {}) => phoneLink(p(over));
    expect(open({ client: 'Plebeian Market' })).toEqual({ text: `https://plebeian.market/products/${'e'.repeat(64)}`, marketplace: 'Plebeian Market' });
    for (const [client, start] of [['Conduit Merchant', 'https://shop.conduit.market/products/'], ['Shopstr', 'https://shopstr.market/listing/']] as const) {
      const { text } = open({ client });
      expect(text.startsWith(start)).toBe(true);
      expect(nip19.decode(text.slice(start.length)).data).toMatchObject({ kind: 30402, pubkey: MERCHANT, identifier: 'p1' });
    }
  });

  it('otherwise gives a plain Nostr link, with relays to find it on', () => {
    const link = phoneLink(p(), ['wss://a.example', 'wss://b.example', 'wss://c.example']);
    expect(link.marketplace).toBeNull();
    expect(link.text).toMatch(/^nostr:naddr1[0-9a-z]+$/);
    expect(nip19.decode(link.text.slice(6)).data).toEqual({ kind: 30402, pubkey: MERCHANT, identifier: 'p1', relays: ['wss://a.example', 'wss://b.example'] });
  });

  it('hands the phone a configured relay exactly as written, query and trailing slash included', () => {
    const relays = readConfig({ VITE_READ_RELAYS: 'wss://relay.example/inbox/?tenant=shop, wss://b.example' }).readRelays;
    expect(nip19.decode(phoneLink(p(), relays).text.slice(6)).data).toMatchObject({ relays: ['wss://relay.example/inbox/?tenant=shop', 'wss://b.example'] });
  });

  it('gives a link by id only if it reads back as exactly that id; otherwise a link to the exact event', () => {
    const exact = (d: string) => {
      for (const client of ['', 'Shopstr', 'Conduit Merchant']) {
        const link = phoneLink(p({ d, client }), ['wss://a.example']);
        expect(link.marketplace).toBeNull();
        expect(nip19.decode(link.text.slice(6))).toMatchObject({ type: 'nevent', data: { id: 'e'.repeat(64), author: MERCHANT, kind: 30402, relays: ['wss://a.example'] } });
      }
    };
    exact('é'.repeat(128)); // 128 characters, but 256 bytes: one too many for the format
    exact('x'.repeat(256));
    exact('\ufeffp1'); // read back, this would be "p1": another listing
    exact('p1\ud800'); // half a character
    for (const d of ['é'.repeat(127), 'x'.repeat(255), 'p1\ufeff', ' p1 ', '品物']) {
      const { data } = nip19.decode(phoneLink(p({ d })).text.slice(6));
      expect((data as { identifier: string }).identifier, d).toBe(d);
    }
    // Plebeian's pages go by event id, so any listing id will do.
    expect(phoneLink(p({ d: '\ufeffp1', client: 'Plebeian' })).marketplace).toBe('Plebeian Market');
  });

  it('cannot be broken out of by a strange id', () => {
    const d = '"><script>/../?x#y';
    const { text } = phoneLink(p({ client: 'Shopstr', d }));
    expect(text).toMatch(/^https:\/\/shopstr\.market\/listing\/naddr1[0-9a-z]+$/);
  });
});
