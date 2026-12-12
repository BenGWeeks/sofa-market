// @vitest-environment jsdom
/**
 * Follow and Unfollow in Sofa Market itself: the shop's Follow button, the question, the phone (a fake
 * signer), the relays (a fake reader and publisher), signing in to follow, an account switch during a
 * Follow, "Phone not answering", the Favourite shops row with what was saved on this TV, the "New from
 * shops you follow" row, and suggestions. tests/follow.test.ts has the follow editor itself (K and G).
 */
import type { Event, EventTemplate, VerifiedEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { bytesToHex } from 'nostr-tools/utils';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
// Types only at the top: the relay library keeps the first WebSocket it sees, so nothing that loads it comes before FakeSocket.
import type { Account, PhoneSilent as Silent, PublishOptions, PublishResult, SignOptions } from '../src/lib/follow/phone';
import type { QueryOptions, QueryResult, RelayReader } from '../src/lib/follow/reader';
import { signed } from './helpers/fakes';
import { FakeLocks } from './helpers/locks';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const shops = Array.from({ length: 12 }, () => generateSecretKey());
const pk = (n: number) => getPublicKey(shops[n]!);
const ME_SK = generateSecretKey(), ME = getPublicKey(ME_SK);
const B_SK = generateSecretKey(), B = getPublicKey(B_SK);
const STRANGER = generateSecretKey();
const item = (title: string, shop = 0, at = NOW, extra: string[][] = []) => signed(shops[shop]!, 30402, [['d', title], ['title', title], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg'], ...extra], '', at);
const set = (kind: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => item(`${kind} ${from + i}`, 6 + ((from + i) % 6), NOW - i, [['t', kind]]));
const own = (shop: number, n: number, name: string, at = NOW - 5000) => Array.from({ length: n }, (_, i) => item(`${name} ${i}`, shop, at - i));
const face = (n: number, name: string) => signed(shops[n]!, 0, [], JSON.stringify({ name }), NOW);
/** My follow list: shops 2 and 3, and a friend who isn't a shop. */
const FRIEND = getPublicKey(generateSecretKey());
const listOf = (keys: string[], at: number, sk = ME_SK) => finalizeEvent({ kind: 3, created_at: at, tags: keys.map((k) => ['p', k]), content: '' }, sk);
const PLEB = 'relay.plebeian.market', CONDUIT = 'relay.conduit.market';
/** Shop 5, as its profile names it. */
const NAME = 'Five Shop';
const SIGNER_RELAY = 'wss://signer.example.com';
/** How this TV reaches my phone (the pairing's own client key, the phone's key and relay). */
const session = () => ({ clientSecret: bytesToHex(generateSecretKey()), bunker: { pubkey: getPublicKey(generateSecretKey()), relays: [SIGNER_RELAY] } });

/** Signed in (as `who`), paired by this build: the phone can be reached for Follow. `session: null`: signed in by an older build. */
function signIn(who = ME, { follows = true, phone = session() as ReturnType<typeof session> | null, others = [] as string[] } = {}) {
  localStorage.setItem('sofa-market:identity', who);
  if (follows) localStorage.setItem('sofa-market:follows-on', who);
  localStorage.setItem('sofa-market:follows-seen', '1'); // not a first run of this build: the switch is as left
  const entry = (p: string, at: number) => ({ pubkey: p, usedAt: at, follows: p === who ? follows : true, ...(phone ? { pairedAt: at, session: p === who ? phone : session() } : {}) });
  localStorage.setItem('sofa-market:paired', JSON.stringify([entry(who, 2000), ...others.map((o, i) => entry(o, 1000 - i))]));
}

/** The relays, as Follow reads them: my newest list, a note from someone else (the clock check). */
class Net implements RelayReader {
  list: Event | null = null;
  /** The person's relay list (kind 10002), if any. */
  relayList: Event | null = null;
  down = false;
  reads = 0;
  /** Every relay asked about the follow list. */
  askedRelays = new Set<string>();
  /** Notes from three people (Follow's clock check takes the relays' time from three at least). */
  notes: Event[] = [STRANGER, generateSecretKey(), generateSecretKey()].map((sk) => finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000) - 5, tags: [], content: 'hi' }, sk));
  async query(relays: string[], filters: Filter[], options?: QueryOptions): Promise<QueryResult> {
    if (options?.signal?.aborted) throw options.signal.reason;
    const kinds = filters.flatMap((f) => f.kinds ?? []);
    if (kinds.includes(3)) { this.reads++; for (const r of relays) this.askedRelays.add(r); if (this.down) throw new Error('No relay answered'); }
    const events = kinds.includes(1) ? this.notes : kinds.includes(3) && this.list ? [this.list] : kinds.includes(10002) && this.relayList ? [this.relayList] : [];
    for (const e of events) options?.onEvent?.(e);
    return { events, complete: true, eose: relays.length, dropped: 0 };
  }
}

type PhoneMode = 'sign' | 'silent' | 'hang' | 'refuse' | 'switched';
let stop: (() => void) | undefined, app: AppState, flush: () => void, net: Net, locks: FakeLocks, reloads = 0;
let phoneMode: PhoneMode = 'sign';
/** 'unconfirmed': sent, but no relay says OK. */
let publishMode: 'ok' | 'unconfirmed' = 'ok';
/** Follow-list reads when the phone answered ("switched"). */
let readsWhenSigned = -1;
/** The app's own (each start loads the app afresh). */
let PhoneSilent: typeof Silent;
const asked: { account: Account; template: EventTemplate; signal?: AbortSignal }[] = [];
const published: { event: Event; relays: string[] }[] = [];

