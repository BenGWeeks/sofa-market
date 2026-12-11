// @vitest-environment jsdom
/** Shops you follow, in the real app: Home, Shops, Search, Settings and signing out, with pretend relays. */
import type { Filter } from 'nostr-tools/filter';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { localFollowSwitch } from '../src/lib/market/follows';
import { sampleProduct, signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const shops = Array.from({ length: 12 }, () => generateSecretKey());
const pk = (n: number) => getPublicKey(shops[n]!);
const ME_SK = generateSecretKey(), ME = getPublicKey(ME_SK);
const item = (title: string, shop = 0, at = NOW, extra: string[][] = []) => signed(shops[shop]!, 30402, [['d', title], ['title', title], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg'], ...extra], '', at);
const set = (kind: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => item(`${kind} ${from + i}`, (from + i) % 12, NOW - i, [['t', kind]]));
const own = (shop: number, n: number, name: string) => Array.from({ length: n }, (_, i) => item(`${name} ${i}`, shop, NOW - 5000 - i));
/** A followed seller who is quiet: nothing of theirs is in the default fixture. */
const QUIET_SK = generateSecretKey(), QUIET = getPublicKey(QUIET_SK);
/** I follow 2, 3 and 4 (4 is saved too), and the quiet one. */
const myList = (keys = [pk(2), pk(3), pk(4), QUIET], at = NOW - 50) => signed(ME_SK, 3, keys.map((k) => ['p', k]), '', at);
const PLEB = 'relay.plebeian.market', CONDUIT = 'relay.conduit.market', DITTO = 'relay.ditto.pub', DAMUS = 'relay.damus.io';
const listingAsks = (who: string) => asked.filter((f) => f.kinds?.includes(30402) && f.authors?.includes(who));

let stop: (() => void) | undefined, app: AppState, flush: () => void, asked: Filter[], sent: string[], reloads = 0;
async function start(relays: Record<string, FakeRelay>, at = '/') {
  stop?.();
  // As a reload does: nothing the app before had waiting goes on (and the clock, which that resets, carries on).
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', at);
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  // A reload is counted, and then done by starting again (`start`), as the test says.
  app.reloadPage = () => { reloads++; };
  const { default: App } = await import('../src/App.svelte');
  // What this app listens to on the window goes with it: an app from an earlier test never hears another's storage.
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
/** What is kept, without the stamp saying whose it was. */
const unstamped = (raw: string | null): object => { const v = JSON.parse(raw ?? '{}') as Record<string, unknown>; return ('~by' in v ? v['~data'] : v) as object; };
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
/** The app asked to reload (once or more): it starts again, from what this TV's storage says. */
const reloaded = async (relays: Record<string, FakeRelay>, at = '/') => { expect(reloads).toBeGreaterThan(0); reloads = 0; await start(relays, at); };
const rows = () => [...document.querySelectorAll<HTMLElement>('.shelf')].map((s) => ({ label: s.getAttribute('aria-label')!, cards: [...s.querySelectorAll('.card:not(.blank) .title')].map((t) => t.textContent!) }));
const row = (label: string) => rows().find((r) => r.label === label);
const click = (key: string) => { document.querySelector<HTMLElement>(`[data-key="${key}"]`)!.click(); flush(); };
const relay = (events = [...set('home', 24), ...own(2, 6, 'Two'), ...own(3, 6, 'Three'), ...own(4, 6, 'Four'), myList(), item('Sexy lingerie set', 2, NOW - 4000)]): FakeRelay =>
  ({ events, after: ((f: Filter) => { asked.push(f); return 10; }) as never });
/** Signed in as me, as signing in leaves it: follows switched on for me. */
const me = () => { localStorage.setItem('sofa-market:identity', ME); localStorage.setItem('sofa-market:follows-on', ME); };
const contactReads = () => asked.filter((f) => f.kinds?.includes(3));
const signedIn = () => { me(); localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(4), market: 'gamma', name: 'Four', picture: '', addedAt: 1 }])); };
/** The Shops page: each heading, and the shops under it. */
const shopsPage = () => {
  const out: { heading: string; shops: { pubkey: string; heart: boolean }[] }[] = [];
  for (const el of document.querySelectorAll('.screen > h2, .screen > .grid')) {
    if (el.tagName === 'H2') out.push({ heading: el.textContent!, shops: [] });
    else { if (!out.length) out.push({ heading: '', shops: [] }); out.at(-1)!.shops.push(...[...el.querySelectorAll<HTMLElement>('.shop')].map((s) => ({ pubkey: s.dataset.key!.replace(/^shop-(gamma-|conduit-)?/, ''), heart: !!s.querySelector('.heart') }))); }
  }
  return out;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  localStorage.clear(); sessionStorage.clear(); asked = []; sent = []; reloads = 0;
  const send = FakeSocket.prototype.send;
  vi.spyOn(FakeSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data) { sent.push(String(data)); return send.call(this, data); });
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('shops you follow, signed in', () => {
  it('get a row on Home, at the top, fit for a living room, and keep the list on this TV', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    // The first time, the list comes after Home began: its row comes below those already there.
    expect(row('New from shops you follow')).toBeDefined();
    // From then on it is kept, so it has its place from the start: at the top, above "Just listed".
    await start({ [PLEB]: relay() });
    await pass(9000);
    const labels = rows().map((r) => r.label);
    expect(labels.slice(0, 2)).toEqual(['New from shops you follow', 'Just listed']);
    expect(labels).not.toContain('From your favourite shops');
    const followed = row('New from shops you follow')!.cards;
    expect(followed.length).toBeGreaterThanOrEqual(5);
    // 2, 3 and 4 (saved on this TV too, which counts for nothing here); and the unfit one never shows.
    expect(followed.every((t) => /^(Two|Three|Four|home)/.test(t))).toBe(true);
    expect(followed.some((t) => t.startsWith('Two')) && followed.some((t) => t.startsWith('Three'))).toBe(true);
    expect(rows().flatMap((r) => r.cards)).not.toContain('Sexy lingerie set');
    const kept = JSON.parse(localStorage.getItem('sofa-market:follows')!) as { owner: string; shops: { pubkey: string }[] };
    expect(kept.owner).toBe(ME);
    expect(kept.shops.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3), pk(4)].sort());
    // Only the one question carried my key; nothing was published or signed.
    expect(contactReads().every((f) => f.authors!.length === 1 && f.authors![0] === ME)).toBe(true);
    expect(contactReads().length).toBeGreaterThan(0);
    expect(sent.filter((m) => m.startsWith('["EVENT"') || m.startsWith('["AUTH"'))).toEqual([]);
  });

  it('come first in Shops, each once, marked as followed', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    const page = shopsPage();
    expect(page.map((g) => g.heading)).toEqual(['Shops you follow', 'More shops']);
    expect(page[0]!.shops.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3), pk(4)].sort());
    expect(page[0]!.shops.every((s) => s.heart)).toBe(true);
    expect(document.querySelector('.shop .heart')!.getAttribute('aria-label')).toBe('Followed on Nostr');
    expect(page[1]!.shops.some((s) => s.heart)).toBe(false);
    expect(page[1]!.shops.map((s) => s.pubkey)).not.toEqual(expect.arrayContaining([pk(2)]));
    expect(page[1]!.shops.some((s) => [pk(2), pk(3), pk(4)].includes(s.pubkey))).toBe(false);
    expect(page[1]!.shops.length).toBeGreaterThan(3);
  });

  it('come first in Search, which shows the same results otherwise', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(app.follows.shops).toHaveLength(3);
    await start({ [PLEB]: relay() }, '/?q=home');
    await pass(9000);
    const titles = [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent!);
    expect(titles).toHaveLength(24);
    const mine = (t: string) => [2, 3, 4].includes(Number(t.split(' ')[1]) % 12);
    const firsts = titles.slice(0, titles.filter(mine).length);
    expect(firsts.every(mine)).toBe(true);
  });

  it('“Use who I follow on Nostr” in Settings: on by default, and off forgets the list and gives Shops back as it was', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    app.router.tabTo({ name: 'settings' }); await pass(500);
    const button = () => document.querySelector<HTMLElement>('[data-key="use-follows"]')!;
    expect(button().textContent).toBe('Use who I follow on Nostr: on');
    expect(button().getAttribute('aria-pressed')).toBe('true');
    click('use-follows');
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    // Off is the account's own, and only a removal: nothing TV-wide is remembered.
    expect(localStorage.getItem('sofa-market:use-follows')).toBeNull();
    expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
    // The page reloads, with nothing from before.
    await reloaded({ [PLEB]: relay() });
    const reads = contactReads().length;
    app.router.tabTo({ name: 'settings' }); await pass(500);
    expect(button().textContent).toBe('Use who I follow on Nostr: off');
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(shopsPage().map((g) => g.heading)).toEqual(['']);
    expect(shopsPage()[0]!.shops.some((s) => s.heart)).toBe(false);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(row('New from shops you follow')).toBeUndefined();
    // The favourite shops row goes too (saved on this TV included), and Follow still works.
    expect(document.querySelector('[data-key^="fav-"], [data-key^="saved-"]')).toBeNull();
    expect(contactReads()).toHaveLength(reads);
    // And on again: read at once.
    app.router.tabTo({ name: 'settings' }); await pass(500);
    click('use-follows'); await pass(9000);
    expect(reloads).toBe(0);
    expect(contactReads().length).toBeGreaterThan(reads);
    expect(app.follows.shops).toHaveLength(3);
  });
});

