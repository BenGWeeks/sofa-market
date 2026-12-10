// @vitest-environment jsdom
/** Reviews on the product and shop pages, as the TV shows them: the real app, with pretend relays. */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const shop = generateSecretKey(), SHOP = getPublicKey(shop);
const listing = (d: string) => signed(shop, 30402, [['d', d], ['title', d === 'vase' ? 'Blue vase' : 'Big jug'], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg'], ['t', 'home']], '', NOW);
const VASE = `30402:${SHOP}:vase`, JUG = `30402:${SHOP}:jug`;
const people = Array.from({ length: 10 }, () => generateSecretKey());
const review = (who: number, address: string, thumb: string, text: string, at = NOW + who, cats: string[][] = []) => signed(people[who]!, 31555, [['d', `a:${address}`], ['rating', thumb, 'thumb'], ...cats.map((c) => ['rating', ...c])], text, at);
const named = (who: number, name: string, picture = '') => signed(people[who]!, 0, [], JSON.stringify({ name, picture }), NOW);
const PLEB = 'relay.plebeian.market';

let stop: (() => void) | undefined, app: AppState, flush: () => void, asked: Filter[];
async function start(relays: Record<string, FakeRelay>) {
  stop?.();
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  const { default: App } = await import('../src/App.svelte');
  app.start();
  const running = mount(App, { target: document.getElementById('app')! });
  void app.remember();
  stop = () => void unmount(running);
  (flush = () => flushSync())();
  await pass(3000);
}
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const press = (key: string) => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); flush(); };
const at = () => (document.activeElement as HTMLElement | null)?.dataset.key;
const section = () => document.querySelector<HTMLElement>('section[aria-label="Reviews"]');
/** A relay with these events, noting every question about reviews, comments and profiles. */
const relay = (events: NostrEvent[], answer: (f: Filter) => number | 'silent' = () => 10): FakeRelay =>
  ({ events, after: ((f: Filter) => { if (f.kinds?.some((k) => k === 31555 || k === 1111 || k === 0)) asked.push(f); return answer(f); }) as never });