async function start(relays: Record<string, FakeRelay>, at = '/', mocks: { phone?: ReturnType<typeof fakePhone> } = {}) {
  stop?.();
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  vi.resetModules();
  vi.doUnmock('nostr-tools/nip46'); vi.doUnmock('../src/lib/nostr/discover');
  if (mocks.phone) {
    vi.doMock('nostr-tools/nip46', async (real) => ({ ...(await real<object>()), BunkerSigner: mocks.phone!.BunkerSigner }));
    vi.doMock('../src/lib/nostr/discover', async (real) => ({ ...(await real<object>()), ...mocks.phone!.discover }));
  }
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', at);
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  ({ PhoneSilent } = await import('../src/lib/follow/phone'));
  app.reloadPage = () => { reloads++; };
  // Follow's reader, phone and publisher: fakes, with Web Locks (jsdom has none).
  app.followDeps = {
    reader: net, locks: locks as unknown as LockManager, channel: null, now: () => Math.floor(Date.now() / 1000),
    phone: async (account: Account, template: EventTemplate, options: SignOptions): Promise<VerifiedEvent> => {
      asked.push({ account, template: structuredClone(template), signal: options.signal });
      if (phoneMode === 'silent') throw new PhoneSilent();
      if (phoneMode === 'refuse') throw new Error('rejected on the phone');
      if (phoneMode === 'switched') { localStorage.setItem('sofa-market:identity', B); readsWhenSigned = net.reads; } // another window switched meanwhile
      if (phoneMode === 'hang') await new Promise((_r, no) => options.signal?.addEventListener('abort', () => no(options.signal!.reason), { once: true }));
      return finalizeEvent(structuredClone(template), account.pubkey === B ? B_SK : ME_SK);
    },
    publish: async (event: VerifiedEvent, to: string[], options?: PublishOptions): Promise<PublishResult> => {
      if (options?.mayPublish && !options.mayPublish()) return { ok: [], failed: to, sent: [] };
      if (publishMode === 'unconfirmed') return { ok: [], failed: to, sent: to, rejected: [] };
      published.push({ event, relays: to });
      net.list = event;
      return { ok: to, failed: [], sent: to, rejected: [] };
    },
  };
  const { default: App } = await import('../src/App.svelte');
  const add = window.addEventListener, added: [string, EventListenerOrEventListenerObject][] = [];
  window.addEventListener = function (this: Window, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) { added.push([type, listener]); add.call(this, type, listener, options); } as typeof add;
  let running: ReturnType<typeof mount>;
  try {
    app.start();
    running = mount(App, { target: document.getElementById('app')! });
  } finally { window.addEventListener = add; }
  void app.remember();
  stop = () => { void unmount(running); for (const [type, listener] of added) window.removeEventListener(type, listener); };
  (flush = () => flushSync())();
}
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); await pass(300); };
const toasts = () => app.toasts.map((t) => t.text);
const followButton = (scope = document.body) => scope.querySelector<HTMLButtonElement>('[data-key="follow"]');
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent!.trim() === label);
const rows = () => [...document.querySelectorAll<HTMLElement>('.shelf')].map((s) => ({ label: s.getAttribute('aria-label')!, cards: [...s.querySelectorAll('.card:not(.blank) .title')].map((t) => t.textContent!) }));
const row = (label: string) => rows().find((r) => r.label === label);
const openShop = async (n: number) => { app.router.push({ name: 'shop', pubkey: pk(n), market: 'gamma' }); await pass(3000); };
const tagsOf = (e: { tags: string[][] }) => e.tags.filter((t) => t[0] === 'p').map((t) => t[1]);
/** The relays the app reads (its Follows record, rows and pages), with my list among them. */
const relay = (list: Event | null, events: Event[] = []): Record<string, FakeRelay> => ({
  [PLEB]: { events: [...set('home', 24), ...own(2, 6, 'Two'), ...own(3, 6, 'Three'), ...own(5, 4, 'Five'), face(2, 'Two Shop'), face(3, 'Three Shop'), face(5, 'Five Shop'), ...(list ? [list] : []), ...events], after: 10 },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  localStorage.clear(); sessionStorage.clear();
  net = new Net(); locks = new FakeLocks(); reloads = 0; phoneMode = 'sign'; publishMode = 'ok'; readsWhenSigned = -1;
  asked.length = 0; published.length = 0;
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.doUnmock('nostr-tools/nip46'); vi.doUnmock('../src/lib/nostr/discover'); });

