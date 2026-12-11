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
/** I follow 2, 3 and 4 (4 is saved too), and 6, who sells nothing. */
const myList = () => signed(ME_SK, 3, [pk(2), pk(3), pk(4), getPublicKey(generateSecretKey())].map((k) => ['p', k]), '', NOW - 50);
const PLEB = 'relay.plebeian.market';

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
