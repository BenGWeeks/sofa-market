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
    // Gamma scores: (1 + 0.9) / 2 = 0.95 and (0 + 0.4) / 2 = 0.2; their average 0.575, shown once rounded.
    expect(s.querySelector('.summary')!.textContent).toBe('Score 58% · 1 thumbs up, 1 thumbs down · 2 reviews');
    expect([...s.querySelectorAll('.chip')].map((c) => c.textContent)).toEqual(['Value 60%', 'Quality 100%']);
    const items = [...s.querySelectorAll('article')];
    expect(items.map((a) => a.querySelector('.head strong')!.textContent)).toEqual(['Ann', 'Bob', expect.stringMatching(/^npub1/)]);
    expect(items[0]!.textContent).toContain('Lovely glaze.');
    expect(items[0]!.textContent).toContain('Thumbs up');
    expect(items[1]!.textContent).toContain('Thumbs down');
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
    const pane = document.querySelector<HTMLElement>('.content')!;
    const scrolled = vi.spyOn(pane, 'scrollTo');
    (document.activeElement as HTMLElement).click(); flush();
    const items = [...section()!.querySelectorAll<HTMLElement>('article')];
    expect(items).toHaveLength(10);
    // Focus stays where the button was: on the first review it brought in, which is scrolled to.
    expect(document.activeElement).toBe(items[8]);
    await pass(1000);
    expect(document.activeElement).toBe(items[8]); // not taken back up to the listing's buttons
    expect(scrolled.mock.calls.map(([o]) => (o as ScrollToOptions).top)).not.toContain(0);
    // Down carries on from there: the page scrolls on down through the rest.
    Object.defineProperties(pane, { clientHeight: { value: 600 }, scrollHeight: { value: 5000 } });
    document.querySelectorAll<HTMLElement>('.content [data-focusable]').forEach((b, i) => { b.getBoundingClientRect = () => ({ left: 400, right: 700, top: -2000 + i * 120, bottom: -1920 + i * 120, width: 300, height: 80 }) as DOMRect; }); // scrolled past, above
    items[8]!.getBoundingClientRect = () => ({ left: 400, right: 700, top: 300, bottom: 400, width: 300, height: 100 }) as DOMRect;
    pane.getBoundingClientRect = () => ({ left: 350, right: 9000, top: 0, bottom: 600, width: 8650, height: 600 }) as DOMRect;
    scrolled.mockClear();
    press('ArrowDown');
    expect(document.activeElement).toBe(items[8]);
    expect((scrolled.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined)?.top).toBeGreaterThan(pane.scrollTop);
  });

  it('says there may be more only when the answer was cut short, not for a slow relay', async () => {
    const events = [listing('vase'), review(0, VASE, '1', 'Lovely glaze.')];
    // One relay never answers: left behind as usual, which is not worth a word.
    await start({ [PLEB]: relay(events), 'nos.lol': { events: [], after: 'silent' } });
    await open();
    expect(section()!.textContent).toContain('Lovely glaze.');
    expect(section()!.querySelector('.warn')).toBeNull();
    // Cut short (a relay cut off, the total reached, or none finishing: see relays.test): it says so.
    await start({ [PLEB]: relay(events) });
    const real = app.catalog.reviewsOf.bind(app.catalog);
    vi.spyOn(app.catalog, 'reviewsOf').mockImplementation(async (a) => ({ ...(await real(a)), partial: true }));
    await open();
    expect(section()!.querySelector('.warn')!.textContent).toBe('Some relays didn’t answer: there may be more.');
    expect(section()!.textContent).toContain('Lovely glaze.');
  });

  it('says there may be more comments even when the reviews couldn’t be read', async () => {
    const events = [listing('vase'), signed(people[4]!, 1111, [['A', VASE], ['K', '30402']], 'Does it come in green?', NOW + 5)];
    await start({ [PLEB]: relay(events) });
    vi.spyOn(app.catalog, 'reviewsOf').mockRejectedValue(new Error('nobody answered'));
    const real = app.catalog.commentsOn.bind(app.catalog);
    vi.spyOn(app.catalog, 'commentsOn').mockImplementation(async (a) => ({ ...(await real(a)), partial: true }));
    await open();
    const text = section()!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Reviews couldn’t be loaded right now.');
    expect(text).toContain('Does it come in green?');
    expect(section()!.querySelector('.warn')!.textContent).toBe('Some relays didn’t answer: there may be more.');
  });

  it('says which of reviews and comments couldn’t be read, showing whatever could', async () => {
    const events = [listing('vase'), review(0, VASE, '1', 'Lovely glaze.'), signed(people[4]!, 1111, [['A', VASE], ['K', '30402']], 'Does it come in green?', NOW + 5)];
    const silentFor = (kind: number) => { const r = relay(events, (f) => (f.kinds?.includes(kind) ? 'silent' : 10)); return new Proxy({}, { get: () => r }) as Record<string, FakeRelay>; };
    await start(silentFor(31555));
    await open(); await pass(20_000);
    let text = section()!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Reviews couldn’t be loaded right now.');
    expect(text).not.toContain('No reviews yet');
    expect(text).toContain('Does it come in green?');
    await start(silentFor(1111));
    await open(); await pass(20_000);
    text = section()!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Score 100%');
    expect(text).toContain('Lovely glaze.');
    expect(text).toContain('Comments couldn’t be loaded right now.');
  });

  it('asks about its reviewers the same way on a TV that has seen them before as on a new one', async () => {
    const ANN = getPublicKey(people[0]!);
    const events = [listing('vase'), listing('jug'), review(0, VASE, '1', 'Nice'), review(0, JUG, '1', 'Also nice'), review(1, JUG, '0', 'Leaks'), named(0, 'Ann'), named(1, 'Bob')];
    const profiles = () => asked.filter((f) => f.kinds?.includes(0) && f.authors?.some((a) => people.some((p) => getPublicKey(p) === a))).map((f) => JSON.stringify(f));
    // A new TV opens the jug; another new one opens Ann's own shop.
    await start({ [PLEB]: relay(events) });
    asked = []; // (what the home page asked about is another page's)
    await open(JUG);
    const jug = profiles();
    expect(jug.length).toBeGreaterThan(0);
    await start({ [PLEB]: relay(events) });
    asked = [];
    app.router.push({ name: 'shop', pubkey: ANN }); await pass(9000);
    const shop = profiles();
    expect(shop.length).toBeGreaterThan(0);
    // This TV opened the vase first (Ann's review, with her name), then the jug, then Ann's shop.
    asked = [];
    await start({ [PLEB]: relay(events) });
    await open(VASE);
    expect(section()!.querySelector('article .head strong')!.textContent).toBe('Ann');
    app.router.back(); await pass(1000);
    asked = [];
    await open(JUG);
    expect(profiles()).toEqual(jug);
    app.router.back(); await pass(1000);
    asked = [];
    app.router.push({ name: 'shop', pubkey: ANN }); await pass(9000);
    expect(profiles()).toEqual(shop); // reviewers' names are never shops' names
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
  it('keeps its rating when Try again fails and the listings shown stay, never left looking', async () => {
    let up = true, conduitUp = false;
    const pleb = relay([listing('vase'), listing('jug'), review(0, VASE, '1', 'Lovely.')], (f) => (f.kinds?.includes(30402) && !up ? 'silent' : 10));
    const conduit: FakeRelay = { events: [], after: ((f: Filter) => (f.kinds?.includes(30402) && !conduitUp ? 'silent' : 10)) as never };
    await start({ [PLEB]: pleb, 'relay.conduit.market': conduit });
    app.router.push({ name: 'shop', pubkey: SHOP });
    for (let i = 0; i < 40 && !document.querySelector('[data-key="retry"]'); i++) await pass(250);
    await pass(3000);
    const chips = () => [...document.querySelectorAll('.shop .chip')].map((c) => c.textContent);
    expect(chips()).toContain('Score 100% · 1 review');
    const before = asked.filter((f) => f.kinds?.includes(31555)).length;
    // Every relay that has listings is down now.
    up = false;
    const silent = relay([], (f) => (f.kinds?.includes(30402) ? 'silent' : 10));
    setRelays(new Proxy({}, { get: (_t, host) => (host === PLEB ? pleb : silent) }) as Record<string, FakeRelay>);
    document.querySelector<HTMLElement>('[data-key="retry"]')!.click();
    await pass(20_000);
    expect(document.querySelectorAll('.card').length).toBeGreaterThan(0); // still showing the two
    expect(chips()).toContain('Score 100% · 1 review');
    expect(section()!.textContent).not.toContain('Looking for reviews');
    expect(asked.filter((f) => f.kinds?.includes(31555)).length).toBe(before); // the same set: not asked again
  });

  it('has no rating once Try again finds no listings', async () => {
    let listed = true;
    const pleb = relay([listing('vase'), review(0, VASE, '1', 'Lovely.')], (f) => (f.kinds?.includes(30402) && !listed ? 'silent' : 10));
    const pleb2: FakeRelay = { ...pleb, get events() { return listed ? [listing('vase'), review(0, VASE, '1', 'Lovely.')] : [review(0, VASE, '1', 'Lovely.')]; } };
    let conduitUp = false;
    const conduit: FakeRelay = { events: [], after: ((f: Filter) => (f.kinds?.includes(30402) && !conduitUp ? 'silent' : 10)) as never };
    await start({ [PLEB]: pleb2, 'relay.conduit.market': conduit });
    app.router.push({ name: 'shop', pubkey: SHOP });
    for (let i = 0; i < 40 && !document.querySelector('[data-key="retry"]'); i++) await pass(250);
    await pass(3000);
    expect([...document.querySelectorAll('.shop .chip')].map((c) => c.textContent)).toContain('Score 100% · 1 review');
    listed = false; conduitUp = true;
    pleb2.after = (() => 10) as never;
    document.querySelector<HTMLElement>('[data-key="retry"]')!.click();
    await pass(9000);
    const chips = [...document.querySelectorAll('.shop .chip')].map((c) => c.textContent);
    expect(chips.some((c) => c?.startsWith('Score'))).toBe(false);
  });

  it('belong to the listings shown: Try again with different ones asks again, and drops the older answer', async () => {
    const CUP = `30402:${SHOP}:cup`;
    const events = [listing('vase'), listing('jug'), review(0, VASE, '1', 'Lovely.'), review(1, CUP, '0', 'Chipped.')];
    let conduitUp = false;
    const conduit: FakeRelay = { events: [listing('cup')], after: ((f: Filter) => (f.kinds?.includes(30402) && !conduitUp ? 'silent' : 10)) as never };
    // The first question (vase and jug) is slow to answer; the second (with the cup) quick.
    const pleb = relay(events, (f) => (f.kinds?.includes(31555) && f['#d']?.length === 2 ? 1500 : 10));
    await start({ [PLEB]: pleb, 'relay.conduit.market': conduit });
    app.router.push({ name: 'shop', pubkey: SHOP });
    for (let i = 0; i < 40 && !document.querySelector('[data-key="retry"]'); i++) await pass(250);
    expect(asked.filter((f) => f.kinds?.includes(31555)).map((f) => f['#d'])).toEqual([[`a:${JUG}`, `a:${VASE}`].sort()]);
    conduitUp = true;
    document.querySelector<HTMLElement>('[data-key="retry"]')!.click();
    await pass(9000);
    expect(asked.filter((f) => f.kinds?.includes(31555)).map((f) => f['#d'])).toEqual([[`a:${JUG}`, `a:${VASE}`].sort(), [`a:${CUP}`, `a:${JUG}`, `a:${VASE}`].sort()]);
    const chips = [...document.querySelectorAll('.shop .chip')].map((c) => c.textContent);
    expect(chips).toContain('Score 50% · 2 reviews');
    expect(section()!.textContent).toContain('Chipped.');
  });

  it('rates the shop from its listings’ reviews, and says which listing each is of', async () => {
    const events = [listing('vase'), listing('jug'), review(0, VASE, '1', 'Lovely.'), review(1, JUG, '0', 'Leaks.'), review(2, JUG, '1', 'Fine.')];
    await start({ [PLEB]: relay(events) });
    app.router.push({ name: 'shop', pubkey: SHOP }); await pass(9000);
    expect([...document.querySelectorAll('.shop .chip')].map((c) => c.textContent)).toContain('Score 67% · 3 reviews');
    const reviewsAsked = asked.filter((f) => f.kinds?.includes(31555));
    expect(reviewsAsked.map((f) => f['#d'])).toEqual([[`a:${JUG}`, `a:${VASE}`].sort()]);
    const items = [...section()!.querySelectorAll('article')].map((a) => a.textContent);
    expect(items.find((t) => t?.includes('Leaks.'))).toContain('on Big jug');
  });
});