describe('Follow and Unfollow, on the shop’s page', () => {
  it('Follow asks first (what is read, and once that lists are public), the phone signs the one change, and the button says Following; Unfollow round trips the same way', async () => {
    signIn();
    net.list = listOf([pk(2), pk(3), FRIEND], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    expect(followButton()!.textContent!.trim()).toBe('Follow');
    expect(followButton()!.getAttribute('aria-pressed')).toBe('false');
    followButton()!.click(); await settle();
    expect(toasts()).toContain('Reading your follow list');
    expect(asked).toHaveLength(0); // nothing is signed before the question is answered
    expect(dialog()!.textContent).toContain(`Follow ${NAME}?`);
    expect(dialog()!.textContent).toContain('This updates your public Nostr follow list. Your list: 3 people, last changed');
    expect(dialog()!.textContent).toContain('Follow lists on Nostr are public');
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.template.kind).toBe(3);
    expect(tagsOf(asked[0]!.template)).toEqual([pk(2), pk(3), FRIEND, pk(5)]); // nothing else in the list touched
    expect(published).toHaveLength(1);
    // Not the marketplaces' relays, nor the phone's: the general ones, and purplepag.es (each as it is sent: its normal form).
    expect(published[0]!.relays.some((r) => /plebeian|conduit|signer\.example/.test(r))).toBe(false);
    expect(published[0]!.relays).toContain('wss://purplepag.es/');
    expect([...net.askedRelays].some((r) => /plebeian|conduit|signer\.example/.test(r))).toBe(false);
    expect(toasts()).toContain(`Following ${NAME}`);
    expect(followButton()!.textContent!.trim()).toBe('Following');
    expect(followButton()!.getAttribute('aria-pressed')).toBe('true');
    // Unfollow: asked first too (the public-lists note only the first time).
    followButton()!.click(); await settle();
    expect(dialog()!.textContent).toContain(`Unfollow ${NAME}?`);
    expect(dialog()!.textContent).toContain('Your list: 4 people');
    expect(dialog()!.textContent).not.toContain('Follow lists on Nostr are public');
    dialogButton('Unfollow')!.click(); await settle();
    expect(asked).toHaveLength(2);
    expect(tagsOf(asked[1]!.template)).toEqual([pk(2), pk(3), FRIEND]);
    expect(toasts()).toContain(`Unfollowed ${NAME}`);
    expect(followButton()!.textContent!.trim()).toBe('Follow');
  });

  it('Cancel at the question: nothing signed or sent, and the button is as it was', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Cancel')!.click(); await settle();
    expect([asked.length, published.length]).toEqual([0, 0]);
    expect(followButton()!.textContent!.trim()).toBe('Follow');
  });

  it('a list that can\'t be read in full: refused before the question, nothing signed or sent', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    net.down = true;
    followButton()!.click(); await settle();
    expect(dialog()).toBeNull();
    expect([asked.length, published.length]).toEqual([0, 0]);
    expect(app.toasts.some((t) => t.tone === 'error')).toBe(true);
    expect(followButton()!.textContent!.trim()).toBe('Follow');
  });

  it('the phone refuses: said so, nothing sent; the phone doesn\'t answer: "Phone not answering", with Pair again on the Account page', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    phoneMode = 'refuse';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(published).toHaveLength(0);
    expect(toasts().some((t) => t.startsWith('Your phone didn’t sign it, so nothing was changed'))).toBe(true);
    phoneMode = 'silent';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(published).toHaveLength(0);
    expect(toasts().some((t) => t === new PhoneSilent().message)).toBe(true);
    expect(app.phoneOf(ME)).toEqual({ paired: true, silent: true });
    app.router.tabTo({ name: 'account' }); await pass(3000);
    expect(document.querySelector('[data-key="account-silent"]')!.textContent).toBe('Phone not answering');
    expect(document.querySelector('[data-key="account-pair-again"]')).not.toBeNull();
    // It answers again: the mark goes.
    phoneMode = 'sign';
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(published).toHaveLength(1);
    expect(app.phoneOf(ME)).toEqual({ paired: true, silent: false });
  });

  it('signed in by an older build (no way to reach the phone): Pair again, and nothing is read', async () => {
    signIn(ME, { phone: null });
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    const reads = net.reads;
    followButton()!.click(); await settle();
    expect(toasts()).toContain('Pair your phone again to follow shops from this TV');
    expect(app.router.dialogs.at(-1)!.dialog.kind).toBe('pair');
    expect(net.reads).toBe(reads);
    expect(asked).toHaveLength(0);
  });

  it('switching accounts during a Follow stops it (the phone is told, nothing is sent) and the switch waits for it', async () => {
    signIn(ME, { others: [B] });
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    phoneMode = 'hang';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(locks.held.size).toBe(1); // the follow lock, while the phone is asked
    expect(app.switchAccount(B)).toBe(true);
    await settle();
    expect(asked[0]!.signal!.aborted).toBe(true);
    expect(published).toHaveLength(0);
    expect(localStorage.getItem('sofa-market:identity')).toBe(B);
    expect(locks.asked.filter((n) => n === `sofa-market-follow:${ME}`).length).toBeGreaterThanOrEqual(2); // the Follow's, then the switch's
    expect(locks.held.size).toBe(0);
    expect(reloads).toBeGreaterThan(0);
  });

  it('another window switches accounts while the phone signs: once it answers, nothing more is read or sent for the old account', async () => {
    signIn(ME, { others: [B] });
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    phoneMode = 'switched';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(net.reads).toBe(readsWhenSigned); // not even the read before sending
    expect(published).toHaveLength(0);
    expect(toasts()).not.toContain(`Following ${NAME}`);
  });

  it('Follow is in this build, and only kind 3 is ever asked of the phone', async () => {
    const { FOLLOWING } = await import('../src/lib/features');
    expect(FOLLOWING).toBe(true);
    signIn();
    net.list = listOf([], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(asked.map((a) => a.template.kind)).toEqual([3]);
    expect(published.map((p) => p.event.kind)).toEqual([3]);
  });
});

/**
 * The phone, as nostr-tools' BunkerSigner sees it while pairing (see tests/account.test.ts): each try
 * waits at the scan, the connect and the key until the test answers.
 */
function fakePhone() {
  const gate = <T,>() => { let ok!: (v: T) => void, no!: (e: Error) => void; const p = new Promise<T>((a, b) => { ok = a; no = b; }); p.catch(() => {}); return { p, ok, no }; };
  type Try = { scan: ReturnType<typeof gate<void>>; connect: ReturnType<typeof gate<void>>; key: ReturnType<typeof gate<string>>; signer: object };
  const tries: Try[] = [];
  const QR_PHONE = getPublicKey(generateSecretKey());
  let answered: Try | null = null;
  const make = (): Try => {
    const t = { scan: gate<void>(), connect: gate<void>(), key: gate<string>() } as Try;
    t.signer = { connect: () => t.connect.p, sendRequest: vi.fn((method: string) => (method === 'connect' ? t.connect.p.then(() => 'ack') : Promise.reject(new Error(method)))), getPublicKey: () => t.key.p, close: vi.fn(async () => {}), signEvent: vi.fn(), nip44Encrypt: vi.fn(), nip44Decrypt: vi.fn() };
    tries.push(t);
    return t;
  };
  const discover = {
    discoverSigner: async (_sk: Uint8Array, _secret: string, _relays: string[], signal: AbortSignal) => {
      const t = make();
      signal.addEventListener('abort', () => t.scan.no(new Error('closed')));
      await t.scan.p;
      answered = t;
      return QR_PHONE;
    },
  };
  const BunkerSigner = { fromBunker: () => { if (answered) { const t = answered; answered = null; return t.signer; } return make().signer; } };
  return { tries, BunkerSigner, discover };
}