const open = async (address = VASE) => { app.router.push({ name: 'product', address }); await pass(6000); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  localStorage.clear(); asked = [];
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('reviews on a product', () => {
  it('shows a summary, then the newest with who wrote them, when, and what', async () => {
    const events = [listing('vase'), listing('jug'),
      review(0, VASE, '1', 'Lovely glaze.', NOW + 50, [['0.8', 'value'], ['1', 'quality']]), review(1, VASE, '0', 'Arrived broken.', NOW + 40, [['0.4', 'value']]),
      review(1, VASE, '1', 'older, replaced', NOW + 1), review(2, JUG, '1', 'about the jug'), review(3, `a:${VASE}`, '1', 'bad d'),
      named(0, 'Ann', 'https://pics.example/ann.jpg'), named(1, 'Bob', 'http://pics.example/bob.jpg'),
      signed(people[4]!, 1111, [['A', VASE], ['K', '30402'], ['a', VASE], ['k', '30402']], 'Does it come in green?', NOW + 5)];
    await start({ [PLEB]: relay(events) });
    await open();
    const s = section()!;
    expect(s.querySelector('.summary')!.textContent).toBe('50% positive · 1 positive, 1 negative · 2 reviews');
    expect([...s.querySelectorAll('.chip')].map((c) => c.textContent)).toEqual(['Value 60%', 'Quality 100%']);
    const items = [...s.querySelectorAll('article')];
    expect(items.map((a) => a.querySelector('.head strong')!.textContent)).toEqual(['Ann', 'Bob', expect.stringMatching(/^npub1/)]);
    expect(items[0]!.textContent).toContain('Lovely glaze.');
    expect(items[0]!.textContent).toContain('Recommends');
    expect(items[1]!.textContent).toContain('Doesn’t recommend');
    expect(s.textContent).not.toMatch(/older, replaced|about the jug|bad d/);
    expect(items[0]!.querySelector('img')!.getAttribute('src')).toBe('https://pics.example/ann.jpg');
    expect(items[1]!.querySelector('img')).toBeNull(); // http: not shown; the initial instead
    expect(s.querySelector('h3')!.textContent).toBe('Comments');
    expect(items[2]!.textContent).toContain('Does it come in green?');
  });

  it('says so when there are none, and quietly when they couldn’t be read', async () => {
    await start({ [PLEB]: relay([listing('vase')]) });
    await open();
    expect(section()!.textContent).toContain('No reviews yet.');
    // No relay answers about reviews (every one is silent for them): a quiet line, nothing to press.
    const silent = relay([listing('vase')], (f) => (f.kinds?.includes(31555) ? 'silent' : 10));
    await start(new Proxy({}, { get: () => silent }) as Record<string, FakeRelay>);
    await open(); await pass(20_000);
    expect(section()!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Reviews Reviews couldn’t be loaded right now.');
    expect(section()!.querySelector('.btn')).toBeNull();
  });

  it('is reached with Down from the listing’s buttons, and “Show all” shows the rest', async () => {
    const events = [listing('vase'), ...people.map((_, i) => review(i, VASE, i % 3 ? '1' : '0', `Review ${i}`))];
    await start({ [PLEB]: relay(events) });
    await open();
    expect(section()!.querySelectorAll('article')).toHaveLength(8);
    // A layout: everything focusable on the page, one under another, in the order it comes.
    document.querySelectorAll<HTMLElement>('.content [data-focusable]').forEach((b, i) => { b.getBoundingClientRect = () => ({ left: 400, right: 700, top: 100 + i * 120, bottom: 180 + i * 120, width: 300, height: 80 }) as DOMRect; });
    document.querySelector<HTMLElement>('.content')!.getBoundingClientRect = () => ({ left: 350, right: 9000, top: 0, bottom: 9000 }) as DOMRect;
    document.querySelector<HTMLElement>('[data-key="phone"]')!.focus();
    for (let i = 0; i < 20 && at() !== 'reviews-all'; i++) press('ArrowDown');
    expect(at()).toBe('reviews-all');
    expect(document.querySelector('.content')!.contains(document.activeElement)).toBe(true);
    (document.activeElement as HTMLElement).click(); flush();
    expect(section()!.querySelectorAll('article')).toHaveLength(10);
  });

  it('asks the same of the relays, whatever this TV has seen before', async () => {
    const events = [listing('vase'), listing('jug'), review(0, VASE, '1', 'Nice'), named(0, 'Ann')];
    const run = async (looks: object[]) => {
      localStorage.clear(); asked = [];
      if (looks.length) { localStorage.setItem('fake-idb:sofa-market', '["kv"]'); localStorage.setItem('fake-idb:sofa-market:kv:looked-at', JSON.stringify({ on: true, looks, refused: [] })); }
      await start({ [PLEB]: relay(events) });
      await open();
      return asked.map((f) => JSON.stringify(f));
    };
    const look = (address: string, title: string) => ({ address, id: 'e'.repeat(64), title, text: title, at: Date.now() - 1000, how: 2 });
    const none = await run([]);
    expect(none.some((f) => f.includes('"kinds":[31555]'))).toBe(true);
    expect(await run([look(JUG, 'Big jug')])).toEqual(none);
    expect(await run([look(VASE, 'Blue vase'), look(JUG, 'Big jug')])).toEqual(none);
  });
});

describe('a shop’s reviews', () => {
  it('rates the shop from its listings’ reviews, and says which listing each is of', async () => {
    const events = [listing('vase'), listing('jug'), review(0, VASE, '1', 'Lovely.'), review(1, JUG, '0', 'Leaks.'), review(2, JUG, '1', 'Fine.')];
    await start({ [PLEB]: relay(events) });
    app.router.push({ name: 'shop', pubkey: SHOP }); await pass(9000);
    expect([...document.querySelectorAll('.shop .chip')].map((c) => c.textContent)).toContain('67% positive · 3 reviews');
    const reviewsAsked = asked.filter((f) => f.kinds?.includes(31555));
    expect(reviewsAsked.map((f) => f['#d'])).toEqual([[`a:${JUG}`, `a:${VASE}`].sort()]);
    const items = [...section()!.querySelectorAll('article')].map((a) => a.textContent);
    expect(items.find((t) => t?.includes('Leaks.'))).toContain('on Big jug');
  });
});