describe('signed out', () => {
  it('nothing changes: no follow list is asked for, and Home and Shops are as they were', async () => {
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(4), market: 'gamma', name: 'Four', picture: '', addedAt: 1 }]));
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(contactReads()).toEqual([]);
    expect(row('New from shops you follow')).toBeUndefined();
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(shopsPage().map((g) => g.heading)).toEqual(['']);
    app.router.tabTo({ name: 'settings' }); await pass(500);
    expect(document.querySelector('[data-key="use-follows"]')).toBeNull();
  });

  it('signing out forgets the list on this TV, and Home is laid out without it', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(localStorage.getItem('sofa-market:follows')).not.toBeNull();
    expect(app.follows.following.size).toBeGreaterThan(0);
    expect(await app.signOut()).toBe(true);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    const reads = contactReads().length;
    await reloaded({ [PLEB]: relay() });
    await pass(9000);
    expect(app.follows.shops).toEqual([]);
    expect(row('New from shops you follow')).toBeUndefined();
    expect(contactReads()).toHaveLength(reads);
  });
});

describe('after the review', () => {
  it('stops asking which follows sell as soon as it is switched off (or signed out): not one more batch', async () => {
    const many = Array.from({ length: 700 }, () => getPublicKey(generateSecretKey()));
    me();
    await start({ [PLEB]: { events: [...set('home', 24), myList([...many, pk(2)])], after: ((f: Filter) => { asked.push(f); return f.kinds?.includes(30402) && (f.authors?.length ?? 0) > 40 ? 3000 : 10; }) as never } });
    const batches = () => asked.filter((f) => f.kinds?.includes(30402) && (f.authors?.length ?? 0) > 40).length;
    await pass(2000);
    expect(batches()).toBe(1); // the first of five, waiting for its answer: one at a time
    app.setUseFollows(false);
    await pass(30_000);
    expect(batches()).toBe(1);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
  });

  it('a window that hasn’t heard of a sign-out elsewhere puts nothing back, and then signs out too', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(app.follows.shops).toHaveLength(3);
    // Another window signs out: it clears these, and this one hears of it a moment later.
    localStorage.removeItem('sofa-market:identity'); localStorage.removeItem('sofa-market:follows');
    app.follows.seen([{ pubkey: QUIET, market: 'gamma', test: false }]);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' }));
    await reloaded({ [PLEB]: relay() });
    await pass(9000);
    expect(app.userPubkey).toBe('');
    expect(app.follows.shops).toEqual([]);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
  });

  it('“Use who I follow on Nostr” switched off in another window is off in this one too', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    localStorage.removeItem('sofa-market:follows-on'); localStorage.removeItem('sofa-market:follows');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:follows-on' }));
    await reloaded({ [PLEB]: relay() });
    await pass(9000);
    expect(app.follows.on).toBe(false);
    expect(app.follows.shops).toEqual([]);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    expect(row('New from shops you follow')).toBeUndefined();
  });

  it('signing out leaves nothing on Home, or kept for next time, that was read only for the shops followed', async () => {
    signedIn();
    // This relay only answers questions about given shops: its listings come to Home only through the followed row.
    const followOnly: FakeRelay = { events: own(2, 6, 'Two').map((e, i) => signed(shops[2]!, 30402, e.tags, '', NOW + 10 - i)), after: ((f: Filter) => (f.authors ? 10 : 'silent')) as never };
    await start({ [PLEB]: relay([...set('home', 3), myList()]), [DITTO]: followOnly }); // little for everybody, so there is room
    await pass(12_000);
    expect(rows().flatMap((r) => r.cards).some((t) => t.startsWith('Two'))).toBe(true); // the fixture does what it says
    expect(localStorage.getItem('sofa-market:last-visit')).toContain('Two ');
    expect(await app.signOut()).toBe(true);
    // At once, before the page reloads.
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Two ');
    await reloaded({ [PLEB]: relay([...set('home', 3)]), [DITTO]: followOnly });
    await pass(12_000);
    expect(row('Just listed')!.cards.length).toBeGreaterThan(0);
    expect(rows().flatMap((r) => r.cards).some((t) => t.startsWith('Two'))).toBe(false);
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Two ');
  });

  it('a newer list changes who is in the followed row and its “See all”, and an empty one takes the row away', async () => {
    me();
    const r = relay();
    await start({ [PLEB]: r });
    await pass(9000);
    expect(row('New from shops you follow')!.cards.some((t) => t.startsWith('Two'))).toBe(true);
    r.events.push(myList([pk(3), pk(4)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read;
    expect(row('New from shops you follow')!.cards.length).toBeGreaterThan(0);
    // Only shops 3 and 4 now (their "home" listings too): none of shop 2's.
    expect(row('New from shops you follow')!.cards.every((t) => /^(Three|Four)/.test(t) || [3, 4].includes(Number(t.split(' ')[1]) % 12))).toBe(true);
    asked = [];
    void app.visit().all('followed'); await pass(3000);
    expect(asked.some((f) => f.kinds?.includes(30402) && f.authors?.includes(pk(3)))).toBe(true);
    expect(listingAsks(pk(2))).toEqual([]);
    r.events.push(myList([], NOW - 10));
    const again = app.follows.refresh(true); await pass(9000); await again;
    expect(row('New from shops you follow')).toBeUndefined();
  });

  it('Search: the shops you follow come first across every answer, and the focused card keeps the focus', async () => {
    me();
    const plain = Array.from({ length: 6 }, (_, i) => item(`home plain ${i}`, 5 + i, NOW - i, [['t', 'home']]));
    const theirs = Array.from({ length: 4 }, (_, i) => item(`home Two ${i}`, 2, NOW - 100 - i, [['t', 'home']]));
    const relays = () => ({ [PLEB]: relay([...plain, myList()]), [CONDUIT]: { events: theirs, after: ((f: Filter) => (f.authors ? 10 : 4000)) as never } });
    await start(relays());
    await pass(12_000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
    await start(relays(), '/?q=home');
    await pass(1500);
    const titles = () => [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent!);
    expect(titles().every((t) => t.startsWith('home plain'))).toBe(true); // the slow relay hasn't answered yet
    // The viewer has moved (a key press): from then on the focus is theirs, on the second card.
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); flush();
    const card = document.querySelectorAll<HTMLElement>('.content .card')[1]!;
    card.focus();
    await pass(12_000);
    expect(titles()).toHaveLength(10);
    expect(titles().slice(0, 4).every((t) => t.startsWith('home Two'))).toBe(true);
    expect(document.activeElement).toBe(card);
    expect(card.isConnected).toBe(true);
  });

  it('a followed seller found only by opening its shop is never asked about for Home', async () => {
    signedIn();
    // Only a question about that one shop finds the quiet seller's listing.
    const quiet: FakeRelay = { events: [signed(QUIET_SK, 30402, [['d', 'q'], ['title', 'Quiet pot'], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg']], '', NOW - 7000)], after: ((f: Filter) => (f.authors?.length === 1 ? 10 : 'silent')) as never };
    await start({ [PLEB]: relay(), [DAMUS]: quiet });
    await pass(12_000);
    expect(app.follows.shops.map((s) => s.pubkey)).not.toContain(QUIET);
    app.router.push({ name: 'shop', pubkey: QUIET }); await pass(9000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(QUIET); // shown in Shops from now on
    // The next start: Home asks only about the shops found by asking about the whole list.
    asked = [];
    await start({ [PLEB]: relay(), [DAMUS]: quiet });
    await pass(12_000);
    expect(row('New from shops you follow')).toBeDefined();
    expect(listingAsks(QUIET)).toEqual([]);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(shopsPage()[0]!.shops.map((s) => s.pubkey)).toContain(QUIET);
  });
});

describe('after the second review', () => {
  const others = () => { localStorage.removeItem('sofa-market:identity'); localStorage.removeItem('sofa-market:follows'); };
  const heard = async (key: string) => { window.dispatchEvent(new StorageEvent('storage', { key })); await pass(100); };
  const titles = () => [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent!);
  /** Only questions about given shops are answered: these listings reach Home only by asking about those shops. */
  const followOnly = (events: ReturnType<typeof item>[], after?: (f: Filter) => number | 'silent'): FakeRelay =>
    ({ events, after: ((f: Filter) => (f.authors && f.kinds?.includes(30402) ? after?.(f) ?? 10 : f.authors ? 10 : 'silent')) as never });
  const fresh = (shop: number, n: number, name: string) => own(shop, n, name).map((e, i) => signed(shops[shop]!, 30402, e.tags, '', NOW + 10 - i));

  it('another window signing out reloads this one, wherever it is (a “See all” of the followed row, say)', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    app.router.push({ name: 'list', id: 'followed' }); await pass(3000);
    expect(titles().some((t) => t.startsWith('Two'))).toBe(true);
    others(); await heard('sofa-market:identity');
    await reloaded({ [PLEB]: relay() });
    expect(app.router.stack.map((e) => e.screen.name)).toEqual(['home']);
    expect(app.userPubkey).toBe('');
  });

  it('signing out stops asking about last time’s listings, which may have been read for the shops followed', async () => {
    signedIn();
    const { pack } = await import('../src/lib/market/saved');
    const hex = (n: number) => n.toString(16).padStart(64, '0');
    const shelf = Array.from({ length: 225 }, (_, i) => sampleProduct({ address: `30402:${pk(i % 12)}:s${i}`, pubkey: pk(i % 12), d: `s${i}`, id: hex(5000 + i), title: `Shelf ${i}`, createdAt: NOW - 100 - i, shipping: [] }));
    localStorage.setItem('sofa-market:last-visit', pack(shelf, []));
    const confirms = () => asked.filter((f) => f.kinds?.includes(30402) && f['#d']).length;
    await start({ [PLEB]: { events: [...set('home', 24), myList()], after: ((f: Filter) => { asked.push(f); return f.kinds?.includes(30402) && f['#d'] ? 4000 : 10; }) as never } });
    await pass(3000);
    expect(confirms()).toBe(2); // two batches of 100, waiting for their answer; 25 to go
    expect(await app.signOut()).toBe(true);
    expect(localStorage.getItem('sofa-market:last-visit')).toBeNull();
    // The reload stops the rest; and with nothing kept, nothing of last time's is asked about again.
    asked = [];
    await reloaded({ [PLEB]: { events: set('home', 24), after: ((f: Filter) => { asked.push(f); return 10; }) as never } });
    await pass(30_000);
    expect(confirms()).toBe(0);
  });

  it('finding which follows sell stops when another window signs out or switches it off, before it has heard', async () => {
    const many = Array.from({ length: 700 }, () => getPublicKey(generateSecretKey()));
    for (const elsewhere of [() => localStorage.removeItem('sofa-market:follows-on'), () => localStorage.removeItem('sofa-market:identity')]) {
      localStorage.clear(); asked = [];
      me();
      await start({ [PLEB]: { events: [...set('home', 24), myList([...many, pk(2)])], after: ((f: Filter) => { asked.push(f); return f.kinds?.includes(30402) && (f.authors?.length ?? 0) > 40 ? 3000 : 10; }) as never } });
      const batches = () => asked.filter((f) => f.kinds?.includes(30402) && (f.authors?.length ?? 0) > 40).length;
      await pass(2000);
      expect(batches()).toBe(1);
      elsewhere(); // and this window hasn't had the storage event yet
      await pass(30_000);
      expect(batches()).toBe(1);
      expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    }
  });

  it('a newer list that follows other shops brings the row back with theirs', async () => {
    signedIn();
    const pleb = relay([...set('home', 24), myList([pk(2)])]);
    await start({ [PLEB]: pleb, [DITTO]: followOnly([...fresh(2, 6, 'Two'), ...fresh(3, 6, 'Three')]) });
    await pass(12_000);
    expect(row('New from shops you follow')!.cards.some((t) => t.startsWith('Two'))).toBe(true);
    pleb.events.push(myList([pk(3)], NOW - 20));
    const read = app.follows.refresh(true); await pass(12_000); await read;
    const cards = row('New from shops you follow')?.cards ?? [];
    expect(cards.some((t) => t.startsWith('Three'))).toBe(true);
    expect(cards.some((t) => t.startsWith('Two'))).toBe(false);
  });

  it('who the row is about changing while it is being read: it is read again, for them', async () => {
    signedIn();
    let asks = 0;
    const pleb = relay([...set('home', 24), myList([pk(2)])]);
    // The first question about shop 2 (finding who sells) is answered at once; the row's own, slowly.
    const ditto = followOnly([...fresh(2, 6, 'Two'), ...fresh(3, 6, 'Three')], (f) => (f.authors!.includes(pk(2)) && ++asks === 2 ? 4000 : 10));
    await start({ [PLEB]: pleb, [DITTO]: ditto });
    // (The row is read once Home's first reads have made room: this relay never answers those, so they take their full time.)
    for (let i = 0; i < 60 && asks < 2; i++) await pass(250);
    expect(asks).toBe(2);
    pleb.events.push(myList([pk(3)], NOW - 20));
    const read = app.follows.refresh(true); await pass(12_000); await read;
    expect(row('New from shops you follow')?.cards.some((t) => t.startsWith('Three'))).toBe(true);
  });

  it('a list kept by an earlier version, with a shop only seen while browsing, never puts it in Home’s questions', async () => {
    signedIn();
    // 3f33ae3 kept both kinds alike in `shops`, and had no `seen`.
    localStorage.setItem('sofa-market:follows', JSON.stringify({ owner: ME, list: { id: myList().id, at: NOW - 50, follows: [pk(2), pk(3), pk(4), QUIET] }, readAt: Date.now(), shops: [{ pubkey: QUIET, market: 'gamma' }, { pubkey: pk(2), market: 'gamma' }] }));
    const quiet: FakeRelay = { events: [signed(QUIET_SK, 30402, [['d', 'q'], ['title', 'Quiet pot'], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg']], '', NOW - 7000)], after: ((f: Filter) => (f.authors?.length === 1 ? 10 : 'silent')) as never };
    await start({ [PLEB]: relay(), [DAMUS]: quiet });
    // Shown at once, in Shops, but not one Home asks about.
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(QUIET);
    expect(app.follows.discovered.map((s) => s.pubkey)).not.toContain(QUIET);
    await pass(12_000);
    expect(row('New from shops you follow')).toBeDefined();
    // Only asking about the whole list named it (and that didn't find it).
    expect(listingAsks(QUIET).length).toBeGreaterThan(0);
    expect(listingAsks(QUIET).every((f) => f.authors!.length === 4)).toBe(true);
    expect(app.follows.discovered.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3), pk(4)].sort());
  });

  it('Settings shows the setting switched on in another window, before there is any list', async () => {
    localStorage.setItem('sofa-market:identity', ME); localStorage.setItem('sofa-market:use-follows', 'off');
    await start({ [PLEB]: relay() });
    app.router.tabTo({ name: 'settings' }); await pass(500);
    const button = () => document.querySelector<HTMLElement>('[data-key="use-follows"]')!;
    expect(button().textContent).toBe('Use who I follow on Nostr: off');
    localStorage.removeItem('sofa-market:use-follows'); localStorage.setItem('sofa-market:follows-on', ME);
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:follows-on' }));
    await reloaded({ [PLEB]: { events: relay().events, after: ((f: Filter) => (f.kinds?.includes(3) ? 'silent' : 10)) as never } });
    app.router.tabTo({ name: 'settings' }); await pass(500);
    expect(app.follows.shops).toEqual([]);
    expect(button().textContent).toBe('Use who I follow on Nostr: on');
    expect(button().getAttribute('aria-pressed')).toBe('true');
  });

  it('with storage refusing writes (signed in for this session only), the list read is used, and not read again every five minutes', async () => {
    await start({ [PLEB]: relay() });
    await pass(3000);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(app.adoptIdentity(ME)).toBe(true);
    await pass(9000);
    expect(app.follows.shops.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3), pk(4)].sort());
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    const reads = contactReads().length, sweeps = listingAsks(QUIET).length;
    app.router.tabTo({ name: 'shops' }); await pass(6 * 60_000);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(contactReads()).toHaveLength(reads);
    expect(listingAsks(QUIET)).toHaveLength(sweeps);
    expect(app.follows.shops).toHaveLength(3);
  });

  it('Shops: a shop that moves into “Your shops” keeps the focus', async () => {
    signedIn();
    const pleb = relay();
    await start({ [PLEB]: pleb });
    await pass(9000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    const key = `shop-${pk(5)}`, card = () => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
    expect(shopsPage()[1]!.shops.map((s) => s.pubkey)).toContain(pk(5));
    // The viewer has moved (a key press), and is on shop 5's card, in "More shops".
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); flush();
    card().focus();
    expect(document.activeElement).toBe(card());
    pleb.events.push(myList([pk(2), pk(3), pk(4), QUIET, pk(5)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read; flush();
    expect(shopsPage()[0]!.shops.map((s) => s.pubkey)).toContain(pk(5));
    expect(document.activeElement).toBe(card());
    expect(document.querySelector('.screen > .grid')!.contains(card())).toBe(true);
  });

  it('who sells is looked for only once Home has had its first answer, one question at a time', async () => {
    me();
    // Everybody's listings come slowly; the follow list at once.
    await start({ [PLEB]: { events: relay().events, after: ((f: Filter) => { asked.push(f); return f.kinds?.includes(30402) && !f.authors ? 3000 : 10; }) as never } });
    const sweeps = () => asked.filter((f) => f.kinds?.includes(30402) && f.authors?.length === 4);
    await pass(2500);
    expect(contactReads().length).toBeGreaterThan(0);
    expect(sweeps()).toEqual([]);
    await pass(1000);
    expect(sweeps()).toHaveLength(1);
    await pass(9000);
    expect(app.follows.shops).toHaveLength(3);
  });

  it('a follow list too big for any other kind of event (3,500 people, over 256 KB) is read', async () => {
    me();
    const strangers = Array.from({ length: 3500 }, () => getPublicKey(generateSecretKey()));
    const big = signed(ME_SK, 3, [...strangers, pk(2), pk(3)].map((k) => ['p', k, 'wss://relay.example.com/', 'a friend of mine']), '', NOW - 50);
    expect(JSON.stringify(big.tags).length).toBeGreaterThan(256 * 1024);
    await start({ [PLEB]: relay([...set('home', 24), ...own(2, 6, 'Two'), ...own(3, 6, 'Three'), big]) });
    await pass(30_000);
    expect(app.follows.follows).toHaveLength(2000);
    expect(app.follows.shops.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3)].sort());
  });

  it('the follow list waits for purplepag.es, which is often slow', async () => {
    me();
    await start({ [PLEB]: relay([...set('home', 24), ...own(2, 6, 'Two')]), 'purplepag.es': { events: [myList()], after: 1500 } });
    await pass(9000);
    expect(app.follows.follows).toHaveLength(4);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
  });

  it('signing out forgets the names and pictures of the shops followed; signed out, nothing is marked as theirs, saved on this TV or not', async () => {
    signedIn();
    const face = (n: number) => signed(shops[n]!, 0, [], JSON.stringify({ name: `Shop number ${n}` }), NOW);
    await start({ [PLEB]: relay([...relay().events, face(2), face(3), face(4)]) });
    await pass(9000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    const kept = () => Object.keys(unstamped(localStorage.getItem('sofa-market:shop-faces')));
    expect(kept()).toEqual(expect.arrayContaining([pk(2), pk(3), pk(4)]));
    expect(await app.signOut()).toBe(true);
    // Every name and picture goes (any may have been read for the shops followed), and is looked up again as shops show.
    expect(kept()).toEqual([]);
    await pass(9000);
    expect(shopsPage()[0]!.shops.some((s) => s.heart)).toBe(false);
    expect(document.querySelector('[data-key^="saved-"]')).toBeNull();
  });
});

describe('after the third review: what isn’t about who is signed in', () => {
  it('a slow relay’s answer counts when looking for which follows sell', async () => {
    me();
    // The only listing of shop 2 is on a relay that isn't a marketplace's, and answers after 1.8 s.
    const slow: FakeRelay = { events: own(2, 1, 'Two'), after: ((f: Filter) => (f.authors && f.kinds?.includes(30402) ? 1800 : f.authors ? 10 : 'silent')) as never };
    await start({ [PLEB]: relay([...set('home', 24).filter((e) => !e.tags.some((t) => t[1]?.startsWith('home') && Number(t[1].split(' ')[1]) % 12 === 2)), myList()]), [DITTO]: slow });
    await pass(15_000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
  });

  it('looking for which follows sell starts once Home has drawn its first cards', async () => {
    me();
    const drawn: number[] = [];
    // Listings come in at once from one relay, but none Home shows (no picture); the others' a second later.
    const bare = Array.from({ length: 6 }, (_, i) => signed(shops[7]!, 30402, [['d', `bare ${i}`], ['title', `Bare ${i}`], ['price', '15000', 'SATS']], '', NOW - i));
    await start({ [PLEB]: { events: relay().events, after: ((f: Filter) => {
      asked.push(f);
      if (f.kinds?.includes(30402) && f.authors?.length === 4) drawn.push(document.querySelectorAll('.shelf .card:not(.blank)').length);
      return f.kinds?.includes(30402) && !f.authors ? 1000 : 10;
    }) as never }, [CONDUIT]: { events: bare, after: 10 } });
    await pass(12_000);
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn[0]).toBeGreaterThan(0);
  });

  it('a window signed in while storage refused it reloads for a sign-in and sign-out in another window later', async () => {
    await start({ [PLEB]: relay() });
    await pass(3000);
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(app.adoptIdentity(ME)).toBe(true);
    await pass(9000);
    expect(app.follows.shops).toHaveLength(3);
    setItem.mockRestore();
    // Storage works again: another window signs in as the same key (this one reloads), then out (and again).
    me();
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' }));
    await reloaded({ [PLEB]: relay() }); await pass(9000);
    expect(app.userPubkey).toBe(ME);
    localStorage.removeItem('sofa-market:identity');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' }));
    await reloaded({ [PLEB]: relay() });
    expect(app.userPubkey).toBe('');
    expect(app.follows.shops).toEqual([]);
    // And nothing is written back later.
    app.router.tabTo({ name: 'shops' }); await pass(7 * 3_600_000);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
  });
});


describe('signing out clears what was read for the shops followed, then reloads, in every window', () => {
  const others = () => { localStorage.removeItem('sofa-market:identity'); localStorage.removeItem('sofa-market:follows'); };
  const heard = async (key: string) => { window.dispatchEvent(new StorageEvent('storage', { key })); await pass(100); };
  const titles = () => [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent!);
  const fresh = (shop: number, n: number, name: string) => own(shop, n, name).map((e, i) => signed(shops[shop]!, 30402, e.tags, '', NOW + 10 - i));
  /** Answers only questions about given shops: its listings come only by asking about the shops followed. */
  const followOnly = (events: ReturnType<typeof item>[]): FakeRelay => ({ events, after: ((f: Filter) => { asked.push(f); return f.authors ? 10 : 'silent'; }) as never });
  /** Shop 6 sells nothing anybody else is shown: its listings, and their addresses. I follow it, and 7. */
  const sixes = fresh(6, 6, 'Six'), sixDs = sixes.map((e) => e.tags.find((t) => t[0] === 'd')![1]!);
  const mine = (keys = [pk(6), pk(7)], at = NOW - 50) => signed(ME_SK, 3, keys.map((k) => ['p', k]), '', at);
  const oldAsks = () => asked.filter((f) => f.authors?.includes(pk(6)) || f['#d']?.some((d) => sixDs.includes(d)));
  const sixShown = () => rows().flatMap((r) => r.cards).some((t) => t.startsWith('Six'));
  const faces = () => Object.keys(unstamped(localStorage.getItem('sofa-market:shop-faces')));
  const face = (n: number) => signed(shops[n]!, 0, [], JSON.stringify({ name: `Shop number ${n}` }), NOW);

  const PURGED = ['sofa-market:last-visit', 'sofa-market:shop-faces', 'sofa-market:follows', 'sofa-market:follow-owner', 'sofa-market:purge-pending'];
  const kept = () => Object.fromEntries(PURGED.map((k) => [k, localStorage.getItem(k)]));
  const clean = Object.fromEntries(PURGED.map((k) => [k, null]));
  const relays = () => ({ [PLEB]: relay([...set('home', 3), mine(), face(6)]), [DITTO]: followOnly(sixes) });
  /** Signed in as me, following 6 and 7, with Home and Shops seen: all kept on this TV. */
  const session = async () => {
    signedIn();
    await start(relays());
    await pass(12_000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(localStorage.getItem('sofa-market:last-visit')).toContain('Six ');
    expect(faces()).toContain(pk(6));
    expect(localStorage.getItem('sofa-market:follow-owner')).toBe(ME);
  };
  /** Started again signed out (or switched off): nothing of theirs shown, asked for, or kept. */
  const nothingOfTheirs = async () => {
    asked = [];
    await start(relays());
    await pass(12_000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(sixShown()).toBe(false);
    expect(oldAsks().filter((f) => !f.kinds?.includes(3))).toEqual([]);
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Six ');
    expect(faces()).not.toContain(pk(6));
    expect(localStorage.getItem('sofa-market:follow-owner')).toBeNull();
    expect(localStorage.getItem('sofa-market:purge-pending')).toBeNull();
  };

  for (const [how, leave] of [['signing out', async () => { expect(await app.signOut()).toBe(true); }], ['switching it off', async () => { app.setUseFollows(false); }]] as const) {
    it(`${how}: this TV's storage is clean before the page reloads, and the next page has nothing of theirs`, async () => {
      await session();
      let atReload: Record<string, string | null> = {};
      app.reloadPage = () => { reloads++; atReload = kept(); };
      await leave();
      expect(reloads).toBe(1);
      expect(atReload).toEqual(clean);
      // Whether their follows were used goes too, once signed out; switched off, it is off.
      expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
      expect(Number(localStorage.getItem('sofa-market:follows-epoch'))).toBeGreaterThan(0);
      // The suggestions server was asked to forget (offline here): owed, for this epoch, until it says it has.
      expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBe(localStorage.getItem('sofa-market:follows-epoch'));
      reloads = 0;
      await nothingOfTheirs();
    });
  }

  it('a window that never read the list signs out: a new Home, signed out, shows and asks for nothing of theirs', async () => {
    await session();
    // Another window, opened before the list was kept, that never reads it (its relays don't answer for it).
    localStorage.removeItem('sofa-market:follows');
    localStorage.removeItem(`sofa-market:follow-known:${ME}`);
    await start({ [PLEB]: { events: set('home', 3), after: ((f: Filter) => (f.kinds?.includes(3) ? 'silent' : 10)) as never } });
    await pass(3000);
    expect(app.follows.follows).toEqual([]);
    expect(await app.signOut()).toBe(true);
    expect(reloads).toBe(1);
    expect(kept()).toEqual(clean);
    await nothingOfTheirs();
  });

  /** Every state this TV's storage passes through while `act` runs (after each write to it). */
  const states = async (act: () => unknown): Promise<Record<string, string>[]> => {
    const shots: Record<string, string>[] = [], set = Storage.prototype.setItem, remove = Storage.prototype.removeItem;
    const shot = (storage: Storage) => { if (storage === localStorage) shots.push({ ...localStorage } as Record<string, string>); };
    const a = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { set.call(this, k, v); shot(this); });
    const b = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) { remove.call(this, k); shot(this); });
    try { await act(); } finally { a.mockRestore(); b.mockRestore(); }
    return shots;
  };
  for (const [how, act, gone] of [
    ['signing out', () => app.signOut(), (s: Record<string, string>) => !('sofa-market:identity' in s)],
    ['switching it off', () => app.setUseFollows(false), (s: Record<string, string>) => !('sofa-market:follows-on' in s)],
  ] as const) {
    it(`the page went at any point while ${how}: never back where it was, and the next start finishes clearing`, async () => {
      await session();
      const shots = await states(act);
      expect(shots.length).toBeGreaterThan(5);
      // Signed out (or switched off) before anything else is touched.
      for (const shot of shots) if (!gone(shot)) expect(shot['sofa-market:last-visit'] && !shot['sofa-market:purge-pending']).toBeTruthy();
      expect(gone(shots.at(-1)!)).toBe(true);
      for (const shot of shots.filter(gone)) {
        localStorage.clear();
        for (const [k, v] of Object.entries(shot)) localStorage.setItem(k, v);
        await nothingOfTheirs();
        if (how === 'signing out') expect(app.userPubkey).toBe(''); else expect(app.follows.on).toBe(false);
        expect(localStorage.getItem('sofa-market:follows')).toBeNull();
      }
    });
  }

  describe('with no room in storage for the forget owed', () => {
    /** The suggestions server, with what it worked out from their follows still kept. */
    const server = (how: () => 'up' | 'down' | 'silent') => {
      const s = { kept: new Set(['six-0', 'six-1', 'six-2']), forgets: [] as string[], order: [] as string[] };
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith('/forget')) throw new Error('offline');
        if (how() === 'silent') { s.order.push('forget (no answer)'); return new Promise<Response>(() => {}); }
        if (how() === 'down') { s.order.push('forget (down)'); throw new Error('down'); }
        // Had, and answered a little later.
        s.forgets.push((init?.headers as Record<string, string>)['X-Sofa-Market-Epoch']!); s.kept.clear();
        await new Promise((r) => setTimeout(r, 500));
        s.order.push('forget');
        return new Response('{"ok":true}');
      });
      return s;
    };
    const full = () => {
      const set = Storage.prototype.setItem;
      return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { if (this === localStorage && k.startsWith('sofa-market:')) throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); });
    };
    const NOT_FORGOTTEN = 'What was worked out from the shops you follow couldn’t be deleted yet. The TV keeps trying while Sofa Market is open.';

    it('it is asked for before the reload, which waits for it: nothing worked out from their follows is left', async () => {
      const s = server(() => 'up');
      await session();
      app.reloadPage = () => { reloads++; s.order.push('reload'); };
      const refusing = full();
      try {
        expect(await app.signOut()).toBe(true);
        await pass(400);
        expect(reloads).toBe(0);
        await pass(100);
      } finally { refusing.mockRestore(); }
      expect(s.order).toEqual(['forget', 'reload']);
      expect(s.kept.size).toBe(0);
      expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBeNull();
      await reloaded(relays());
      expect(app.toasts.map((t) => t.text)).toEqual(['Signed out']);
      await pass(60_000);
      expect(s.forgets).toHaveLength(1);
    });

    it('if the server doesn’t answer in a moment, the page reloads all the same, says so, and asks again until it has', async () => {
      let how: 'up' | 'down' | 'silent' = 'silent';
      const s = server(() => how);
      await session();
      app.reloadPage = () => { reloads++; s.order.push('reload'); };
      const refusing = full();
      try {
        app.setUseFollows(false);
        await pass(2900);
        expect(reloads).toBe(0);
        await pass(100);
      } finally { refusing.mockRestore(); }
      expect(s.order).toEqual(['forget (no answer)', 'reload']);
      expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBeNull();
      how = 'down';
      await reloaded(relays());
      expect(app.router.current.screen.name).toBe('settings');
      expect(app.toasts.map((t) => t.text)).toEqual([NOT_FORGOTTEN]);
      await pass(1000);
      how = 'up'; await pass(60_000);
      expect(s.order.slice(2)).toEqual(['forget (down)', 'forget']);
      expect(s.kept.size).toBe(0);
      await start(relays()); // once only
      expect(app.toasts).toEqual([]);
    });

    it('handed on from page to page until the server has it: a retry that fails, or never answers, isn’t the last', async () => {
      let how: 'up' | 'down' | 'silent' = 'down';
      const s = server(() => how);
      await session();
      app.reloadPage = () => { reloads++; s.order.push('reload'); };
      const refusing = full();
      try { app.setUseFollows(false); await pass(0); } finally { refusing.mockRestore(); }
      expect(s.order).toEqual(['forget (down)', 'reload']);
      await reloaded(relays());
      await pass(1000);
      expect(s.order.slice(2)).toEqual(['forget (down)']);
      // An ordinary reload: still owed, and asked for at once (no answer this time).
      how = 'silent';
      await start(relays());
      expect(app.toasts).toEqual([]);
      await pass(1000);
      expect(s.order.slice(3)).toEqual(['forget (no answer)']);
      // Given up on after 10 seconds; asked again a minute after that.
      how = 'up';
      await pass(70_000);
      expect(s.order.slice(4)).toEqual(['forget']);
      expect(s.kept.size).toBe(0);
      expect(sessionStorage.getItem('sofa-market:forget-owed')).toBeNull();
      await start(relays());
      await pass(120_000);
      expect(s.order).toHaveLength(5);
    });

    it('while the reload waits, the page shows nothing new', async () => {
      server(() => 'silent');
      await session();
      const refusing = full();
      try {
        app.setUseFollows(false);
        app.router.push({ name: 'category', tag: 'home' });
        await pass(2500);
        expect(reloads).toBe(0);
        expect(titles()).toEqual([]);
      } finally { refusing.mockRestore(); }
    });

    it('switched off with no room until the clearing frees some: remembered then, so a restart with room again leaves it off', async () => {
      await session();
      localStorage.removeItem('sofa-market:follows-seen'); // the first start had no room for it
      const set = Storage.prototype.setItem;
      const tight = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (this === localStorage && k.startsWith('sofa-market:') && localStorage.getItem('sofa-market:last-visit') !== null) throw new DOMException('full', 'QuotaExceededError');
        set.call(this, k, v);
      });
      try { app.setUseFollows(false); await pass(3000); } finally { tight.mockRestore(); }
      expect([localStorage.getItem('sofa-market:follows-on'), localStorage.getItem('sofa-market:follows-seen')]).toEqual([null, '1']);
      localStorage.removeItem('sofa-market:favourite-shops'); // room again
      asked = [];
      await reloaded(relays());
      await pass(12_000);
      expect(app.follows.on).toBe(false);
      expect(contactReads()).toEqual([]);
    });

    it('if it fails at once, the page reloads at once, and the next says so', async () => {
      const s = server(() => 'down');
      await session();
      app.reloadPage = () => { reloads++; s.order.push('reload'); };
      const refusing = full();
      try { expect(await app.signOut()).toBe(true); await pass(0); } finally { refusing.mockRestore(); }
      expect(s.order).toEqual(['forget (down)', 'reload']);
      await reloaded(relays());
      expect(app.toasts.map((t) => t.text)).toEqual(['Signed out', NOT_FORGOTTEN]);
    });
  });

  it('switching off with room in storage for nothing but who is signed in holds after the reload, and nothing is asked', async () => {
    // Signed in (and switched on) when there was room; since then, not one more thing can be written.
    me();
    const set = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { if (this === localStorage && k.startsWith('sofa-market:')) throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); });
    try {
      await start(relays());
      await pass(12_000);
      expect(app.follows.on).toBe(true);
      expect(contactReads().length).toBeGreaterThan(0);
      app.setUseFollows(false);
      expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
      asked = [];
      // Storage couldn't keep the forget owed (the suggestions server is offline here): the reload waits for it, a moment.
      expect(reloads).toBe(0);
      await pass(3000);
      await reloaded(relays());
      await pass(12_000);
      expect(app.follows.on).toBe(false);
      expect(contactReads()).toEqual([]);
      expect(sixShown()).toBe(false);
      app.router.tabTo({ name: 'settings' }); await pass(500);
      expect(document.querySelector('[data-key="use-follows"]')!.textContent).toBe('Use who I follow on Nostr: off');
    } finally { full.mockRestore(); }
  });

  it('a shelf, or names, another window writes as it is being cleared are thrown away at the next start', async () => {
    await session();
    const shelf = localStorage.getItem('sofa-market:last-visit')!, names = localStorage.getItem('sofa-market:shop-faces')!;
    // Kept stamped with whose they were, in the same write.
    expect(JSON.parse(shelf)).toMatchObject({ '~by': ME });
    expect(JSON.parse(names)).toMatchObject({ '~by': ME });
    expect(await app.signOut()).toBe(true);
    // The other window hadn't heard yet: its writes land after the clearing.
    localStorage.setItem('sofa-market:last-visit', shelf); localStorage.setItem('sofa-market:shop-faces', names);
    reloads = 0;
    await nothingOfTheirs();
  });

  it('what is kept signed out isn’t stamped, and stays', async () => {
    await start(relays());
    await pass(60_000);
    const shelf = localStorage.getItem('sofa-market:last-visit');
    expect(shelf).not.toBeNull();
    expect(shelf).not.toContain('~by');
    await start(relays());
    expect(localStorage.getItem('sofa-market:last-visit')).toBe(shelf);
  });

  it('a forget owed for one epoch isn’t paid by a forget for an older one', async () => {
    const said: string[] = [];
    let up = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/forget')) throw new Error('offline');
      const epoch = (init?.headers as Record<string, string>)['X-Sofa-Market-Epoch']!;
      said.push(epoch);
      if (epoch === '50' && !up) throw new Error('down');
      return new Response('{"ok":true}');
    });
    localStorage.setItem('sofa-market:follows-epoch', '40'); localStorage.setItem('sofa-market:vector-forget-pending', '50');
    await start(relays());
    await pass(1000);
    expect(said).toEqual(['50']);
    // "Clear viewing history" asks to forget too, for the epoch now (40): it works, but 50 is still owed.
    await app.clearLooks();
    expect(said).toEqual(['50', '40']);
    expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBe('50');
    up = true;
    await pass(60_000);
    expect(said).toEqual(['50', '40', '50']);
    expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBeNull();
  });

  it('after the reload: “Signed out” is said; switched off in Settings, Settings shows again', async () => {
    await session();
    expect(await app.signOut()).toBe(true);
    await reloaded(relays());
    expect(app.toasts.map((t) => t.text)).toContain('Signed out');
    await start(relays()); // once only
    expect(app.toasts.map((t) => t.text)).not.toContain('Signed out');
    await session();
    app.router.tabTo({ name: 'settings' }); await pass(500);
    click('use-follows');
    await reloaded(relays());
    expect(app.router.current.screen.name).toBe('settings');
    // A sign-out that didn't need a reload (follows never used) leaves nothing for later.
    localStorage.clear(); sessionStorage.clear(); reloads = 0;
    localStorage.setItem('sofa-market:use-follows', 'off'); localStorage.setItem('sofa-market:identity', ME);
    await start(relays());
    expect(await app.signOut()).toBe(true);
    expect(reloads).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('a forget the suggestions server didn’t get is asked for again at the next start, until it works', async () => {
    let up = false;
    const forgets: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).endsWith('/forget')) { forgets.push(up ? 'ok' : 'down'); if (up) return new Response('{"ok":true}'); }
      throw new Error('offline');
    });
    await session();
    expect(await app.signOut()).toBe(true);
    expect(forgets).toEqual(['down']);
    await reloaded(relays());
    await pass(1000);
    expect(forgets).toEqual(['down', 'down']);
    expect(localStorage.getItem('sofa-market:vector-forget-pending')).not.toBeNull();
    up = true;
    await pass(60_000);
    expect(forgets).toEqual(['down', 'down', 'ok']);
    expect(localStorage.getItem('sofa-market:vector-forget-pending')).toBeNull();
    await pass(10 * 60_000);
    expect(forgets).toHaveLength(3);
  });

  it('another window reloads when one clears, signs in or out, or switches follows; not for anything else', async () => {
    await session();
    for (const key of ['sofa-market:follows-epoch', 'sofa-market:identity', 'sofa-market:follows-on', 'sofa-market:use-follows', 'sofa-market:cart']) {
      reloads = 0;
      window.dispatchEvent(new StorageEvent('storage', { key }));
      expect(reloads).toBe(key === 'sofa-market:cart' ? 0 : 1);
    }
  });

  it('a cold start signed out keeps no follow list, and nobody keeps one dated ahead', async () => {
    await session();
    const record = localStorage.getItem('sofa-market:follows')!;
    expect(record).toContain(ME);
    // Signed out by hand (storage edited), with the list still there and no marker.
    localStorage.removeItem('sofa-market:identity'); localStorage.removeItem('sofa-market:follow-owner');
    await start(relays());
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    // Signed in, with a list kept while the clock was a day ahead; the relays are down.
    const ahead = JSON.parse(record) as { list: { at: number } };
    ahead.list.at = Math.floor(Date.now() / 1000) + 86_400;
    me(); localStorage.setItem('sofa-market:follows', JSON.stringify(ahead));
    await start({});
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    expect(app.follows.follows).toEqual([]);
  });

  it('a shop taken off the list keeps no name on this TV after a restart and a sign-out', async () => {
    signedIn();
    const r = relay([...set('home', 3), mine(), face(6), face(7)]), both = () => ({ [PLEB]: r, [DITTO]: followOnly([...sixes, ...fresh(7, 3, 'Seven')]) });
    await start(both());
    await pass(12_000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(faces()).toEqual(expect.arrayContaining([pk(6), pk(7)]));
    // 6 is unfollowed; the TV is restarted (6's name is still kept), and then they sign out.
    r.events.push(mine([pk(7)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read;
    await start(both());
    await pass(12_000);
    expect(await app.signOut()).toBe(true);
    await reloaded(both());
    app.router.tabTo({ name: 'shops' });
    await pass(60 * 60_000);
    expect(faces()).not.toContain(pk(6));
    expect(faces()).not.toContain(pk(7));
  });

  it('“See all” of the followed row, open, when a newer list follows other shops: none of those no longer followed', async () => {
    signedIn();
    const r = relay([...relay().events, ...own(5, 6, 'Five')]);
    await start({ [PLEB]: r });
    await pass(9000);
    app.router.push({ name: 'list', id: 'followed' }); await pass(3000);
    expect(titles().some((t) => t.startsWith('Two'))).toBe(true);
    r.events.push(myList([pk(5), pk(3)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read; await pass(3000);
    expect(app.router.current.screen).toEqual({ name: 'list', id: 'followed' });
    expect(titles().some((t) => t.startsWith('Five'))).toBe(true);
    expect(titles().some((t) => t.startsWith('Two'))).toBe(false);
  });
});

describe('signed in already when this build first runs', () => {
  const seen = () => localStorage.getItem('sofa-market:follows-seen');
  it('follows are on, as for a sign-in, once; and read', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(app.follows.on).toBe(true);
    expect([localStorage.getItem('sofa-market:follows-on'), seen()]).toEqual([ME, '1']);
    expect(contactReads().length).toBeGreaterThan(0);
    expect(row('New from shops you follow')).toBeDefined();
    // Switched off, it stays off: the marker says this has been done.
    app.setUseFollows(false);
    await reloaded({ [PLEB]: relay() });
    expect(app.follows.on).toBe(false);
    localStorage.removeItem('sofa-market:use-follows'); // even with the "off" forgotten
    await start({ [PLEB]: relay() });
    expect(app.follows.on).toBe(false);
  });

  it('but not when switched off on this TV before (carried over, then retired), nor when nobody is signed in; and every sign-in says it has been seen', async () => {
    localStorage.setItem('sofa-market:identity', ME); localStorage.setItem('sofa-market:use-follows', 'off');
    await start({ [PLEB]: relay() });
    expect(app.follows.on).toBe(false);
    expect([localStorage.getItem('sofa-market:follows-on'), seen()]).toEqual([null, '1']);
    // Carried over to who was signed in, then gone: it is theirs now, and holds.
    expect(localStorage.getItem('sofa-market:use-follows')).toBeNull();
    await start({ [PLEB]: relay() });
    expect(app.follows.on).toBe(false);
    localStorage.clear();
    await start({ [PLEB]: relay() });
    expect(seen()).toBeNull();
    expect(app.adoptIdentity(ME)).toBe(true);
    expect([localStorage.getItem('sofa-market:follows-on'), seen()]).toEqual([ME, '1']);
  });

  it('if storage won’t keep the marker, nothing is switched on (to be tried again next time)', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    const set = Storage.prototype.setItem;
    const refusing = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { if (k === 'sofa-market:follows-seen') throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); });
    try { await start({ [PLEB]: relay() }); } finally { refusing.mockRestore(); }
    expect(app.follows.on).toBe(false);
    expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
    await start({ [PLEB]: relay() });
    expect(app.follows.on).toBe(true);
  });
});

describe('the switch on this TV', () => {
  const A = pk(1), B = pk(2);
  it('is on for a key that signs in, whatever anybody chose before; off is only a removal, so storage can’t refuse it', () => {
    localStorage.clear();
    const s = localFollowSwitch();
    expect(s.load(A)).toBe(false);
    s.signedIn!(A);
    expect([s.load(A), localStorage.getItem('sofa-market:follows-on')]).toEqual([true, A]);
    // Full: nothing more can be written, but off still holds, here and in the next page.
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    try { s.save(false, A); } finally { full.mockRestore(); }
    expect(s.load(A)).toBe(false);
    expect(localFollowSwitch().load(A)).toBe(false);
    expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
    // Each account's own: whoever signs in next starts on, and nothing TV-wide is remembered.
    s.save(false, A);
    expect(localStorage.getItem('sofa-market:use-follows')).toBeNull();
    const next = localFollowSwitch();
    next.signedIn!(B);
    expect([next.load(B), localFollowSwitch().load(B), localFollowSwitch().load(A)]).toEqual([true, true, false]);
    next.save(false, B);
    next.save(true, B);
    expect([next.load(B), localFollowSwitch().load(B)]).toEqual([true, true]);
    // Signed in while storage refuses everything: on for this page only.
    localStorage.clear();
    const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const only = localFollowSwitch();
    try { only.signedIn!(A); } finally { refused.mockRestore(); }
    expect([only.load(A), localFollowSwitch().load(A)]).toEqual([true, false]);
  });
});