describe('signed out', () => {
  it('the button reads Follow; pressing it says to sign in and opens the sign-in; once paired, that Follow carries on (asked on the phone as ever)', async () => {
    const phone = fakePhone();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list), '/', { phone });
    await pass(9000);
    await openShop(5);
    expect(followButton()!.textContent!.trim()).toBe('Follow');
    followButton()!.click(); await settle();
    expect(toasts()).toContain('Sign in to follow shops');
    expect(app.router.dialogs.at(-1)!.dialog.kind).toBe('pair');
    expect(net.reads).toBe(0);
    const [qr] = phone.tries;
    qr!.scan.ok(); await settle();
    qr!.connect.ok(); await settle();
    qr!.key.ok(ME); await settle(); await pass(3000);
    expect(app.userPubkey).toBe(ME);
    expect(app.phoneOf(ME).paired).toBe(true); // this pairing can reach the phone
    expect(dialog()!.textContent).toContain(`Follow ${NAME}?`);
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.account.pubkey).toBe(ME);
    expect(tagsOf(published[0]!.event)).toEqual([pk(2), pk(5)]);
  });

  it('the sign-in given up: the Follow goes with it', async () => {
    const phone = fakePhone();
    await start(relay(null), '/', { phone });
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Cancel')!.click(); await settle();
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.userPubkey).toBe('');
    expect([net.reads, asked.length]).toEqual([0, 0]);
  });

  it('no Favourite shops row, no "New from shops you follow", and nothing saved on this TV is shown', async () => {
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(3), market: 'gamma', name: 'Three', picture: '', addedAt: 1 }]));
    await start(relay(listOf([pk(2), pk(3)], NOW - 50)));
    await pass(9000);
    expect(document.querySelector('[data-key^="fav-"], [data-key^="saved-"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Favourite shops');
    expect(row('New from shops you follow')).toBeUndefined();
  });
});

describe('Favourite shops, from Nostr follows (and what was saved on this TV)', () => {
  const saved = (keys: number[]) => localStorage.setItem('sofa-market:favourite-shops', JSON.stringify(keys.map((n, i) => ({ pubkey: pk(n), market: 'gamma', name: `Saved ${n}`, picture: '', addedAt: i + 1 }))));

  it('followed shops in the row; saved ones not followed in "Saved on this TV", each with Follow; following one takes it out of there', async () => {
    signIn();
    saved([3, 5]);
    net.list = listOf([pk(2), pk(3)], NOW - 50);
    await start(relay(net.list));
    await pass(12_000);
    const favs = () => [...document.querySelectorAll<HTMLElement>('[data-key^="fav-"]')].map((e) => e.dataset.key!.replace(/^fav-gamma-|^fav-conduit-/, ''));
    expect(favs().sort()).toEqual([pk(2), pk(3)].sort());
    // Saved 3 is followed already: only 5 is under "Saved on this TV", never published by itself.
    expect(document.body.textContent).toContain('Saved on this TV');
    expect([...document.querySelectorAll<HTMLElement>('[data-key^="saved-shop-"]')].map((e) => e.dataset.key)).toEqual([`saved-shop-${pk(5)}`]);
    expect(published).toHaveLength(0);
    const card = document.querySelector<HTMLElement>(`[data-key="saved-${pk(5)}"]`)!;
    followButton(card)!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(tagsOf(published[0]!.event)).toEqual([pk(2), pk(3), pk(5)]);
    expect(document.querySelector('[data-key^="saved-"]')).toBeNull();
    expect(favs()).toContain(pk(5));
    // Followed (and confirmed): gone from what this TV keeps, with the one followed already.
    expect(localStorage.getItem('sofa-market:favourite-shops')).toBeNull();
  });

  it('a Follow no relay has confirmed yet: the shop stays under "Saved on this TV" (and on this TV) until one does', async () => {
    signIn();
    saved([5]);
    net.list = listOf([pk(2)], NOW - 50);
    await start(relay(net.list));
    await pass(12_000);
    publishMode = 'unconfirmed';
    followButton(document.querySelector<HTMLElement>(`[data-key="saved-${pk(5)}"]`)!)!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(asked).toHaveLength(1);
    expect(document.querySelector(`[data-key="saved-${pk(5)}"]`)).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('sofa-market:favourite-shops')!).map((f: { pubkey: string }) => f.pubkey)).toEqual([pk(5)]);
  });

  it('"Forget these" clears what was saved on this TV', async () => {
    signIn();
    saved([5, 4]);
    net.list = listOf([pk(2)], NOW - 50);
    await start(relay(net.list));
    await pass(12_000);
    expect(document.querySelectorAll('[data-key^="saved-shop-"]')).toHaveLength(2);
    document.querySelector<HTMLElement>('[data-key="saved-forget"]')!.click(); await settle();
    expect(document.querySelector('[data-key^="saved-"]')).toBeNull();
    expect(localStorage.getItem('sofa-market:favourite-shops')).toBeNull();
    expect(published).toHaveLength(0);
  });

  it('"Use who I follow on Nostr" off: both rows hidden (saved ones too), and Follow still works', async () => {
    signIn(ME, { follows: false });
    saved([5]);
    net.list = listOf([pk(2), pk(3)], NOW - 50);
    await start(relay(net.list));
    await pass(12_000);
    expect(document.querySelector('[data-key^="fav-"], [data-key^="saved-"]')).toBeNull();
    expect(app.savedOnTv()).toEqual([]); // not only hidden: none offered
    expect(row('New from shops you follow')).toBeUndefined();
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(tagsOf(published[0]!.event)).toEqual([pk(2), pk(3), pk(5)]);
    expect(followButton()!.textContent!.trim()).toBe('Following');
  });
});

