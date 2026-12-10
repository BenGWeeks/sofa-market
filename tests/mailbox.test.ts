/** Giving messages to relays and reading the buyer's inbox, over real sockets on this machine. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createRumor, giftWrap, unwrap } from '../src/lib/nostr/giftwrap';
import { believable, makeMailbox } from '../src/lib/nostr/mailbox';
import { findInbox, inboxRelays, urlsOf } from '../src/lib/nostr/inbox';
import { OrderingOffError } from '../src/lib/ordering';
import { MERCHANT, MERCHANT_SK, fakeSigner, signed } from './helpers/fakes';
import { conversationKey, open44, openIndependently, schnorrOk } from './helpers/independent';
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
    // A clear no, or never sent: it isn't there. Sent and no answer: it may be.
    expect(Object.fromEntries(d.refused.map((r) => [r.url, !!r.unclear]))).toEqual({ [B]: false, [C]: false, 'wss://mute.example': true });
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

  it('asks once connected, and before each try, whether it is still to go', async () => {
    const a = await net.relay(A, { loginToWrite: true }), w = await wrap();
    let go = true, asked = 0;
    class GoneWhileConnecting extends net.WebSocket { constructor(url: string | URL) { super(url); go = false; } }
    expect(await box({ webSocket: GoneWhileConnecting }).put([A], w, () => (asked++, go))).toEqual({ accepted: [], refused: [{ url: A, reason: expect.stringMatching(/^stopped/) }] });
    expect([asked, a.published]).toEqual([1, []]);
    // Asked again before the try that follows a login.
    let n = 0;
    expect((await box().put([A], w, () => ++n < 2)).accepted).toEqual([]);
    // The first try met "log in first"; the one after the login never went.
    expect([n, a.logins.length, a.published.length, a.events]).toEqual([2, 1, 1, []]);
    expect((await box().put([A], w, () => true)).accepted).toEqual([A]);
  });

  it('reads a relay’s no by its exact NIP-01 prefix: anything else may mean it kept it', async () => {
    const cases: [string, { unclear: boolean; logins: number }][] = [
      ['blocked: no', { unclear: false, logins: 0 }],
      ['auth-required please log in', { unclear: true, logins: 0 }], // not the NIP-42 form: no login, and not a clear no
      ['duplicate content rejected by policy', { unclear: true, logins: 0 }], // not "duplicate:": not delivered
      ['we are busy', { unclear: true, logins: 0 }],
      ['blocked', { unclear: true, logins: 0 }], // no colon: not the NIP-01 form
    ];
    for (const [i, [refuse, want]] of cases.entries()) {
      const url = `wss://r${i}.example`, a = await net.relay(url, { refuse }), w = await wrap();
      const d = await box().put([url], w);
      expect([d.accepted, !!d.refused[0]?.unclear, a.logins.length], refuse).toEqual([[], want.unclear, want.logins]);
    }
    // "auth-required" not in the NIP-01 form, from a relay that does want a login: no login, and unclear.
    const c = await net.relay(C, { loginToWrite: true, loginFirst: 'auth-required please log in' });
    const e = await box().put([C], await wrap());
    expect([e.accepted, !!e.refused[0]?.unclear, c.logins.length]).toEqual([[], true, 0]);
    // After a login, a clear no is a clear no.
    const b = await net.relay(B, { loginToWrite: true, refuse: 'blocked: wait' });
    const d = await box().put([B], await wrap());
    expect([d.accepted, !!d.refused[0]?.unclear, b.logins.length]).toEqual([[], false, 1]);
  });

  it('takes "duplicate" as delivered after a login too', async () => {
    const a = await net.relay(A, { loginToWrite: true }), w = await wrap();
    // It took the message, but its answer got lost: the next try has to log in again.
    a.events.push(w);
    expect(await box().put([A], w)).toEqual({ accepted: [A], refused: [] });
    expect(a.logins).toHaveLength(1);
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
    expect(await findInbox(box(), [A, B, C], MERCHANT)).toMatchObject({ state: 'ok', relays: ['wss://inbox.example'], unread: [], list: { id: list.id, at: list.created_at, urls: ['wss://inbox.example'] } });
    // What else is in the list is named, not passed over: the shop may write there too.
    const mixed = signed(MERCHANT_SK, 10050, ['wss://inbox.example/', 'ws://plain.example', 'wss://192.168.1.5', 'WSS://Inbox.example', 'not a relay', ...Array.from({ length: 6 }, (_, i) => `wss://r${i}.example`)].map((r) => ['relay', r]));
    expect(inboxRelays(urlsOf(mixed))).toEqual({ relays: ['wss://inbox.example', ...Array.from({ length: 5 }, (_, i) => `wss://r${i}.example`)], unread: ['ws://plain.example', 'wss://192.168.1.5', 'wss://r5.example'] });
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

  it('reads a long inbox to the end, page by page, and says when it had to stop', async () => {
    const a = await net.relay(A, { page: 4 });
    // Ten messages, three of them in the same second: more than fit in one page with their neighbours.
    const times = [50, 40, 40, 40, 30, 20, 20, 10, 9, 8];
    a.events.push(...times.map((at, i) => signed(generateSecretKey(), 1059, [['p', buyer.pubkey]], String(i), at)));
    const filter = [{ kinds: [1059], '#p': [buyer.pubkey] }], login = (t: Parameters<typeof buyer.signEvent>[0]) => buyer.signEvent(t);
    const r = await box().ownInbox().read([A], filter, login);
    expect(r.events.map((e) => e.content).sort()).toEqual(times.map((_, i) => String(i)));
    expect(r.cut).toBe(false);
    expect((await box({ maxEvents: 5 }).ownInbox().read([A], filter, login))).toMatchObject({ cut: true, events: { length: 5 } });
    expect((await box().ask([A], filter)).events).toHaveLength(4); // one page: only your own inbox is worth that
  });

  it('says so when one second holds more messages than a page: the rest of them is out of reach', async () => {
    const a = await net.relay(A, { page: 5 }), at = (n: number, t: number) => a.events.push(...Array.from({ length: n }, () => signed(generateSecretKey(), 1059, [['p', buyer.pubkey]], '', t)));
    const read = () => box().ownInbox().read([A], [{ kinds: [1059], '#p': [buyer.pubkey] }], (t) => buyer.signEvent(t));
    // As this TV is built: it doesn't know the relay's page size.
    at(6, 40);
    expect(await read()).toMatchObject({ cut: true, events: { length: 5 } });
    a.events.length = 0;
    at(5, 40); at(3, 30);
    expect(await read()).toMatchObject({ cut: true });
    a.events.splice(0, 1); // one that fits
    expect(await read()).toMatchObject({ cut: false, events: { length: 7 } });
    // A small inbox that ends in a busy second isn't a full page.
    a.options.page = undefined;
    a.events.length = 0;
    at(3, 40); at(6, 30);
    expect(await read()).toMatchObject({ cut: false, events: { length: 9 } });
    a.events.length = 0;
    at(1, 30);
    expect(await read()).toMatchObject({ cut: false, events: { length: 1 } });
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
    expect((await box().ownInbox().read([A], filter, (t) => buyer.signEvent(t))).events).toHaveLength(1);
    expect(a.logins).toEqual([buyer.pubkey]);
  });

  it('waits for the relays that matter, however many others have answered', async () => {
    await net.relay(A); await net.relay(B);
    await net.relay(C, { mute: true });
    const none = [{ kinds: [10050] }], m = box({ waitMs: 400, graceMs: 20 });
    const timed = async (must: string[]) => { const t = Date.now(); const r = await m.ask([A, B, C], none, must); return { ms: Date.now() - t, failed: r.failed.length }; };
    expect((await timed([A])).ms).toBeLessThan(300);
    expect(await timed([C])).toMatchObject({ ms: expect.toSatisfy((ms: number) => ms >= 390), failed: 1 });
  });
});

describe('your own inbox, read again and again', () => {
  const filter = [{ kinds: [1059], '#p': [buyer.pubkey] }], login = (t: Parameters<typeof buyer.signEvent>[0]) => buyer.signEvent(t);
  const mail = (text: string) => signed(generateSecretKey(), 1059, [['p', buyer.pubkey]], text);
  const closes = (r: { open: number }) => expect.poll(() => r.open).toBe(0);

  it('one login per connection: further reads go over the same one, and bring what is new', async () => {
    const a = await net.relay(A, { loginToRead: true }), b = await net.relay(B, { loginToRead: true });
    const inbox = box().ownInbox();
    await inbox.read([A, B], filter, login);
    for (let i = 1; i <= 5; i++) {
      a.events.push(mail(`message ${i}`));
      expect(await inbox.read([A, B], filter, login)).toMatchObject({ events: { length: i }, answered: { length: 2 } });
    }
    expect([a.logins, b.logins]).toEqual([[buyer.pubkey], [buyer.pubkey]]);
    expect([a.open, b.open]).toEqual([1, 1]);
  });

  it('a lost connection: the next read logs in once more', async () => {
    const a = await net.relay(A, { loginToRead: true }), b = await net.relay(B);
    const inbox = box().ownInbox();
    await inbox.read([A, B], filter, login);
    a.hangUp(); b.hangUp();
    await closes(a);
    expect(await inbox.read([A, B], filter, login)).toMatchObject({ answered: { length: 2 } });
    expect(a.logins).toHaveLength(2);
  });

  it('a relay that never was read isn’t waited for; one that starts to want a login is', async () => {
    const a = await net.relay(A, { loginToRead: true }), b = await net.relay(B);
    const inbox = box().ownInbox(), refuses = async () => { throw new Error('no'); };
    expect(await inbox.read([A, B], filter, refuses)).toMatchObject({ answered: [B], failed: [{ url: A }] });
    b.options.loginToRead = true;
    expect(await inbox.read([A, B], filter, refuses)).toMatchObject({ answered: [], failed: { length: 2 } });
    expect([...a.logins, ...b.logins]).toEqual([]);
  });

  it('listens, over a connection of its own, for what comes in until closed; a hang-up is noticed', async () => {
    const a = await net.relay(A, { loginToRead: true }), inbox = box().ownInbox(), live = [{ kinds: [1059], '#p': [buyer.pubkey], limit: 0 }];
    a.events.push(mail('already there'));
    const ear = await inbox.listen([A], live, login);
    await inbox.read([A], filter, login);
    expect([a.logins.length, a.open]).toEqual([2, 2]);
    const news = mail('new');
    await box().put([A], news);
    await expect.poll(() => ear.heard()).toEqual([news.id]);
    expect(ear.broken()).toBe(false);
    a.hangUp();
    await expect.poll(() => ear.broken()).toBe(true);
    ear.close();
    inbox.rest();
    await closes(a);
  });

  it('a relay that allows one subscription per connection: the listener has its own, and both work', async () => {
    const a = await net.relay(A, { oneSubscription: true, loginToRead: true }), inbox = box().ownInbox();
    const ear = await inbox.listen([A], [{ kinds: [1059], '#p': [buyer.pubkey], limit: 0 }], login);
    expect(await inbox.read([A], filter, login)).toMatchObject({ answered: [A] });
    expect(await inbox.read([A], filter, login)).toMatchObject({ answered: [A] });
    const news = mail('new');
    await box().put([A], news);
    await expect.poll(() => ear.heard()).toEqual([news.id]);
    expect([ear.broken(), a.open, a.logins.length]).toEqual([false, 2, 2]); // one login per connection
    ear.close();
    // The next listener goes over the same connection.
    const again = await inbox.listen([A], [{ kinds: [1059], '#p': [buyer.pubkey], limit: 0 }], login);
    expect([again.broken(), a.open, a.logins.length]).toEqual([false, 2, 2]);
    again.close();
  });

  it('a listener keeps the connection open while it listens, and closing it lets it go', async () => {
    const a = await net.relay(A), inbox = box().ownInbox();
    const ear = await inbox.listen([A], [{ kinds: [1059], '#p': [buyer.pubkey], limit: 0 }], login);
    inbox.rest();
    await new Promise((r) => setTimeout(r, 50));
    expect(a.open).toBe(1);
    ear.close();
    await closes(a);
    expect((await inbox.listen([B], [{ kinds: [1059] }], login)).broken()).toBe(true); // nobody there
  });

  it('a connection that has gone quiet is given up, and replaced', async () => {
    const a = await net.relay(A, { loginToRead: true }), inbox = box({ waitMs: 200 }).ownInbox();
    await inbox.read([A], filter, login);
    a.deafen();
    expect(await inbox.read([A], filter, login)).toMatchObject({ answered: [A] });
    expect(a.logins).toHaveLength(2);
    await expect.poll(() => a.open).toBe(1);
  });

  it('closes them when they aren’t needed for now, after what is being read, and at once when somebody signs out', async () => {
    const a = await net.relay(A, { loginToRead: true }), inbox = box().ownInbox();
    await inbox.read([A], filter, login);
    inbox.rest();
    await closes(a);
    await inbox.read([A], filter, login);
    const n = a.logins.length, reading = inbox.read([A], filter, login);
    inbox.rest();
    expect(await reading).toMatchObject({ answered: [A] });
    expect(a.logins).toHaveLength(n); // over the same connection, to the end
    await closes(a);
    await inbox.read([A], filter, login);
    expect(a.open).toBe(1);
    const late = inbox.read([A], filter, login);
    inbox.close();
    expect((await late).answered).toEqual([]);
    await closes(a);
    // Nor does a closed one log in to anything, or stay open, however it is used.
    const before = a.logins.length;
    await inbox.read([A], filter, login);
    expect(a.logins).toHaveLength(before);
    await closes(a);
  });

  it('a shop’s message on the same relay never goes over the buyer’s connection', async () => {
    const a = await net.relay(A, { loginToRead: true, loginToWrite: true }), m = box(), inbox = m.ownInbox();
    await inbox.read([A], filter, login);
    expect(a.logins).toEqual([buyer.pubkey]);
    const w = await wrap();
    expect((await m.put([A], w)).accepted).toEqual([A]);
    expect(a.writers).toEqual(['', expect.not.stringMatching(buyer.pubkey)]); // refused, then with a throwaway key
  });
});

describe('opening an envelope', () => {
  const shop = fakeSigner(MERCHANT_SK);
  const rumor = createRumor({ kind: 14, created_at: 1, content: 'hi', tags: [['p', MERCHANT]] }, buyer.pubkey);
  /** An envelope made by hand, so it can be wrong in one way at a time. */
  async function envelope({ inner = rumor as object, sealTags = [] as string[][], sealer = buyer } = {}) {
    const seal = await sealer.signEvent({ kind: 13, created_at: 5, tags: sealTags, content: await sealer.nip44Encrypt(MERCHANT, JSON.stringify(inner)) });
    const once = fakeSigner();
    return once.signEvent({ kind: 1059, created_at: 5, tags: [['p', MERCHANT]], content: await once.nip44Encrypt(MERCHANT, JSON.stringify(seal)) });
  }
  it('takes one that is as NIP-59 says, and nothing looser', async () => {
    expect(await unwrap(await envelope(), shop)).toEqual(rumor);
    await expect(unwrap(await envelope({ sealTags: [['p', MERCHANT]] }), shop)).rejects.toThrow('A seal with tags');
    await expect(unwrap(await envelope({ inner: { ...rumor, sig: 'f'.repeat(128) } }), shop)).rejects.toThrow('A signed message');
    await expect(unwrap(await envelope({ sealer: fakeSigner() }), shop)).rejects.toThrow('author does not match');
    await expect(unwrap(await envelope({ inner: { ...rumor, content: 'changed' } }), shop)).rejects.toThrow('id mismatch');
    const good = await envelope();
    await expect(unwrap({ ...good, created_at: 6 }, shop)).rejects.toThrow('Bad signature');
    await expect(unwrap(await (async () => { const s = fakeSigner(); return s.signEvent({ kind: 1059, created_at: 5, tags: [['p', MERCHANT], ['expiration', '9']], content: good.content }); })(), shop)).rejects.toThrow('Expired');
  });
});

describe('the independent decoder the capture test relies on', () => {
  const secret = (n: number) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  it('agrees with the examples in NIP-44 and BIP-340', () => {
    // NIP-44's own example (sec1 = 1, sec2 = 2, nonce = 1, plaintext "a").
    const key = conversationKey(secret(1), getPublicKey(secret(2)));
    expect(key.toString('hex')).toBe('c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d');
    const payload = 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb';
    expect(open44(payload, key)).toBe('a');
    expect(() => open44(payload.replace('ee0G', 'ee0H'), key)).toThrow(/MAC/);
    // BIP-340's test vector 0.
    const pk = 'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9', sig = 'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0';
    expect(schnorrOk(pk, Buffer.alloc(32), sig)).toBe(true);
    expect(schnorrOk(pk, Buffer.alloc(32, 1), sig)).toBe(false);
  });
  it('turns down an envelope with anything wrong in it', async () => {
    const good = await wrap();
    expect(openIndependently(good, MERCHANT_SK).rumor.content).toBe('hi');
    expect(() => openIndependently({ ...good, created_at: good.created_at + 1 }, MERCHANT_SK)).toThrow('bad wrap');
  });
});
