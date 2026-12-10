// @vitest-environment jsdom
/** Home as a whole: the real app, mounted, with relays that answer at different times. */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const shops = Array.from({ length: 12 }, () => generateSecretKey());
const pk = (n: number) => getPublicKey(shops[n]!);
const item = (title: string, shop = 0, at = NOW, extra: string[][] = []) => signed(shops[shop]!, 30402, [['d', title], ['title', title], ['price', '15000', 'SATS'], ['image', 'https://img.example/a.jpg'], ...extra], '', at);
const set = (kind: string, n: number, from = 0, extra: string[][] = []) => Array.from({ length: n }, (_, i) => item(`${kind} ${from + i}`, (from + i) % 12, NOW - i, [['t', kind], ...extra]));
const PLEB = 'relay.plebeian.market', CONDUIT = 'relay.conduit.market', GENERAL = 'relay.ditto.pub';

let stop: (() => void) | undefined, app: AppState, flush: () => void;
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
  stop = () => void unmount(running);
  (flush = () => flushSync())();
}
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const goBack = async () => { const from = app.router.current; app.router.back(); for (let i = 0; i < 200 && app.router.current === from; i++) await new Promise((r) => setImmediate(r)); await pass(300); };
const rows = () => [...document.querySelectorAll<HTMLElement>('.shelf')].map((s) => ({ label: s.getAttribute('aria-label')!, cards: [...s.querySelectorAll('.card .title')].map((t) => t.textContent!), all: !!s.querySelector('.all'), el: s }));
const row = (label: string) => rows().find((r) => r.label === label);
const press = (key: string) => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); flush(); };
const click = (key: string) => { document.querySelector<HTMLElement>(`[data-key="${key}"]`)!.click(); flush(); };
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.key ?? '';
const page = () => document.querySelector('.content')!.textContent!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  localStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('rows', () => {
  it('appear as each has enough, below the ones there; nothing moves when slower relays answer', async () => {
    await start({ [GENERAL]: { after: 10, events: [...set('clothing', 14), ...set('food', 3)] }, [PLEB]: { after: 2500, events: [...set('food', 14, 3), ...set('art', 14)] }, [CONDUIT]: { after: 20, events: [] } });
    expect(rows().map((r) => r.label)).toEqual(['Just listed']);
    await pass(1500);
    const before = rows();
    expect(before.map((r) => r.label)).toContain('Clothing & Accessories');
    expect(before.map((r) => r.label)).not.toContain('Food & Drink'); // three isn't a row
    const cards = [...document.querySelectorAll('.content .card')], keys = before.flatMap((r) => r.cards);
    await pass(9000);
    const after = rows();
    expect(after.slice(0, before.length).map((r) => r.label)).toEqual(before.map((r) => r.label));
    before.forEach((r, i) => expect(after[i]!.cards.slice(0, r.cards.length)).toEqual(r.cards));
    expect(cards.every((c) => c.isConnected)).toBe(true);
    expect(keys.length).toBeGreaterThan(10);
    app.visit().more(); await pass(9000);
    expect(rows().map((r) => r.label)).toEqual(expect.arrayContaining(['Food & Drink', 'Art & Prints']));
  });

  it('"Just listed" is newest first, at most two of one shop, and its place is kept from the start', async () => {
    const busy = Array.from({ length: 10 }, (_, i) => item(`Busy ${i}`, 0, NOW + 100 - i));
    await start({ [PLEB]: { after: 800, events: [...busy, ...set('home', 12)] } });
    expect(row('Just listed')!.cards).toEqual([]);
    const place = row('Just listed')!.el;
    await pass(8000);
    expect(rows()[0]!.el).toBe(place);
    expect(row('Just listed')!.cards.slice(0, 3)).toEqual(['Busy 0', 'Busy 1', 'home 1'] /* home 0 is the busy shop's too */);
    expect(row('Just listed')!.cards.filter((t) => t.startsWith('Busy'))).toHaveLength(2);
  });

  it('"See all" comes only once no more can, and opens the whole list', async () => {
    await start({ [GENERAL]: { after: 10, events: set('clothing', 8) }, [PLEB]: { after: 2500, events: set('clothing', 30, 8) } });
    await pass(1500);
    expect(row('Clothing & Accessories')).toMatchObject({ all: false });
    await pass(9000);
    expect(row('Clothing & Accessories')).toMatchObject({ all: true });
    expect(row('Clothing & Accessories')!.cards).toHaveLength(12);
    const first = row('Clothing & Accessories')!.cards;
    click('all-clothing'); await pass(7000);
    const all = [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent);
    expect(all.slice(0, 12)).toEqual(first);
    expect(all).toHaveLength(38);
  });

  it('Back finds the same rows and card; half an hour away, a new visit', async () => {
    await start({ [GENERAL]: { after: 10, events: [...set('clothing', 20), ...set('food', 20), ...set('art', 20)] } });
    await pass(9000);
    const before = rows().map(({ label, cards }) => ({ label, cards })), key = document.querySelectorAll<HTMLElement>('.content .card')[16]!.dataset.key!;
    document.querySelector<HTMLElement>(`[data-key="${key}"]`)!.focus();
    app.router.push({ name: 'settings' }); await pass(60_000);
    await goBack();
    expect(rows().map(({ label, cards }) => ({ label, cards }))).toEqual(before);
    expect(focused()).toBe(key);
    const seed = app.visit().seed;
    app.router.push({ name: 'settings' }); await pass(31 * 60_000);
    await goBack(); await pass(9000);
    expect(app.visit().seed).not.toBe(seed);
  });

  it('a favourite shop gets a row of its own', async () => {
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(2), market: 'gamma', name: 'Two', picture: '', addedAt: 1 }]));
    await start({ [PLEB]: { after: 50, events: [...set('home', 24), ...Array.from({ length: 6 }, (_, i) => item(`Own ${i}`, 2, NOW - 5000))] } });
    await pass(9000);
    expect(rows()[1]!.label).toBe('From your favourite shops');
    expect(rows()[1]!.cards).toHaveLength(8); // all from the one favourite
  });

  it('Left and Right stay in the row: the menu from its first card, nothing past its end', async () => {
    await start({ [PLEB]: { after: 10, events: set('clothing', 30) } });
    await pass(9000);
    const strip = row('Clothing & Accessories')!.el;
    Object.defineProperty(document.querySelector('.content')!, 'clientHeight', { value: 9000 });
    // Laid out as on the TV, as far as it matters here.
    document.querySelectorAll<HTMLElement>('.content [data-strip]').forEach((s, r) => [...s.children].forEach((c, i) => { (c as HTMLElement).getBoundingClientRect = () => ({ left: 400 + i * 250, right: 630 + i * 250, top: 200 + r * 400, bottom: 500 + r * 400 }) as DOMRect; }));
    document.querySelectorAll<HTMLElement>('.tab').forEach((t, i) => { t.getBoundingClientRect = () => ({ left: 0, right: 300, top: 100 + i * 80, bottom: 170 + i * 80 }) as DOMRect; });
    document.querySelector<HTMLElement>('.content')!.getBoundingClientRect = () => ({ left: 350, right: 9000, top: 0, bottom: 9000 }) as DOMRect;
    const all = strip.querySelector<HTMLElement>('.all')!;
    all.focus(); press('ArrowRight');
    expect(document.activeElement).toBe(all);
    const cards = strip.querySelectorAll<HTMLElement>('.card');
    cards[1]!.focus(); press('ArrowLeft'); expect(document.activeElement).toBe(cards[0]);
    press('ArrowLeft'); expect(focused()).toMatch(/^tab-/);
    press('ArrowRight'); expect(document.activeElement).toBe(cards[0]);
  });

  it('says when the marketplaces can’t be reached, in the place kept for new listings', async () => {
    const down: FakeRelay = { after: 'down', events: [] };
    await start(Object.fromEntries([PLEB, CONDUIT, GENERAL, 'nos.lol', 'relay.damus.io', 'relay.primal.net'].map((h) => [h, down])));
    await pass(9000);
    expect(page()).toMatch(/Can’t reach the marketplaces/);
    expect(focused()).toBe('retry');
  });
});