describe('New from shops you follow', () => {
  const LABEL = 'New from shops you follow';
  /** Listings asked for by who sells them (who among those followed sells, and their listings) answer after `slow` ms; the rest at once. */
  const relays = (events: Event[], slow = 3000, more: Record<string, FakeRelay> = {}): Record<string, FakeRelay> => ({
    [PLEB]: { events: [...set('home', 24), ...events], after: ((f: Filter) => (f.authors && f.kinds?.includes(30402) ? slow : 10)) as never }, ...more,
  });
  const cards = (label: string) => document.querySelectorAll<HTMLElement>(`.shelf[aria-label="${label}"] .card:not(.blank)`);

  it('Home\'s first row on the first visit (its place kept while the list is read, then filled in place) and on later ones: newest first, each listing once, only the shops followed', async () => {
    signIn();
    const list = listOf([pk(2), pk(3)], NOW - 50);
    // Shop 2's newest is newer than shop 3's; one of shop 3's is on two relays.
    const two = own(2, 3, 'Two', NOW - 100), three = own(3, 3, 'Three', NOW - 4000);
    const all = () => relays([...two, ...three, list], 3000, { [CONDUIT]: { events: [three[0]!], after: 10 } });
    await start(all());
    await pass(500);
    // Nothing of theirs is known yet: the place at the top is kept, as blank cards nothing can focus.
    expect(rows().map((r) => r.label).slice(0, 2)).toEqual([LABEL, 'Just listed']);
    expect(row(LABEL)!.cards).toEqual([]);
    expect(document.querySelectorAll(`.shelf[aria-label="${LABEL}"] [data-focusable]`)).toHaveLength(0);
    expect(row('Just listed')!.cards.length).toBeGreaterThan(0);
    await pass(15_000);
    expect(rows()[0]!.label).toBe(LABEL);
    const first = row(LABEL)!.cards;
    expect(first.slice(0, 6)).toEqual(['Two 0', 'Two 1', 'Two 2', 'Three 0', 'Three 1', 'Three 2']);
    expect(new Set(first).size).toBe(first.length);
    expect(first.every((t) => /^(Two|Three) /.test(t))).toBe(true);
    expect(rows().filter((r) => r.label === LABEL)).toHaveLength(1);
    // Later visits: first from the start.
    await start(all());
    await pass(500);
    expect(rows()[0]!.label).toBe(LABEL);
    await pass(15_000);
    expect(rows()[0]!.label).toBe(LABEL);
    expect(row(LABEL)!.cards.slice(0, 6)).toEqual(['Two 0', 'Two 1', 'Two 2', 'Three 0', 'Three 1', 'Three 2']);
  });

  it('arriving late moves no focus: the card in focus keeps it, in its row', async () => {
    signIn();
    await start(relays([...own(2, 6, 'Two', NOW - 100), listOf([pk(2)], NOW - 50)]));
    await pass(500);
    const card = cards('Just listed')[0]!;
    card.focus();
    expect(document.activeElement).toBe(card);
    const top = card.getBoundingClientRect().top;
    await pass(15_000);
    expect(row(LABEL)!.cards.length).toBeGreaterThan(0);
    expect(rows()[0]!.label).toBe(LABEL);
    expect(document.activeElement).toBe(card);
    expect(card.isConnected).toBe(true);
    expect(card.getBoundingClientRect().top).toBe(top);
  });

  it('absent when empty: the place kept for it goes once the shops followed turn out to have nothing listed; none at all with no shop followed', async () => {
    signIn();
    await start(relays([listOf([pk(1), FRIEND], NOW - 50)]));
    await pass(500);
    expect(rows()[0]!.label).toBe(LABEL); // not known yet
    await pass(15_000);
    expect(row(LABEL)).toBeUndefined();
    expect(rows()[0]!.label).toBe('Just listed');
    // Known now (kept): no place is kept for it next time.
    await start(relays([listOf([pk(1), FRIEND], NOW - 50)]));
    await pass(500);
    expect(row(LABEL)).toBeUndefined();
  });

  it('no place kept signed out, or with "Use who I follow on Nostr" off', async () => {
    await start(relays([listOf([pk(2)], NOW - 50), ...own(2, 6, 'Two')]));
    await pass(500);
    expect(row(LABEL)).toBeUndefined();
    localStorage.clear();
    signIn(ME, { follows: false });
    await start(relays([listOf([pk(2)], NOW - 50), ...own(2, 6, 'Two')]));
    await pass(500);
    expect(row(LABEL)).toBeUndefined();
    await pass(15_000);
    expect(row(LABEL)).toBeUndefined();
  });
});

