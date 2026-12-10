/** Giving messages to relays and reading the buyer's inbox, over real sockets on this machine. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSecretKey } from 'nostr-tools/pure';
import { createRumor, giftWrap } from '../src/lib/nostr/giftwrap';
import { believable, makeMailbox } from '../src/lib/nostr/mailbox';
import { findInbox } from '../src/lib/nostr/inbox';
import { OrderingOffError } from '../src/lib/ordering';
import { MERCHANT, MERCHANT_SK, fakeSigner, signed } from './helpers/fakes';
import { LocalNet } from './helpers/servers';

const A = 'wss://a.example', B = 'wss://b.example', C = 'wss://c.example';
let net: LocalNet;
const box = (o: Parameters<typeof makeMailbox>[0] = {}) => makeMailbox({ ordering: true, webSocket: net.WebSocket, waitMs: 600, graceMs: 100, ...o });
const buyer = fakeSigner();
const wrap = () => giftWrap(createRumor({ kind: 14, created_at: 1, content: 'hi', tags: [['p', MERCHANT]] }, buyer.pubkey), MERCHANT, buyer);
beforeEach(() => { net = new LocalNet(); });
afterEach(() => net.close());

describe('giving a message to relays', () => {
  it('says which took it: refusals, silence and dead relays are not delivery', async () => {
    const a = await net.relay(A);
    await net.relay(B, { refuse: 'blocked: no' });
    await net.deadRelay(C);
    await net.relay('wss://mute.example', { mute: true });
    const w = await wrap();
    const d = await box().put([A, B, C, 'wss://mute.example'], w);
    expect(d.accepted).toEqual([A]);
    expect(d.refused.map((r) => r.url).sort()).toEqual([B, C, 'wss://mute.example']);
    // Sent again after a lost answer: the relay already has this very one, so that counts.
    expect((await box().put([A], w)).accepted).toEqual([A]);
    expect(a.events).toHaveLength(1);
  });

  it('logs in to a shop’s relay with a throwaway key, never the buyer’s', async () => {
    const a = await net.relay(A, { loginToWrite: true });
    buyer.calls.length = 0;
    const w = await wrap();
    buyer.calls.length = 0;
    expect((await box().put([A], w)).accepted).toEqual([A]);
    expect(a.logins).toHaveLength(1);
    expect(a.logins).not.toContain(buyer.pubkey);
    expect(buyer.calls).toEqual([]);
  });

  it('carries gift wraps only, and nothing at all while ordering is off', async () => {
    const a = await net.relay(A);
    for (const kind of [1, 14, 16, 17, 13]) await expect(box().put([A], signed(MERCHANT_SK, kind, []))).rejects.toThrow(/1059/);
    await expect(makeMailbox({ webSocket: net.WebSocket }).put([A], await wrap())).rejects.toThrow(OrderingOffError);
    expect(a.frames).toEqual([]);
  });
});

describe('asking relays', () => {
  const list = signed(MERCHANT_SK, 10050, [['relay', 'wss://inbox.example']]);
  it('tells "there is none" from "couldn’t find out"', async () => {
    const a = await net.relay(A);
    await net.relay(B);
    await net.deadRelay(C);
    expect(await findInbox(box(), [A, B, C], MERCHANT)).toEqual({ state: 'none' });
    expect(await findInbox(box(), [A, C, 'wss://elsewhere.example'], MERCHANT)).toEqual({ state: 'unreadable' });
    a.events.push(list);
    expect(await findInbox(box(), [A, B, C], MERCHANT)).toEqual({ state: 'ok', relays: ['wss://inbox.example'] });
  });

  it('doesn’t wait long for one silent relay, and doesn’t count it as an answer', async () => {
    (await net.relay(A)).events.push(list);
    await net.relay(B);
    await net.relay(C, { mute: true });
    const started = Date.now();
    const r = await box({ waitMs: 5000 }).ask([A, B, C], [{ kinds: [10050] }]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r).toMatchObject({ asked: 3, events: [{ id: list.id }] });
    expect(r.answered.sort()).toEqual([A, B]);
    expect(believable(r)).toBe(true);
  });

  it('drops forged events', async () => {
    (await net.relay(A)).events.push({ ...list, content: 'changed' });
    expect((await box().ask([A], [{ kinds: [10050] }])).events).toEqual([]);
  });

  it('logs in as the buyer only to read the buyer’s own inbox', async () => {
    const a = await net.relay(A, { loginToRead: true });
    a.events.push(signed(generateSecretKey(), 1059, [['p', buyer.pubkey]]));
    const filter = [{ kinds: [1059], '#p': [buyer.pubkey] }];
    expect((await box().ask([A], filter)).failed).toMatchObject([{ url: A, reason: expect.stringMatching(/^auth-required/) }]);
    expect(a.logins).toEqual([]);
    expect((await box().ask([A], filter, (t) => buyer.signEvent(t))).events).toHaveLength(1);
    expect(a.logins).toEqual([buyer.pubkey]);
  });
});