describe('the last visit’s shelf', () => {
  const everything = () => [...set('clothing', 14), ...set('food', 14), ...set('art', 14)];
  const firstVisit = async () => { await start({ [PLEB]: { after: 10, events: everything() } }); await pass(12_000); stop?.(); stop = undefined; };

  it('fills Home at once in a new order, while "Just listed" waits for this time’s answers', async () => {
    await firstVisit();
    expect(localStorage.getItem('sofa-market:last-visit')!.length).toBeGreaterThan(1000);
    await start({ [PLEB]: { after: 3000, events: everything() } });
    await pass(1);
    const now = rows();
    expect(now.length).toBeGreaterThan(2);
    expect(now[0]).toMatchObject({ label: 'Just listed', cards: [] });
    expect(now[1]!.cards.length).toBeGreaterThanOrEqual(5);
    await pass(12_000);
    expect(rows()[0]!.cards.length).toBeGreaterThan(5);
    expect(rows()[1]!.cards).toEqual(expect.arrayContaining(now[1]!.cards));
  });

  it('never offers one as if it were for sale before a marketplace has said so', async () => {
    await firstVisit();
    const gone = everything().filter((e) => !e.tags.some((t) => t[0] === 't' && t[1] === 'food'));
    await start({ [PLEB]: { after: 3000, events: gone }, [CONDUIT]: { after: 3000, events: [] } });
    await pass(1);
    const card = [...document.querySelectorAll<HTMLElement>('.content .card')].find((c) => /^food/.test(c.querySelector('.title')!.textContent!))!;
    const key = card.dataset.key!;
    card.click(); await pass(100);
    // Its page is there at once, but the button says it is being checked, and does nothing yet.
    expect(page()).toMatch(/food/);
    const button = document.querySelector<HTMLElement>('[data-key="phone"]')!;
    expect(button.textContent).toMatch(/Checking it’s still there/);
    button.click(); await pass(200);
    expect(app.router.dialogs).toHaveLength(0);
    await pass(9000);
    expect(page()).toMatch(/could not be found/);
    await goBack(); await pass(9000);
    const again = document.querySelector<HTMLElement>(`[data-key="${key}"]`);
    if (again) { expect(again.classList.contains('gone')).toBe(true); again.click(); await pass(50); expect(app.router.current.screen.name).toBe('home'); }
  });

  it('says it couldn’t check when nobody answers', async () => {
    await firstVisit();
    const silent: FakeRelay = { after: 'silent', events: [] };
    await start({ [PLEB]: silent, [CONDUIT]: silent });
    await pass(1);
    document.querySelector<HTMLElement>('.content .card')!.click();
    await pass(9000);
    expect(page()).toMatch(/couldn’t check whether this is still for sale/);
  });
});

