// @vitest-environment jsdom
/** Shops you follow, in the real app: Home, Shops, Search, Settings and signing out, with pretend relays. */
import type { Filter } from 'nostr-tools/filter';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { signed } from './helpers/fakes';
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
  app.start();
  const running = mount(App, { target: document.getElementById('app')! });
  void app.remember();
  stop = () => void unmount(running);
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
    expect(page.map((g) => g.heading)).toEqual(['Shops you follow', 'More shops']);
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
    expect(batches()).toBe(2); // the first two of five, waiting for their answer
    app.setUseFollows(false);
    await pass(30_000);
    expect(batches()).toBe(2);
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
    expect(row('Just listed')!.cards.some((t) => t.startsWith('Two'))).toBe(true); // the fixture does what it says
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
