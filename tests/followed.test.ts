// @vitest-environment jsdom
/** Shops you follow, in the real app: Home, Shops, Search, Settings and signing out, with pretend relays. */
import type { Filter } from 'nostr-tools/filter';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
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

let stop: (() => void) | undefined, app: AppState, flush: () => void, asked: Filter[], sent: string[];
async function start(relays: Record<string, FakeRelay>, at = '/') {
  stop?.();
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', at);
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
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
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const rows = () => [...document.querySelectorAll<HTMLElement>('.shelf')].map((s) => ({ label: s.getAttribute('aria-label')!, cards: [...s.querySelectorAll('.card:not(.blank) .title')].map((t) => t.textContent!) }));
const row = (label: string) => rows().find((r) => r.label === label);
const click = (key: string) => { document.querySelector<HTMLElement>(`[data-key="${key}"]`)!.click(); flush(); };
const relay = (events = [...set('home', 24), ...own(2, 6, 'Two'), ...own(3, 6, 'Three'), ...own(4, 6, 'Four'), myList(), item('Sexy lingerie set', 2, NOW - 4000)]): FakeRelay =>
  ({ events, after: ((f: Filter) => { asked.push(f); return 10; }) as never });
const contactReads = () => asked.filter((f) => f.kinds?.includes(3));
const signedIn = () => { localStorage.setItem('sofa-market:identity', ME); localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(4), market: 'gamma', name: 'Four', picture: '', addedAt: 1 }])); };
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
  localStorage.clear(); asked = []; sent = [];
  const send = FakeSocket.prototype.send;
  vi.spyOn(FakeSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data) { sent.push(String(data)); return send.call(this, data); });
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('shops you follow, signed in', () => {
  it('get a row on Home, after the saved ones, fit for a living room, and keep the list on this TV', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    // The first time, the list comes after Home began: its row comes below those already there.
    expect(row('From shops you follow')).toBeDefined();
    // From then on it is kept, so it has its place from the start, after the saved shops' row.
    await start({ [PLEB]: relay() });
    await pass(9000);
    const labels = rows().map((r) => r.label);
    expect(labels.indexOf('From shops you follow')).toBe(labels.indexOf('From your favourite shops') + 1);
    const followed = row('From shops you follow')!.cards;
    expect(followed.length).toBeGreaterThanOrEqual(5);
    // Only 2 and 3: 4 is saved, so it is in the row above; and the unfit one never shows.
    expect(followed.every((t) => /^(Two|Three|home)/.test(t))).toBe(true);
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

  it('come first in Shops, with the saved ones, each once, a saved one with its heart', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    const page = shopsPage();
    expect(page.map((g) => g.heading)).toEqual(['Your shops', 'More shops']);
    expect(page[0]!.shops).toEqual([{ pubkey: pk(4), heart: true }, { pubkey: pk(3), heart: false }, { pubkey: pk(2), heart: false }]);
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
    expect(button().textContent).toBe('Use who I follow on Nostr: off');
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    expect(localStorage.getItem('sofa-market:use-follows')).toBe('off');
    const reads = contactReads().length;
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(shopsPage().map((g) => g.heading)).toEqual(['']);
    expect(shopsPage()[0]!.shops[0]).toEqual({ pubkey: pk(4), heart: true });
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(row('From shops you follow')).toBeUndefined();
    expect(row('From your favourite shops')).toBeDefined();
    expect(contactReads()).toHaveLength(reads);
    // And on again: read at once.
    app.router.tabTo({ name: 'settings' }); await pass(500);
    click('use-follows'); await pass(9000);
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
    expect(row('From shops you follow')).toBeUndefined();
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
    expect(app.follows.shops).toEqual([]);
    expect(app.follows.following.size).toBe(0);
    const reads = contactReads().length;
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(row('From shops you follow')).toBeUndefined();
    expect(contactReads()).toHaveLength(reads);
    // A restart signed out asks nothing either.
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(contactReads()).toHaveLength(reads);
  });
});