describe('the delivery filters', () => {
  const ship = (shop: number, d: string, countries: string[], at = NOW) => signed(shops[shop]!, 30406, [['d', d], ['title', 'Post'], ['price', '4', 'GBP'], ['service', 'standard'], ['country', ...countries]], '', at);
  const via = (shop: number, d: string): string[][] => [['type', 'simple', 'physical'], ['shipping_option', `30406:${pk(shop)}:${d}`]];
  const uk = Array.from({ length: 8 }, (_, i) => item(`British mug ${i}`, i, NOW - i, [['t', 'kitchen'], ...via(i, 'uk')]));
  const it1 = Array.from({ length: 8 }, (_, i) => item(`Italian mug ${i}`, i, NOW - i, [['t', 'kitchen'], ...via(i, 'it')]));
  const silent = Array.from({ length: 8 }, (_, i) => item(`Quiet mug ${i}`, i, NOW - i, [['t', 'kitchen']]));
  const events = [...uk, ...it1, ...silent, ...Array.from({ length: 8 }, (_, i) => [ship(i, 'uk', ['GBR']), ship(i, 'it', ['IT'])]).flat()];

  it('apply to every row, are remembered, and add and label the ones that don’t say on request', async () => {
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    expect(page()).toMatch(/Italian mug/);
    document.querySelector<HTMLElement>('[data-key="filter-to"]')!.focus();
    click('filter-to'); await pass(9000);
    expect(rows().flatMap((r) => r.cards).filter((t) => !/^British/.test(t))).toEqual([]);
    expect(rows()[0]!.cards.length).toBeGreaterThan(4);
    expect([...document.querySelectorAll('.content .card')].filter((c) => c.querySelector('.where')?.textContent !== 'Delivers to UK')).toEqual([]);
    expect(focused()).toBe('filter-to');

    click('filter-unsaid'); await pass(9000);
    expect(page()).toMatch(/Quiet mug/);
    expect(page()).not.toMatch(/Italian mug/);
    const quiet = [...document.querySelectorAll('.card')].filter((c) => /Quiet/.test(c.textContent!));
    expect(quiet.every((c) => c.querySelector('.where')!.textContent === 'Delivery not stated')).toBe(true);

    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    expect(app.place.filters).toEqual({ to: true, from: false, unsaid: true });
    expect(page()).not.toMatch(/Italian mug/);
  });

  it.each([['category', { name: 'category', tag: 'kitchen' }], ['list', { name: 'list', id: 'home' }], ['search', { name: 'search', query: 'mug' }]] as const)('work on a %s page', async (_n, screen) => {
    localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true } }));
    await start({ [PLEB]: { after: 10, events } });
    app.router.push(screen as never); await pass(9000);
    const titles = [...document.querySelectorAll('.content .card .title')].map((t) => t.textContent!);
    expect(titles).toHaveLength(8);
    expect(titles.every((t) => /^British/.test(t))).toBe(true);
  });

  it('show only the shops that have something that fits', async () => {
    localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true } }));
    await start({ [PLEB]: { after: 10, events: [...events, item('Elsewhere', 10)] } });
    app.router.tabTo({ name: 'shops' }); await pass(9000);
    expect(document.querySelectorAll('.shop')).toHaveLength(8);
    expect(document.querySelector(`[data-key="shop-${pk(10)}"]`)).toBeNull();
  });

  it('the product page says what delivery costs', async () => {
    await start({ [PLEB]: { after: 10, events } });
    await pass(3000);
    app.router.push({ name: 'product', address: `30402:${pk(0)}:British mug 0` }); await pass(4000);
    expect(page()).toMatch(/Delivers to the UK: £4/);
  });
});