describe('after review', () => {
  const PURPLE = 'purplepag.es', DITTO = 'relay.ditto.pub';
  const record = (ev: Event, at = Date.now()) => ({ v: 2, owner: ME, list: { id: ev.id, at: ev.created_at, follows: tagsOf(ev) }, readAt: at, shops: [], seen: [] });
  const known = (pk = ME) => localStorage.getItem(`sofa-market:follow-known:${pk}`);

  it('Follow reads and sends where follow lists are: not the marketplaces’ relays, nor the phone’s, unless the person’s relay list names them', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    const relays = app.followListRelays();
    expect(relays).toContain('wss://purplepag.es');
    expect(relays).toContain(`wss://${DITTO}`);
    expect(relays.some((r) => /plebeian|conduit|signer\.example/.test(r))).toBe(false);
    // Their relay list names Plebeian's relay: then it is asked, and sent to.
    net.relayList = finalizeEvent({ kind: 10002, created_at: NOW - 100, tags: [['r', `wss://${PLEB}`]], content: '' }, ME_SK);
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(net.askedRelays.has(`wss://${PLEB}/`)).toBe(true);
    expect(published[0]!.relays).toContain(`wss://${PLEB}/`);
    expect(published[0]!.relays.some((r) => /signer\.example/.test(r))).toBe(false);
  });

  it('upgraded from a build that kept only a note of the list ([A, B]), with every relay sending the older [A]: Follow C is refused, not built on [A]; once [A, B] is read, it is', async () => {
    signIn();
    const older = listOf([pk(2)], NOW - 3600), newer = listOf([pk(2), pk(3)], NOW - 600);
    localStorage.setItem('sofa-market:follows', JSON.stringify(record(newer)));
    net.list = older;
    const relays = relay(older);
    await start(relays);
    await pass(9000);
    expect(known()).toBeNull(); // the earlier build kept no signed copy
    await openShop(5);
    followButton()!.click(); await settle();
    expect(dialog()).toBeNull();
    expect(toasts().some((t) => t.startsWith('This TV has seen a newer follow list than your relays sent'))).toBe(true);
    expect([asked.length, published.length]).toEqual([0, 0]);
    // A relay has it after all: read again (as the refusal asked), it is in K, and Follow builds on it.
    relays[PLEB]!.events.push(newer);
    net.list = newer;
    await pass(9000);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(tagsOf(published[0]!.event)).toEqual([pk(2), pk(3), pk(5)]);
  });

  it('each follow list the row reads is told to Follow (K) as it arrives, not once every relay has answered', async () => {
    signIn();
    const list = listOf([pk(2)], NOW - 600);
    // Plebeian's relay answers at once; purplepag.es (always waited for) not for a while.
    await start({ ...relay(list), [PURPLE]: { events: [], after: 4000 } });
    await pass(200);
    expect(app.follows.at).toBe(0); // the read isn't over
    expect(JSON.parse(known()!)).toBeTruthy();
    expect(known()).toContain(list.id);
  });

  it('a TV save goes only once a read in full (or a confirmed Follow) shows it followed: not on an older list that arrives first', async () => {
    signIn();
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([2, 5].map((n, i) => ({ pubkey: pk(n), market: 'gamma', name: `Saved ${n}`, picture: '', addedAt: i + 1 }))));
    const older = listOf([pk(2), pk(5)], NOW - 3600), newer = listOf([pk(2)], NOW - 600);
    // The older list (with 5) comes first; the current one (without it) later.
    await start({ ...relay(older), [PURPLE]: { events: [newer], after: 1500 } }); // purplepag.es: always waited for
    await pass(9000);
    const savedKeys = () => (JSON.parse(localStorage.getItem('sofa-market:favourite-shops') ?? '[]') as { pubkey: string }[]).map((f) => f.pubkey);
    expect(savedKeys()).toEqual([pk(2), pk(5)]); // nothing gone on a list as it arrived
    expect(app.savedOnTv().map((f) => f.pubkey)).toEqual([pk(5)]);
    // Follow's read in full (every relay it needs): 2 is followed, so it goes; 5 isn't, so it stays.
    net.list = newer;
    await openShop(2);
    followButton()!.click(); await settle();
    expect(savedKeys()).toEqual([pk(5)]);
  });

  it('a TV save stays while the Follow that covers it is unconfirmed (no relay said OK)', async () => {
    signIn();
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(5), market: 'gamma', name: 'Saved 5', picture: '', addedAt: 1 }]));
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    publishMode = 'unconfirmed';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    const k = JSON.parse(known()!) as { confirmed: boolean; list: Event };
    expect(k.confirmed).toBe(false);
    expect(tagsOf(k.list)).toContain(pk(5));
    // The next Follow reads while that change is still unconfirmed: the save stays.
    await pass(6000);
    await openShop(4);
    followButton()!.click(); await settle();
    expect(dialog()!.textContent).toContain('Follow ');
    const savedKeys = (JSON.parse(localStorage.getItem('sofa-market:favourite-shops') ?? '[]') as { pubkey: string }[]).map((f) => f.pubkey);
    expect(savedKeys).toEqual([pk(5)]);
  });

  it('"New from shops you follow" shows with a single listing', async () => {
    signIn();
    await start(relay(listOf([pk(4)], NOW - 50), [item('Only one', 4, NOW - 100)]));
    await pass(15_000);
    expect(rows()[0]!.label).toBe('New from shops you follow');
    expect(row('New from shops you follow')!.cards).toEqual(['Only one']);
  });

  it('the Follow asked for while signed out survives the bunker:// keyboard', async () => {
    const phone = fakePhone();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list), '/', { phone });
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => /bunker/i.test(b.textContent!))!.click(); await settle();
    const keyboard = app.router.dialogs.at(-1)!.dialog as { kind: string; onSubmit: (v: string) => void };
    expect(keyboard.kind).toBe('keyboard');
    await app.router.closeDialog(); await settle();
    keyboard.onSubmit(`bunker://${getPublicKey(generateSecretKey())}?relay=${encodeURIComponent(SIGNER_RELAY)}`); await settle();
    const t = phone.tries.at(-1)!;
    t.connect.ok(); await settle();
    t.key.ok(ME); await settle(); await pass(3000);
    expect(app.userPubkey).toBe(ME);
    expect(dialog()!.textContent).toContain(`Follow ${NAME}?`);
  });

  it('paired again for a Follow: it carries on only once the sign-in’s own work is done (under the follow lock), and the dialog says "Pair your phone again"', async () => {
    const phone = fakePhone();
    signIn(ME, { phone: null });
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list), '/', { phone });
    await pass(9000);
    await openShop(5);
    let release!: () => void;
    const held = locks.request(`sofa-market-follow:${ME}`, () => new Promise<void>((r) => { release = r; }));
    followButton()!.click(); await settle();
    expect(document.querySelector('[role="dialog"] h2')!.textContent).toBe('Pair your phone again');
    const [qr] = phone.tries;
    qr!.scan.ok(); await settle();
    qr!.connect.ok(); await settle();
    qr!.key.ok(ME); await settle(); await pass(3000);
    expect(dialog()).toBeNull(); // the sign-in has closed, but the session isn't kept yet
    expect(app.phoneOf(ME).paired).toBe(false);
    const reads = net.reads;
    release(); await held; await settle(); await pass(3000);
    expect(app.phoneOf(ME).paired).toBe(true);
    expect(net.reads).toBeGreaterThan(reads);
    expect(dialog()!.textContent).toContain(`Follow ${NAME}?`);
  });

  it('the Account page’s Pair again says "Pair your phone again"', async () => {
    signIn(ME);
    await start(relay(null));
    await pass(3000);
    app.router.tabTo({ name: 'account' }); await pass(3000);
    // Mark the phone silent, as a timed-out signature does, so Pair again shows.
    const paired = JSON.parse(localStorage.getItem('sofa-market:paired')!) as { silent?: boolean }[];
    paired[0]!.silent = true;
    localStorage.setItem('sofa-market:paired', JSON.stringify(paired));
    await start(relay(null), '/');
    app.router.tabTo({ name: 'account' }); await pass(3000);
    document.querySelector<HTMLElement>('[data-key="account-pair-again"]')!.click(); await settle();
    expect(document.querySelector('[role="dialog"] h2')!.textContent).toBe('Pair your phone again');
  });

  it('signed in to carry on a Follow, as an account that already follows the shop: "Already following", never an Unfollow question', async () => {
    const phone = fakePhone();
    net.list = listOf([pk(2), pk(5)], NOW - 3600);
    await start(relay(net.list), '/', { phone });
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    const [qr] = phone.tries;
    qr!.scan.ok(); await settle();
    qr!.connect.ok(); await settle();
    qr!.key.ok(ME); await settle(); await pass(1000);
    expect(toasts()).toContain(`Already following ${NAME}`);
    expect(dialog()).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it('a Follow carried on after pairing again stays a Follow even when the list read meanwhile shows the shop followed: "Already following", never an Unfollow question', async () => {
    const phone = fakePhone();
    signIn(ME, { phone: null });
    net.list = listOf([pk(2)], NOW - 3600);
    const relays = relay(net.list);
    await start(relays, '/', { phone });
    await pass(9000);
    await openShop(5);
    let release!: () => void;
    const held = locks.request(`sofa-market-follow:${ME}`, () => new Promise<void>((r) => { release = r; }));
    expect(app.followingShop(pk(5))).toBe(false);
    followButton()!.click(); await settle(); // the button reads "Follow"
    const [qr] = phone.tries;
    qr!.scan.ok(); await settle();
    qr!.connect.ok(); await settle();
    qr!.key.ok(ME); await settle(); await pass(3000);
    // Followed in another app meanwhile, and read before the Follow carries on.
    net.list = listOf([pk(2), pk(5)], NOW - 60);
    relays[PLEB]!.events.push(net.list);
    void app.follows.refresh(true); await pass(3000);
    expect(app.followingShop(pk(5))).toBe(true);
    release(); await held; await settle();
    await pass(1000);
    expect(toasts()).toContain(`Already following ${NAME}`);
    expect(dialog()).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it('a big first read: the top place is kept 8 seconds at most, then the row comes up there later, moving no focus', async () => {
    signIn();
    // Shop 2's listings only where only questions about particular shops are answered, slowly: not in "Just listed".
    const slow = (f: Filter) => (f.authors && f.kinds?.includes(30402) ? 4500 : 'silent');
    await start({ [PLEB]: { events: [...set('home', 24), listOf([pk(2)], NOW - 50)], after: 10 }, [CONDUIT]: { events: own(2, 6, 'Two', NOW - 100), after: slow as never } });
    await pass(500);
    expect(rows()[0]!.label).toBe('New from shops you follow');
    await pass(8000);
    expect(rows()[0]!.label).toBe('Just listed');
    const card = document.querySelectorAll<HTMLElement>('.shelf[aria-label="Just listed"] .card:not(.blank)')[0]!;
    card.focus();
    await pass(20_000);
    expect(rows()[0]!.label).toBe('New from shops you follow');
    expect(row('New from shops you follow')!.cards.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(card);
  });

  it('signing out drops the list Follow kept for them, unless it holds a change no relay has confirmed', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(known()).not.toBeNull();
    expect(await app.signOut()).toBe(true);
    expect(known()).toBeNull();
    expect(localStorage.getItem(`sofa-market:relays-known:${ME}`)).toBeNull();
    // A change no relay confirmed: kept.
    localStorage.clear();
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    await openShop(5);
    publishMode = 'unconfirmed';
    followButton()!.click(); await settle();
    dialogButton('Follow')!.click(); await settle();
    expect(await app.signOut()).toBe(true);
    expect(known()).not.toBeNull();
  });
});

describe('skip when down (ported from Sofa Live)', () => {
  // As change.ts names them (not imported: nothing from nostr-tools loads before the fake sockets).
  const consulted = (pk = ME) => `sofa-market:follow-relays:${pk}`, tolerated = (pk = ME) => `sofa-market:follow-skips-v2:${pk}`;
  const X = 'wss://x.example.org/', Y = 'wss://y.example.org/';
  /** Follow's reads of `down` relays never connect (lists only; the clock's notes still come). */
  const unreachable = (down: string[], kinds = [3, 10002]) => {
    const real = net.query.bind(net), relaysAsked: string[] = [];
    net.query = async (relays, filters, options) => {
      relaysAsked.push(...relays);
      if (relays.some((r) => down.includes(r)) && filters.some((f) => f.kinds?.some((k) => kinds.includes(k)))) throw new Error('No relay answered');
      return real(relays, filters, options);
    };
    return relaysAsked;
  };
  const skipped = () => (JSON.parse(localStorage.getItem(tolerated()) ?? '[]') as { relay: string }[]).map((x) => x.relay);

  it('a relay no current list names can’t be reached: “Skip when down…” is offered (Close or it), asked first, and runs no Follow; the next question names it as skipped', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    localStorage.setItem(consulted(), JSON.stringify([X, Y]));
    await start(relay(net.list));
    await pass(9000);
    const relaysAsked = unreachable([X]);
    await openShop(5);
    followButton()!.click(); await settle(); await pass(30_000);
    expect(dialog()!.textContent).toContain('Couldn’t reach x.example.org');
    expect(dialog()!.textContent).toContain('Nothing was changed. It isn’t in your current relay list, so you can try again later or skip it when it can’t be reached or read.');
    expect(dialogButton('Close')).toBeTruthy();
    expect(dialogButton('Cancel')).toBeUndefined();
    dialogButton('Skip when down…')!.click(); await settle();
    expect(dialog()!.textContent).toContain('Skip x.example.org when it can’t be reached or read?');
    expect(dialog()!.textContent).toContain('It’s not in your current relay list. If your newest follow list is only there, people on it could be dropped the next time you follow or unfollow here while it’s unavailable.');
    expect(dialogButton('Skip when down')!.classList.contains('danger')).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel'); // Cancel focused
    expect(localStorage.getItem(tolerated())).toBeNull(); // nothing yet
    dialogButton('Skip when down')!.click(); await settle();
    expect(toasts()).toContain('x.example.org will be skipped when it can’t be reached or read. Press Follow again.');
    expect(skipped()).toEqual([X]);
    expect(JSON.parse(localStorage.getItem(consulted())!)).toContain(X); // still checked
    expect(asked).toHaveLength(0);
    expect(published).toHaveLength(0);
    relaysAsked.length = 0;
    followButton()!.click(); await settle(); await pass(30_000);
    expect(relaysAsked).toContain(X); // still asked
    expect(dialog()!.textContent).toContain(`Follow ${NAME}?`);
    expect(dialog()!.textContent).toContain('Skipped x.example.org: it couldn’t be reached and you chose to skip it.');
  });

  it('Settings: relays that may be skipped when down (asked first, checked again when confirmed), and relays skipped when down (Always wait for it); each list only when it has some', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    app.router.tabTo({ name: 'settings' }); await pass(3000);
    expect(document.body.textContent).toContain('Signed in as');
    expect(document.body.textContent).not.toContain('Relays checked for your follow list');
    expect(document.body.textContent).not.toContain('Relays skipped when down');
    localStorage.setItem(consulted(), JSON.stringify([X, 'wss://purplepag.es/']));
    await start(relay(net.list));
    app.router.tabTo({ name: 'settings' }); await pass(3000);
    expect(document.body.textContent).toContain('Relays checked for your follow list');
    expect(document.querySelector('[data-key="skip:wss://purplepag.es/"]')).toBeNull(); // configured: never offered
    document.querySelector<HTMLElement>(`[data-key="skip:${X}"]`)!.click(); await settle();
    expect(dialog()!.textContent).toContain('Skip x.example.org when it can’t be reached or read?');
    dialogButton('Skip when down')!.click(); await settle();
    expect(document.querySelector(`[data-key="always-wait:${X}"]`)).toBeTruthy();
    expect(document.body.textContent).toContain('Relays skipped when down');
    expect(document.body.textContent).not.toContain('Relays checked for your follow list');
    expect(skipped()).toEqual([X]);
    document.querySelector<HTMLElement>(`[data-key="always-wait:${X}"]`)!.click(); await settle();
    expect(document.querySelector(`[data-key="skip:${X}"]`)).toBeTruthy();
    expect(toasts()).toContain('Follow will wait for x.example.org every time');
    expect(skipped()).toEqual([]);
    expect(document.body.textContent).not.toContain('Relays skipped when down');
    expect(JSON.parse(localStorage.getItem(consulted())!)).toContain(X);
  });

  it('the app’s relays changed to name a skipped relay: its skip ends at once (the config setter), and Follow waits for it again', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    localStorage.setItem(consulted(), JSON.stringify([X]));
    await start(relay(net.list));
    await pass(9000);
    expect(await app.skipRelayWhenDown(app.pairing(), X)).toBe(true);
    expect(skipped()).toEqual([X]);
    app.config = { ...app.config, readRelays: [...app.config.readRelays, X] };
    expect(skipped()).toEqual([]);
    app.config = { ...app.config, readRelays: app.config.readRelays.filter((r) => r !== X) };
    expect(skipped()).toEqual([]); // not back by itself
  });

  it('signed in again with a signer whose relays name a skipped relay: its skip ends as the account is written (no Follow, no Settings)', async () => {
    const phone = fakePhone();
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    localStorage.setItem(consulted(), JSON.stringify([X]));
    await start(relay(net.list), '/', { phone });
    await pass(9000);
    expect(await app.skipRelayWhenDown(app.pairing(), X)).toBe(true);
    expect(await app.signOut()).toBe(true);
    expect(skipped()).toEqual([X]); // kept with the account's other Follow settings
    app.router.openDialog({ kind: 'pair' }); await settle();
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => /bunker/i.test(b.textContent!))!.click(); await settle();
    const keyboard = app.router.dialogs.at(-1)!.dialog as { kind: string; onSubmit: (v: string) => void };
    await app.router.closeDialog(); await settle();
    keyboard.onSubmit(`bunker://${getPublicKey(generateSecretKey())}?relay=${encodeURIComponent(X)}`); await settle();
    const t = phone.tries.at(-1)!;
    t.connect.ok(); await settle();
    t.key.ok(ME); await settle(); await pass(3000);
    expect(app.userPubkey).toBe(ME);
    expect(skipped()).toEqual([]);
  });

  it('a configured relay can’t be reached: said, and no Skip when down (it must be fixed where it is set)', async () => {
    signIn();
    net.list = listOf([pk(2)], NOW - 3600);
    await start(relay(net.list));
    await pass(9000);
    unreachable(['wss://purplepag.es/']);
    await openShop(5);
    followButton()!.click(); await settle();
    for (let i = 0; i < 30 && !toasts().some((t) => t.startsWith('Couldn’t reach')); i++) await pass(1000);
    expect(toasts()).toContain('Couldn’t reach wss://purplepag.es, so nothing was changed. Try again later');
    expect(dialog()).toBeNull();
  });
});

describe('suggestions', () => {
  it('go by Nostr follows only, under the follows switch: what was saved on this TV counts for nothing', async () => {
    signIn();
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(5), market: 'gamma', name: 'Five', picture: '', addedAt: 1 }]));
    const calls: unknown[][] = [];
    // The app's own suggestions module, watched: what it is told the person likes.
    vi.doMock('../src/lib/suggest/suggestions', async (real) => {
      const m = await real<typeof import('../src/lib/suggest/suggestions')>();
      const enough = m.Suggester.enough.bind(m.Suggester);
      vi.spyOn(m.Suggester, 'enough').mockImplementation((...args) => { calls.push(args); return enough(...args); });
      return m;
    });
    await start(relay(listOf([pk(2)], NOW - 50)));
    await pass(12_000);
    vi.doUnmock('../src/lib/suggest/suggestions');
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c[1]).toEqual([]);
  });
});