describe('after the review', () => {
  it('stops asking which follows sell as soon as it is switched off (or signed out): not one more batch', async () => {
    const many = Array.from({ length: 700 }, () => getPublicKey(generateSecretKey()));
    localStorage.setItem('sofa-market:identity', ME);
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
    await pass(100);
    expect(app.userPubkey).toBe('');
    expect(app.follows.shops).toEqual([]);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
  });

  it('“Use who I follow on Nostr” switched off in another window is off in this one too', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    localStorage.setItem('sofa-market:use-follows', 'off'); localStorage.removeItem('sofa-market:follows');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:use-follows' }));
    await pass(9000);
    expect(app.follows.on).toBe(false);
    expect(app.follows.shops).toEqual([]);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
    expect(row('From shops you follow')).toBeUndefined();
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
    // At once, not only once Home has saved again.
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Two ');
    app.router.tabTo({ name: 'home' });
    await pass(12_000);
    expect(row('Just listed')!.cards.length).toBeGreaterThan(0);
    expect(rows().flatMap((r) => r.cards).some((t) => t.startsWith('Two'))).toBe(false);
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Two ');
  });

  it('a newer list changes who is in the followed row and its “See all”, and an empty one takes the row away', async () => {
    signedIn();
    const r = relay();
    await start({ [PLEB]: r });
    await pass(9000);
    expect(row('From shops you follow')!.cards.some((t) => t.startsWith('Two'))).toBe(true);
    r.events.push(myList([pk(3), pk(4)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read;
    expect(row('From shops you follow')!.cards.length).toBeGreaterThan(0);
    // Only shop 3's now (its "home" listings too): none of shop 2's.
    expect(row('From shops you follow')!.cards.every((t) => t.startsWith('Three') || Number(t.split(' ')[1]) % 12 === 3)).toBe(true);
    asked = [];
    void app.visit().all('followed'); await pass(3000);
    expect(asked.some((f) => f.kinds?.includes(30402) && f.authors?.length === 1 && f.authors[0] === pk(3))).toBe(true);
    expect(listingAsks(pk(2))).toEqual([]);
    r.events.push(myList([], NOW - 10));
    const again = app.follows.refresh(true); await pass(9000); await again;
    expect(row('From shops you follow')).toBeUndefined();
  });

  it('Search: the shops you follow come first across every answer, and the focused card keeps the focus', async () => {
    localStorage.setItem('sofa-market:identity', ME);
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
    expect(row('From shops you follow')).toBeDefined();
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

  it('a “See all” of the followed row, open or to go Back to, goes when another window signs out', async () => {
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    app.router.push({ name: 'list', id: 'followed' }); await pass(3000);
    expect(titles().some((t) => t.startsWith('Two'))).toBe(true);
    others(); await heard('sofa-market:identity');
    expect(app.router.stack.map((e) => e.screen.name)).toEqual(['home']);
    // Under a listing opened from it, to go Back to.
    app.adoptIdentity(ME); await pass(9000);
    app.router.push({ name: 'list', id: 'followed' }); await pass(3000);
    app.router.push({ name: 'shop', pubkey: pk(2) }); await pass(3000);
    others(); await heard('sofa-market:identity');
    expect(app.router.stack.map((e) => e.screen.name)).toEqual(['home']);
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
    await pass(30_000);
    expect(confirms()).toBe(2);
  });

  it('Search: signing out between answers stops putting the shops followed first', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    const plain = Array.from({ length: 6 }, (_, i) => item(`home plain ${i}`, 5 + i, NOW - i, [['t', 'home']]));
    const theirs = Array.from({ length: 4 }, (_, i) => item(`home Two ${i}`, 2, NOW - 100 - i, [['t', 'home']]));
    const relays = () => ({ [PLEB]: relay([...plain, myList()]), [CONDUIT]: { events: theirs, after: ((f: Filter) => (f.authors ? 10 : 4000)) as never } });
    await start(relays());
    await pass(12_000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
    await start(relays(), '/?q=home');
    await pass(1500);
    expect(titles().every((t) => t.startsWith('home plain'))).toBe(true);
    others(); await heard('sofa-market:identity');
    expect(app.userPubkey).toBe('');
    await pass(12_000);
    expect(titles()).toHaveLength(10);
    expect(titles().slice(0, 6).every((t) => t.startsWith('home plain'))).toBe(true);
  });

  it('finding which follows sell stops when another window signs out or switches it off, before it has heard', async () => {
    const many = Array.from({ length: 700 }, () => getPublicKey(generateSecretKey()));
    for (const elsewhere of [() => localStorage.setItem('sofa-market:use-follows', 'off'), () => localStorage.removeItem('sofa-market:identity')]) {
      localStorage.clear(); asked = [];
      localStorage.setItem('sofa-market:identity', ME);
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
    expect(row('From shops you follow')!.cards.some((t) => t.startsWith('Two'))).toBe(true);
    pleb.events.push(myList([pk(3)], NOW - 20));
    const read = app.follows.refresh(true); await pass(12_000); await read;
    const cards = row('From shops you follow')?.cards ?? [];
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
    expect(row('From shops you follow')?.cards.some((t) => t.startsWith('Three'))).toBe(true);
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
    expect(row('From shops you follow')).toBeDefined();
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
    localStorage.removeItem('sofa-market:use-follows');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:use-follows' })); flush();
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
    localStorage.setItem('sofa-market:identity', ME);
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
    localStorage.setItem('sofa-market:identity', ME);
    const strangers = Array.from({ length: 3500 }, () => getPublicKey(generateSecretKey()));
    const big = signed(ME_SK, 3, [...strangers, pk(2), pk(3)].map((k) => ['p', k, 'wss://relay.example.com/', 'a friend of mine']), '', NOW - 50);
    expect(JSON.stringify(big.tags).length).toBeGreaterThan(256 * 1024);
    await start({ [PLEB]: relay([...set('home', 24), ...own(2, 6, 'Two'), ...own(3, 6, 'Three'), big]) });
    await pass(30_000);
    expect(app.follows.follows).toHaveLength(2000);
    expect(app.follows.shops.map((s) => s.pubkey).sort()).toEqual([pk(2), pk(3)].sort());
  });

  it('the follow list waits for purplepag.es, which is often slow', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    await start({ [PLEB]: relay([...set('home', 24), ...own(2, 6, 'Two')]), 'purplepag.es': { events: [myList()], after: 1500 } });
    await pass(9000);
    expect(app.follows.follows).toHaveLength(4);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
  });

  it('signing out forgets the names and pictures of the shops followed; a saved one keeps its own, with its heart', async () => {
    signedIn();
    const face = (n: number) => signed(shops[n]!, 0, [], JSON.stringify({ name: `Shop number ${n}` }), NOW);
    await start({ [PLEB]: relay([...relay().events, face(2), face(3), face(4)]) });
    await pass(9000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    const kept = () => Object.keys(JSON.parse(localStorage.getItem('sofa-market:shop-faces') ?? '{}') as object);
    expect(kept()).toEqual(expect.arrayContaining([pk(2), pk(3), pk(4)]));
    expect(await app.signOut()).toBe(true);
    // Every name and picture goes (any may have been read for the shops followed), and is looked up again as shops show.
    expect(kept()).toEqual([]);
    await pass(9000);
    expect(shopsPage()[0]!.shops[0]).toEqual({ pubkey: pk(4), heart: true });
  });
});

describe('after the third review: what isn’t about who is signed in', () => {
  it('a slow relay’s answer counts when looking for which follows sell', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    // The only listing of shop 2 is on a relay that isn't a marketplace's, and answers after 1.8 s.
    const slow: FakeRelay = { events: own(2, 1, 'Two'), after: ((f: Filter) => (f.authors && f.kinds?.includes(30402) ? 1800 : f.authors ? 10 : 'silent')) as never };
    await start({ [PLEB]: relay([...set('home', 24).filter((e) => !e.tags.some((t) => t[1]?.startsWith('home') && Number(t[1].split(' ')[1]) % 12 === 2)), myList()]), [DITTO]: slow });
    await pass(15_000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
  });

  it('looking for which follows sell starts once Home has drawn its first cards', async () => {
    localStorage.setItem('sofa-market:identity', ME);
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

  it('a window signed in while storage refused it follows a sign-in and sign-out in another window later', async () => {
    await start({ [PLEB]: relay() });
    await pass(3000);
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(app.adoptIdentity(ME)).toBe(true);
    await pass(9000);
    expect(app.follows.shops).toHaveLength(3);
    setItem.mockRestore();
    // Storage works again: another window signs in as the same key, then out.
    localStorage.setItem('sofa-market:identity', ME);
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' })); await pass(100);
    expect(app.userPubkey).toBe(ME);
    localStorage.removeItem('sofa-market:identity');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' })); await pass(100);
    expect(app.userPubkey).toBe('');
    expect(app.follows.shops).toEqual([]);
    // And nothing is written back later.
    app.router.tabTo({ name: 'shops' }); await pass(7 * 3_600_000);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(localStorage.getItem('sofa-market:follows')).toBeNull();
  });
});


describe('signing out forgets everything read for the shops followed, in every window (option B)', () => {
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
  const faces = () => Object.keys(JSON.parse(localStorage.getItem('sofa-market:shop-faces') ?? '{}') as object);
  const face = (n: number) => signed(shops[n]!, 0, [], JSON.stringify({ name: `Shop number ${n}` }), NOW);

  it('a window that never read the list signs out: a new Home, signed out, shows and asks for nothing of theirs', async () => {
    signedIn();
    await start({ [PLEB]: relay([...set('home', 3), mine(), face(6)]), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(localStorage.getItem('sofa-market:last-visit')).toContain('Six ');
    expect(faces()).toContain(pk(6));
    expect(localStorage.getItem('sofa-market:follow-owner')).toBe(ME);
    // Another window, opened before the list was kept, that never reads it (its relays don't answer for it).
    localStorage.removeItem('sofa-market:follows');
    await start({ [PLEB]: { events: set('home', 3), after: ((f: Filter) => (f.kinds?.includes(3) ? 'silent' : 10)) as never } });
    await pass(3000);
    expect(app.follows.follows).toEqual([]);
    expect(await app.signOut()).toBe(true);
    expect(localStorage.getItem('sofa-market:last-visit') ?? '').not.toContain('Six ');
    expect(faces()).toEqual([]);
    expect(localStorage.getItem('sofa-market:follow-owner')).toBeNull();
    // Next time, signed out.
    asked = [];
    await start({ [PLEB]: relay(set('home', 3)), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    expect(sixShown()).toBe(false);
    expect(oldAsks()).toEqual([]);
  });

  it('a window that crashed before it could forget: the next start, signed out, forgets', async () => {
    signedIn();
    await start({ [PLEB]: relay([...set('home', 3), mine()]), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    expect(localStorage.getItem('sofa-market:last-visit')).toContain('Six ');
    // Gone without a word, and signed out since (storage cleared of who it was, by hand say).
    stop?.(); stop = undefined;
    localStorage.removeItem('sofa-market:identity');
    asked = [];
    await start({ [PLEB]: relay(set('home', 3)), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    expect(sixShown()).toBe(false);
    expect(oldAsks()).toEqual([]);
    expect(localStorage.getItem('sofa-market:follow-owner')).toBeNull();
  });

  it('a shop taken off the list keeps no name on this TV after a restart and a sign-out', async () => {
    signedIn();
    const r = relay([...set('home', 3), mine(), face(6), face(7)]), relays = () => ({ [PLEB]: r, [DITTO]: followOnly([...sixes, ...fresh(7, 3, 'Seven')]) });
    await start(relays());
    await pass(12_000);
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(faces()).toEqual(expect.arrayContaining([pk(6), pk(7)]));
    // 6 is unfollowed; the TV is restarted (6's name is still kept), and then they sign out.
    r.events.push(mine([pk(7)], NOW - 20));
    const read = app.follows.refresh(true); await pass(9000); await read;
    await start(relays());
    await pass(12_000);
    expect(await app.signOut()).toBe(true);
    app.router.tabTo({ name: 'shops' });
    await pass(60 * 60_000);
    expect(faces()).not.toContain(pk(6));
    expect(faces()).not.toContain(pk(7));
  });

  it('what the suggestions server worked out goes too', async () => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => { posts.push(String(url)); throw new Error('offline'); });
    signedIn();
    await start({ [PLEB]: relay() });
    await pass(9000);
    expect(posts).not.toContain('/api/vectors/forget');
    expect(await app.signOut()).toBe(true);
    expect(posts).toContain('/api/vectors/forget');
  });

  it('“See all” of Just listed is read again when another window signs out: none of theirs stays', async () => {
    signedIn();
    await start({ [PLEB]: relay([...set('home', 3), mine()]), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    app.router.push({ name: 'list', id: 'just' }); await pass(5000);
    expect(titles().some((t) => t.startsWith('Six'))).toBe(true); // the fixture does what it says
    others(); await heard('sofa-market:identity');
    expect(app.userPubkey).toBe('');
    await pass(12_000);
    expect(app.router.current.screen).toEqual({ name: 'list', id: 'just' });
    expect(titles().length).toBeGreaterThan(0);
    expect(titles().some((t) => t.startsWith('Six'))).toBe(false);
  });

  it('“See all” of the followed row: after a change of account, none of the first one’s shops', async () => {
    signedIn();
    const B_SK = generateSecretKey(), B = getPublicKey(B_SK);
    const r = relay([...relay().events, ...own(5, 6, 'Five'), signed(B_SK, 3, [['p', pk(5)]], '', NOW - 50)]);
    await start({ [PLEB]: r });
    await pass(9000);
    app.router.push({ name: 'list', id: 'followed' }); await pass(3000);
    expect(titles().some((t) => t.startsWith('Two'))).toBe(true);
    // Another window signs in as somebody else.
    localStorage.setItem('sofa-market:identity', B); localStorage.removeItem('sofa-market:follows');
    await heard('sofa-market:identity');
    expect(app.userPubkey).toBe(B);
    expect(app.router.stack.map((e) => e.screen.name)).toEqual(['home']);
    await pass(9000);
    expect(app.follows.shops.map((s) => s.pubkey)).toEqual([pk(5)]);
    app.router.push({ name: 'list', id: 'followed' }); await pass(5000);
    expect(titles().some((t) => t.startsWith('Five'))).toBe(true);
    expect(titles().some((t) => /^(Two|Three)/.test(t))).toBe(false);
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

  it('Search: signing out once every answer is in puts the results back in their own order', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    const plain = Array.from({ length: 6 }, (_, i) => item(`home plain ${i}`, 5 + i, NOW - i, [['t', 'home']]));
    const theirs = Array.from({ length: 4 }, (_, i) => item(`home Two ${i}`, 2, NOW - 100 - i, [['t', 'home']]));
    const relays = () => ({ [PLEB]: relay([...plain, ...theirs, myList()]) });
    // As anybody signed out sees them.
    localStorage.removeItem('sofa-market:identity');
    await start(relays(), '/?q=home');
    await pass(12_000);
    const theirOwn = titles();
    expect(theirOwn.slice(0, 6).every((t) => t.startsWith('home plain'))).toBe(true);
    localStorage.setItem('sofa-market:identity', ME);
    await start(relays());
    await pass(12_000);
    expect(app.follows.shops.map((s) => s.pubkey)).toContain(pk(2));
    await start(relays(), '/?q=home');
    await pass(12_000);
    expect(titles().slice(0, 4).every((t) => t.startsWith('home Two'))).toBe(true);
    others(); await heard('sofa-market:identity');
    await pass(12_000);
    expect(titles()).toEqual(theirOwn);
  });

  it('every window forgets when one does: the epoch is all it needs to hear', async () => {
    signedIn();
    await start({ [PLEB]: relay([...set('home', 3), mine()]), [DITTO]: followOnly(sixes) });
    await pass(12_000);
    expect(sixShown()).toBe(true);
    // Another window has signed out and forgotten: the epoch is heard of first.
    others(); localStorage.removeItem('sofa-market:follow-owner'); localStorage.setItem('sofa-market:follows-epoch', 'elsewhere');
    await heard('sofa-market:follows-epoch');
    expect(app.userPubkey).toBe('');
    asked = [];
    await pass(30 * 60_000);
    expect(sixShown()).toBe(false);
    expect(oldAsks()).toEqual([]);
    expect(localStorage.getItem('sofa-market:follows-epoch')).not.toBe('elsewhere'); // and this window forgot too
  });
});