it('a card’s price fits its one line, so nothing moves when exchange rates arrive', async () => {
  await start({});
  const card = (amount: number, currency = 'SATS', per = '') => app.priceCard({ price: { amount, currency }, per });
  expect(card(36000)).toEqual({ amount: '36,000 sats', per: '' });
  expect(card(420_000_000)).toEqual({ amount: '4.2 BTC', per: '' });
  expect(card(21_000, 'SATS', 'hour')).toEqual({ amount: '21,000 sats', per: ' / hour' });
});

describe('suggestions', () => {
  const events = [...set('clothing', 20), ...set('food', 20), ...set('art', 20), ...set('electronics', 20), ...set('books', 20)];
  const KINDS = ['clothing', 'food', 'art', 'electronics', 'books'];
  let asked = 0;
  /** Our own little server, with a made-up model: alike means the same kind. */
  const server = (can = true) => vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/capabilities') return new Response(JSON.stringify({ dictation: false, suggestions: can }));
    if (url !== '/api/vectors') throw new Error('offline');
    asked++;
    const { items } = JSON.parse(String(init!.body)) as { items: { id: string; text: string }[] };
    return new Response(JSON.stringify({ vectors: items.map((i) => { const v = new Int8Array(384); v[KINDS.findIndex((k) => i.text.startsWith(k))] = 100; v[10 + (parseInt(i.id.slice(0, 4), 16) % 370)] = 45; return Buffer.from(v.buffer).toString('base64'); }) }));
  });
  const look = async (title: string, shop: number, ms: number) => { app.router.push({ name: 'product', address: `30402:${pk(shop)}:${title}` }); await pass(1500); await pass(ms); await goBack(); };
  const suggested = () => { for (let i = 0; i < 6; i++) app.visit().more(); return row('Suggested for you'); };
  beforeEach(() => { asked = 0; });

  it('appear once three things were looked at, with a reason, and can be refused and undone', async () => {
    server();
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    await look('food 1', 1, 5000); await look('food 2', 2, 5000);
    await pass(3000); expect(suggested()).toBeUndefined();
    expect(asked).toBe(0);
    await look('food 3', 3, 200); // in and out again: not a sign
    await pass(3000); expect(suggested()).toBeUndefined();
    await look('art 4', 4, 5000);
    await pass(3000); suggested(); await pass(3000);
    const cells = [...suggested()!.el.querySelectorAll<HTMLElement>('.cell')];
    expect(cells.length).toBeGreaterThanOrEqual(5);
    expect(cells[0]!.querySelector('.why')!.textContent).toMatch(/^Because you looked at “(food|art) \d”$/);
    const titles = suggested()!.cards;
    expect(titles).not.toContain('food 1');

    const no = cells[0]!.querySelector<HTMLElement>('.btn')!;
    expect(no.textContent).toBe('Not interested');
    no.focus(); no.click(); flush();
    expect(no.textContent).toBe('Undo');
    expect(document.activeElement).toBe(no);
    expect(suggested()!.cards).toEqual(titles); // nothing moves
    expect(app.looks.refused).toHaveLength(1);
    no.click(); flush();
    expect(app.looks.refused).toHaveLength(0);
  });

  it('never appear without a model, and Home is the same as ever', async () => {
    server(false);
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3, 4]) await look(`food ${i}`, i, 5000);
    await pass(3000); suggested(); await pass(5000);
    expect(suggested()).toBeUndefined();
    expect(asked).toBe(0);
    expect(rows().length).toBeGreaterThan(4);
  });

  it('"Recently viewed" shows the latest first, without asking relays for just those', async () => {
    server(false);
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3, 4, 5]) await look(`food ${i}`, i, 4000);
    await pass(6000);
    const seen: string[] = [];
    await start({ [PLEB]: { after: (f: { '#d'?: string[] }) => { if (f['#d']) seen.push(f['#d'].join()); return 10; }, events } } as never);
    await pass(9000);
    for (let i = 0; i < 4; i++) { app.visit().more(); await pass(2000); }
    expect(row('Recently viewed')!.cards).toEqual(['food 5', 'food 4', 'food 3', 'food 2', 'food 1']);
    expect(seen.filter((d) => d.split(',').every((x) => /^food [1-5]$/.test(x)))).toEqual([]);
  });

  it('can be switched off and cleared in Settings, at once', async () => {
    server();
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3]) await look(`food ${i}`, i, 5000);
    expect(app.looks.looks).toHaveLength(3);
    await pass(3000); suggested(); await pass(5000); expect(suggested()).toBeDefined();
    app.router.tabTo({ name: 'settings' }); await pass(300);
    click('suggestions'); await look('food 4', 4, 5000);
    expect(app.looks.looks).toHaveLength(3); // nothing new is written
    click('clear-looks'); await pass(300);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('[data-autofocus]')!.textContent).toBe('Cancel');
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Clear it')!.click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect(app.looks.looks).toHaveLength(0);
    expect(localStorage.getItem('sofa-market:looked-at')).not.toMatch(/food/);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(suggested()).toBeUndefined();
  });
});
