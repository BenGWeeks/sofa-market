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
  void app.remember(); // alongside, as main.ts does
  stop = () => void unmount(running);
  (flush = () => flushSync())();
}
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const goBack = async () => { const from = app.router.current; app.router.back(); for (let i = 0; i < 200 && app.router.current === from; i++) await new Promise((r) => setImmediate(r)); await pass(300); };
const rows = () => [...document.querySelectorAll<HTMLElement>('.shelf')].map((s) => ({ label: s.getAttribute('aria-label')!, cards: [...s.querySelectorAll('.card:not(.blank) .title')].map((t) => t.textContent!), all: !!s.querySelector('.all'), el: s }));
const row = (label: string) => rows().find((r) => r.label === label);
const press = (key: string) => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); flush(); };
const click = (key: string) => { document.querySelector<HTMLElement>(`[data-key="${key}"]`)!.click(); flush(); };
/** What was looked at, as this TV keeps it (in IndexedDB: here, the tests' stand-in for it). */
const remembered = (v: object) => { localStorage.setItem('fake-idb:sofa-market', '["kv"]'); localStorage.setItem('fake-idb:sofa-market:kv:looked-at', JSON.stringify(v)); };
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
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('rows', () => {
  it('appear as each has enough, below the ones there; nothing moves when slower relays answer', async () => {
    await start({ [GENERAL]: { after: 10, events: [...set('clothing', 14), ...set('food', 3)] }, [PLEB]: { after: 2500, events: [...set('food', 14, 3), ...set('art', 14)] }, [CONDUIT]: { after: 20, events: [] } });
    expect(rows().map((r) => r.label)).toEqual(['Just listed']);
    await pass(1500);
    const before = rows();
    expect(before.map((r) => r.label)).toContain('Clothing & Accessories');
    expect(before.map((r) => r.label)).not.toContain('Food & Drink'); // three isn't a row
    const cards = [...document.querySelectorAll('.content .card:not(.blank)')], keys = before.flatMap((r) => r.cards);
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
    const all = [...document.querySelectorAll('.content .card:not(.blank) .title')].map((t) => t.textContent);
    expect(all.slice(0, 12)).toEqual(first);
    expect(all).toHaveLength(38);
  });

  it('Back finds the same rows and card; half an hour away, a new visit', async () => {
    await start({ [GENERAL]: { after: 10, events: [...set('clothing', 20), ...set('food', 20), ...set('art', 20)] } });
    await pass(9000);
    const before = rows().map(({ label, cards }) => ({ label, cards })), key = document.querySelectorAll<HTMLElement>('.content .card:not(.blank)')[16]!.dataset.key!;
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

  it('a shop saved on this TV by an older build gets no row, and isn\'t shown signed out: rows of your shops come from Nostr follows only', async () => {
    localStorage.setItem('sofa-market:favourite-shops', JSON.stringify([{ pubkey: pk(2), market: 'gamma', name: 'Two', picture: '', addedAt: 1 }]));
    await start({ [PLEB]: { after: 50, events: [...set('home', 24), ...Array.from({ length: 6 }, (_, i) => item(`Own ${i}`, 2, NOW - 5000))] } });
    await pass(9000);
    expect(rows().map((r) => r.label)).not.toContain('From your favourite shops');
    expect(rows().map((r) => r.label)).not.toContain('New from shops you follow');
    expect(document.querySelector('[data-key^="fav-"], [data-key^="saved-"]')).toBeNull();
    // Kept as it was: never published, nor forgotten, by itself.
    expect(JSON.parse(localStorage.getItem('sofa-market:favourite-shops')!)).toHaveLength(1);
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
    // The connection is back: "Try again" fills every row, in the same place.
    setRelays({ [PLEB]: { after: 10, events: [...set('clothing', 14), ...set('food', 14)] } });
    click('retry'); await pass(12_000);
    expect(row('Just listed')!.cards).toHaveLength(12);
    expect(rows().map((r) => r.label)).toEqual(expect.arrayContaining(['Clothing & Accessories', 'Food & Drink']));
  });

  it('"Try again" also fills a row whose own read failed, without moving what it has', { timeout: 20_000 }, async () => {
    let fails = true;
    const after = (f: { '#t'?: string[] }) => (fails && f['#t']?.includes('clothing') ? 'silent' : 10);
    const filler = Array.from({ length: 520 }, (_, i) => item(`Thing ${i}`, i % 12, NOW + 1000 - i));
    await start({ [PLEB]: { after: after as never, events: [...filler, ...Array.from({ length: 6 }, (_, i) => item(`Early ${i}`, i, NOW + 2000, [['t', 'clothing']])), ...set('clothing', 14)] } });
    await pass(15_000);
    for (let i = 0; i < 6; i++) { app.visit().more(); await pass(100); }
    const had = row('Clothing & Accessories')!.cards;
    expect(had.length).toBeGreaterThan(5);
    expect(had.length).toBeLessThan(12);
    fails = false;
    app.visit().retry(); flush(); await pass(12_000);
    expect(row('Clothing & Accessories')!.cards).toHaveLength(12);
    expect(row('Clothing & Accessories')!.cards.slice(0, had.length)).toEqual(had);
  });

  it('suggestions that come after the end fill their kept place, and take no focus', async () => {
    await start({ [PLEB]: { after: 10, events: [...set('clothing', 14), ...set('food', 14)] } });
    await pass(12_000);
    for (let i = 0; i < 6; i++) { app.visit().more(); await pass(100); }
    const button = document.querySelector<HTMLElement>('[data-key="more-categories"]')!, before = rows().map((r) => r.label);
    expect(row('Suggested for you')!.cards).toEqual([]);
    button.focus();
    app.visit().offer({ id: 'suggested', label: 'Suggested for you', products: app.visit().pool().slice(0, 6) });
    await pass(300);
    expect(row('Suggested for you')!.cards.length).toBeGreaterThanOrEqual(5);
    expect(rows().map((r) => r.label)).toEqual(before);
    expect(document.activeElement).toBe(button);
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
    const card = [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank)')].find((c) => /^food/.test(c.querySelector('.title')!.textContent!))!;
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

  it('an older copy on a relay doesn’t undo the newer one kept here, and nothing vouches for it', async () => {
    await firstVisit();
    const old = everything().map((e) => signed(shops[shops.findIndex((k) => getPublicKey(k) === e.pubkey)]!, 30402, e.tags.map((t) => (t[0] === 'price' ? ['price', '1', 'SATS'] : t)), '', e.created_at - 5000));
    await start({ [PLEB]: { after: 10, events: old }, [CONDUIT]: { after: 10, events: old } });
    await pass(12_000);
    const cards = [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank)')];
    expect(cards.length).toBeGreaterThan(10);
    expect(cards.filter((c) => !/15,000 sats/.test(c.textContent!) || c.classList.contains('gone'))).toEqual([]);
    cards[0]!.click(); await pass(9000);
    expect(page()).toMatch(/15,000 sats/);
    expect(page()).toMatch(/couldn’t check whether this is still for sale/);
    click('phone'); await pass(5000);
    expect(app.router.dialogs[0]!.dialog).toMatchObject({ kind: 'phone', unchecked: true });
  });

  it('says it couldn’t check, too, when a card heard of this time can’t be checked again', async () => {
    const pleb: FakeRelay = { after: 10, events: everything() };
    await start({ [PLEB]: pleb });
    await pass(12_000);
    pleb.after = 'silent';
    document.querySelector<HTMLElement>('.content .card:not(.blank)')!.click();
    await pass(9000);
    expect(page()).toMatch(/couldn’t check whether this is still for sale/);
  });

  it('says it couldn’t check when nobody answers', async () => {
    await firstVisit();
    const silent: FakeRelay = { after: 'silent', events: [] };
    await start({ [PLEB]: silent, [CONDUIT]: silent });
    await pass(1);
    document.querySelector<HTMLElement>('.content .card:not(.blank)')!.click();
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
    expect([...document.querySelectorAll('.content .card:not(.blank)')].filter((c) => c.querySelector('.where')?.textContent !== 'Delivers to UK')).toEqual([]);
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
    // Next visit, what was kept from this one counts again once the relays have sent it: British mugs say so.
    const british = [...document.querySelectorAll('.content .card:not(.blank)')].filter((c) => /British/.test(c.textContent!));
    expect(british.length).toBeGreaterThan(4);
    expect(british.filter((c) => c.querySelector('.where')?.textContent !== 'Delivers to UK')).toEqual([]);
    click('filter-unsaid'); await pass(9000);
    expect(rows().flatMap((r) => r.cards).filter((t) => !/^British/.test(t))).toEqual([]);
    expect(rows()[0]!.cards.length).toBeGreaterThan(4);
  });

  describe('when a shop’s delivery is only known later', () => {
    const late = (f: { kinds?: number[] }) => (f.kinds?.[0] === 30406 ? 1500 : 10);
    const began = async () => {
      localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true, unsaid: true } }));
      await start({ [PLEB]: { after: late as never, events } });
    };
    const italian = () => [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank)')].filter((c) => /^Italian/.test(c.querySelector('.title')!.textContent!));
    const check = async () => {
      await pass(600);
      expect(italian().length).toBeGreaterThan(1);
      const held = italian()[1]!;
      held.focus(); await pass(9000);
      // The others have gone. This one is where the viewer is, so it stays and says why it wouldn't fit.
      expect(italian().every((c) => c.dataset.key === held.dataset.key || c.querySelector('.title')!.textContent === held.querySelector('.title')!.textContent)).toBe(true);
      expect(held.isConnected).toBe(true);
      expect(document.activeElement).toBe(held);
      expect(held.querySelector('.where')!.textContent).toBe('Doesn’t deliver to UK');
      expect(page()).toMatch(/British mug/);
    };
    it('listings that don’t fit after all leave Home', async () => { await began(); await check(); });
    it('and a list', async () => { await began(); app.router.push({ name: 'category', tag: 'kitchen' }); await check(); expect(italian()).toHaveLength(1); });
    it('even once Home has settled, whatever has the focus', async () => {
      localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true, unsaid: true } }));
      await start({ [PLEB]: { after: 10, events: [...uk, ...it1, ...silent, ...Array.from({ length: 8 }, (_, i) => ship(i, 'uk', ['GBR']))] } });
      await pass(20_000);
      expect(italian().length).toBeGreaterThan(1);
      document.querySelector<HTMLElement>('[data-key="filter-to"]')!.focus();
      // The Italian options come in late, from somewhere else.
      app.place.learn(Array.from({ length: 8 }, (_, i) => ({ coord: `30406:${pk(i)}:it`, pubkey: pk(i), d: 'it', title: 'Post', price: { amount: 4, currency: 'GBP' }, countries: ['IT'], service: 'standard', duration: '' })));
      await pass(500);
      expect(italian()).toEqual([]);
      expect(page()).toMatch(/British mug/);
    });
  });

  it.each([['category', { name: 'category', tag: 'kitchen' }], ['list', { name: 'list', id: 'home' }], ['search', { name: 'search', query: 'mug' }]] as const)('work on a %s page', async (_n, screen) => {
    localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true } }));
    await start({ [PLEB]: { after: 10, events } });
    app.router.push(screen as never); await pass(9000);
    const titles = [...document.querySelectorAll('.content .card:not(.blank) .title')].map((t) => t.textContent!);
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

it('the phone code of something that has just sold out doesn’t tell anyone to buy it', async () => {
  const mug = (at: number, extra: string[][] = []) => item('Mug', 0, at, [['client', 'Plebeian Market'], ...extra]), pleb: FakeRelay = { after: 10, events: [mug(NOW)] };
  await start({ [PLEB]: pleb });
  await pass(5000);
  app.router.push({ name: 'product', address: `30402:${pk(0)}:Mug` }); await pass(3000);
  click('phone'); await pass(3000);
  const says = () => document.querySelector('[role="dialog"]')!.textContent!;
  expect(says()).not.toMatch(/sold out/);
  pleb.events = [mug(NOW + 5, [['stock', '0']])]; // sold while the code is up
  await pass(25_000);
  expect(says()).toMatch(/sold out, so for now you can only look at it/);
  expect(says()).not.toMatch(/buy it/);
  app.router.back(); await pass(100);
  await goBack(); app.router.push({ name: 'product', address: `30402:${pk(0)}:Mug` }); await pass(3000);
  click('phone'); await pass(3000);
  expect(says()).toMatch(/sold out/);
  expect(says()).not.toMatch(/buy it/);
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
  let asked = 0, forgotten = 0;
  /** Our own little server, with a made-up model: alike means the same kind. */
  const server = (can = true) => vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/capabilities') return new Response(JSON.stringify({ dictation: false, suggestions: can }));
    if (url === '/api/vectors/forget') { forgotten++; return new Response('{"ok":true}'); }
    if (url !== '/api/vectors') throw new Error('offline');
    asked++;
    const { items } = JSON.parse(String(init!.body)) as { items: { id: string; text: string }[] };
    return new Response(JSON.stringify({ vectors: items.map((i) => { const v = new Int8Array(384); v[KINDS.findIndex((k) => i.text.startsWith(k))] = 100; v[10 + (parseInt(i.id.slice(0, 4), 16) % 370)] = 45; return Buffer.from(v.buffer).toString('base64'); }) }));
  });
  const look = async (title: string, shop: number, ms: number) => { app.router.push({ name: 'product', address: `30402:${pk(shop)}:${title}` }); await pass(1500); await pass(ms); await goBack(); };
  /** The row, once it has something in it: its place is there all along. */
  const suggested = () => { for (let i = 0; i < 6; i++) app.visit().more(); const r = row('Suggested for you'); return r?.cards.length ? r : undefined; };
  beforeEach(() => { asked = forgotten = 0; });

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

  describe('a sign-out, or a switch-off, elsewhere', () => {
    /**
     * Our server as scripts/serve.mjs is: what was worked out is kept until a forget, and a batch under an
     * epoch older than the last forget's is refused (409). `hold`: what isn't answered until `release`.
     */
    const vectors = (hold: { caps?: boolean; ack?: (epoch: number) => boolean } = {}) => {
      const s = { forgotAt: 0, kept: new Set<string>(), forgets: [] as number[], batches: [] as { epoch: number; status: number }[], caps: 0, held: [] as (() => void)[] };
      const wait = () => new Promise<void>((r) => s.held.push(r));
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const n = Number((init?.headers as Record<string, string> | undefined)?.['X-Sofa-Market-Epoch']), epoch = Number.isSafeInteger(n) && n >= 0 ? n : 0;
        if (url === '/api/capabilities') { s.caps++; if (hold.caps) await wait(); return new Response(JSON.stringify({ dictation: false, suggestions: true })); }
        if (url === '/api/vectors/forget') {
          s.forgotAt = Math.max(s.forgotAt, epoch); s.kept.clear(); s.forgets.push(epoch);
          if (hold.ack?.(epoch)) await wait();
          return new Response('{"ok":true}');
        }
        if (url !== '/api/vectors') throw new Error('offline');
        if (epoch < s.forgotAt) { s.batches.push({ epoch, status: 409 }); return new Response('{"ok":false}', { status: 409 }); }
        s.batches.push({ epoch, status: 200 });
        const { items } = JSON.parse(String(init!.body)) as { items: { id: string; text: string }[] };
        for (const i of items) s.kept.add(i.id);
        return new Response(JSON.stringify({ vectors: items.map((i) => { const v = new Int8Array(384); v[KINDS.findIndex((k) => i.text.startsWith(k))] = 100; v[10 + (parseInt(i.id.slice(0, 4), 16) % 370)] = 45; return Buffer.from(v.buffer).toString('base64'); }) }));
      });
      return s;
    };
    const looks = async () => { await look('food 1', 1, 5000); await look('food 2', 2, 5000); await look('art 4', 4, 5000); await pass(3000); };
    /** Another window clears what was read for somebody's follows: a new epoch, and the server forgets (this window hasn't heard yet). */
    const elsewhere = async () => {
      const epoch = Date.now() + 1;
      localStorage.removeItem('sofa-market:vector-forget-pending');
      localStorage.setItem('sofa-market:follows-epoch', String(epoch));
      expect((await fetch('/api/vectors/forget', { method: 'POST', headers: { 'X-Sofa-Market-Epoch': String(epoch) } })).ok).toBe(true);
    };
    const refused = async (s: ReturnType<typeof vectors>) => {
      for (const go of s.held.splice(0)) go();
      await pass(3000); suggested(); await pass(9000); suggested(); await pass(9000);
      expect(s.batches.length).toBeGreaterThan(0);
      expect(s.batches.filter((b) => b.status !== 409)).toEqual([]);
      expect(s.kept.size).toBe(0);
      expect(suggested()).toBeUndefined();
    };

    it('while Home waits to hear whether it can suggest: everything it then asks is refused, and nothing is kept', async () => {
      const s = vectors({ caps: true });
      await start({ [PLEB]: { after: 10, events } });
      await pass(9000);
      const asked = s.caps;
      await looks();
      expect(s.caps).toBeGreaterThan(asked); // Home asked, and is waiting
      expect(s.batches).toEqual([]);
      await elsewhere();
      await refused(s);
    });

    it('while Home waits for a forget it owed to be acknowledged: the same', async () => {
      localStorage.setItem('sofa-market:follows-epoch', '5000'); localStorage.setItem('sofa-market:vector-forget-pending', '5000');
      const s = vectors({ ack: (epoch) => epoch === 5000 });
      await start({ [PLEB]: { after: 10, events } });
      await pass(9000);
      await looks();
      // Asked for at start, and again before anything is learnt: had, both, but neither acknowledged yet.
      expect(s.forgets).toEqual([5000, 5000]);
      expect(s.batches).toEqual([]);
      await elsewhere();
      await refused(s);
    });

    it('an epoch storage lost reads as the clock, not 0: switched back on, what is asked is accepted', async () => {
      const ME = getPublicKey(generateSecretKey());
      localStorage.setItem('sofa-market:identity', ME); localStorage.setItem('sofa-market:follows-on', ME);
      const s = vectors();
      await start({ [PLEB]: { after: 10, events } });
      await pass(9000);
      let reloads = 0;
      app.reloadPage = () => { reloads++; };
      // Every write works but the epoch's.
      const set = Storage.prototype.setItem;
      const lost = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { if (k === 'sofa-market:follows-epoch') throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); });
      app.setUseFollows(false);
      lost.mockRestore();
      expect(reloads).toBe(1);
      expect(s.forgets).toHaveLength(1);
      expect(s.forgets[0]).toBeGreaterThan(0);
      expect(localStorage.getItem('sofa-market:follows-epoch')).toBeNull();
      await start({ [PLEB]: { after: 10, events } });
      // Back in Settings, where it was switched off: on again, and Home.
      expect(app.router.current.screen.name).toBe('settings');
      app.setUseFollows(true);
      expect(app.follows.on).toBe(true);
      app.router.tabTo({ name: 'home' });
      await pass(9000);
      await looks(); suggested(); await pass(5000);
      expect(s.batches.length).toBeGreaterThan(0);
      expect(s.batches.filter((b) => b.status !== 200 || b.epoch < s.forgets[0]!)).toEqual([]);
      expect(s.kept.size).toBeGreaterThan(0);
      expect(suggested()).toBeDefined();
    });
  });

  describe('asks the same of every relay, whatever was looked at', () => {
    /** So many newer things that what was looked at isn't among the newest, only in its category, on last time's shelf, or nowhere. */
    /** Each with a picture of its own, on its shop's own server. */
    const own = (e: ReturnType<typeof item>, shop: number) => signed(shops[shop]!, 30402, e.tags.map((t) => (t[0] === 'image' ? ['image', `https://shop-${shop}.example/${encodeURIComponent(e.tags[0]![1]!)}.jpg`] : t)), '', e.created_at);
    const newer = Array.from({ length: 520 }, (_, i) => own(item(`Thing ${i}`, i % 12, NOW + 5000 - i), i % 12));
    const ships = (shop: number, n: number) => signed(shops[shop]!, 30406, [['d', `post-${n}`], ['title', 'Post'], ['price', '4', 'GBP'], ['service', 'standard'], ['country', 'GBR']], '', NOW);
    const deep = KINDS.flatMap((k) => Array.from({ length: 20 }, (_, i) => own(item(`${k} ${i}`, i % 12, NOW - i, [['t', k], ['shipping_option', `30406:${pk(i % 12)}:post-${i}`]]), i % 12)));
    const gone = Array.from({ length: 5 }, (_, i) => item(`Rare ${i}`, i, NOW - 90_000));
    /** The newest of all, so among what is worked out for suggestions. */
    const fresh = Array.from({ length: 12 }, (_, i) => own(item(`food fresh ${i}`, i % 12, NOW + 6000 - i, [['t', 'food']]), i % 12));
    // Half the shops have no profile anywhere, so they are asked about again, and again; and one more shop, without one either, comes later.
    const who = shops.slice(0, 6).map((k, i) => signed(k, 0, [], JSON.stringify({ name: `Shop ${i}` }), NOW));
    const latecomer = signed(generateSecretKey(), 30402, [['d', 'late'], ['title', `${KINDS[0]} late`], ['price', '15000', 'SATS'], ['image', 'https://img.example/late.jpg'], ['t', KINDS[0]!]], '', NOW - 30);
    const events = [...fresh, ...newer, ...deep, latecomer, ...who, ...Array.from({ length: 20 }, (_, i) => ships(i % 12, i))];
    const looked = (list: { pubkey: string; id: string; tags: string[][] }[]) => list.map((e, i) => { const title = e.tags[0]![1]!; return { address: `30402:${e.pubkey}:${title}`, id: e.id, title, text: `${title}. a thing`, at: Date.now() - i * 1000, how: 2 }; });
    const from = (kind: string) => deep.filter((e) => e.tags[0]![1]!.startsWith(kind)).slice(3, 8);

    /** `extra`: more for the main relay to have; `held`: of those, what it doesn't have this time. */
    /** `delay`: how long reading what was looked at takes; `age`: how old last time's shelf is. */
    async function visit(looks: object[], shelf: string, scrolls: number, { extra = [] as typeof events, held = [] as typeof events, filter = 'filter-to', delay = 0, age = 60_000 } = {}) {
      // What each relay is asked, in the order it is asked.
      const by: Record<string, string[]> = {}, relay = (name: string, events: FakeRelay['events']): FakeRelay => ({ after: ((f: object) => { (by[name] ??= []).push(JSON.stringify(f)); return 10; }) as never, events });
      const clock = NOW * 1000 + 2_000_000;
      vi.setSystemTime(clock);
      vi.spyOn(Math, 'random').mockReturnValue(0.4);
      localStorage.clear();
      // Every visit starts at the same time: last time's shelf was put away a minute before, or it would be from the future, and not read.
      localStorage.setItem('sofa-market:last-visit', shelf && JSON.stringify({ ...JSON.parse(shelf), at: clock - age }));
      if (looks.length) remembered({ on: true, looks, refused: [] });
      (indexedDB as unknown as { delay: number }).delay = delay;
      server();
      await start({ [PLEB]: relay(PLEB, [...events, ...extra.filter((e) => !held.includes(e))]), [CONDUIT]: relay(CONDUIT, []), [GENERAL]: relay(GENERAL, [...events.slice(0, 572), ...who]), 'nos.lol': relay('nos.lol', []), 'relay.damus.io': relay('damus', []), 'relay.primal.net': relay('primal', []) });
      await pass(2000);
      const scroll = async () => { for (let i = 0; i < 8; i++) { if (i < scrolls) app.visit().more(); await pass(300); } };
      await scroll(); await pass(30_000); await scroll();
      const pictures = [...new Set([...document.querySelectorAll('.content img')].map((i) => i.getAttribute('src')!))].sort();
      const personal = document.querySelectorAll('.shelf[aria-label="Recently viewed"] img, .shelf[aria-label="Suggested for you"] img').length;
      // Everything on Home in its order, and the shape of each row, which sets its height: rows, buttons, and the marker that asks for more.
      const layout = [...document.querySelector('.home')!.children].map((c) => (c.matches('.shelf') ? `${c.getAttribute('aria-label')} ${c.querySelector('.cell') ? 'cells' : 'cards'} ${c.querySelectorAll('.strip > *').length > 0}` : c.className.replace(/\s*svelte-\S+/g, '')));
      const seen = { pictures, personal, layout, shelf: localStorage.getItem('sofa-market:last-visit')!, rows: rows().map(({ label, cards }) => ({ label, cards })) };
      // Then "Delivers to UK" on, which asks for the shops that deliver here, and off again.
      click(filter); await pass(9000); click(filter); await pass(3000);
      (indexedDB as unknown as { delay: number }).delay = 0;
      return { ...seen, by, asked: Object.values(by).flat(), after: localStorage.getItem('sofa-market:last-visit')! };
    }

    it('with two histories, or none, however far down they went', { timeout: 90_000 }, async () => {
      const { shelf } = await visit([], '', 0);
      expect((JSON.parse(shelf) as { products: unknown[] }).products.length).toBeGreaterThan(80);
      const recent = fresh.slice(0, 4), none = await visit([], shelf, 8), a = await visit(looked([...recent, ...from('food')]), shelf, 8), b = await visit(looked([...from('art'), ...gone]), shelf, 2), c = await visit(looked(gone), shelf, 8);
      // Latest first, but one that arrives late goes at the end rather than move the others: the same ones, then.
      expect(a.rows.find((r) => r.label === 'Recently viewed')?.cards.sort()).toEqual([...recent, ...from('food')].map((e) => e.tags[0]![1]!).slice(0, 12).sort());
      expect(a.rows.map((r) => r.label)).toContain('Suggested for you');
      expect(a.asked.length).toBeGreaterThan(40);
      // Every relay is asked exactly the same things, as many times, in the same order, filter and all.
      expect(none.asked.some((f) => /"authors":\[(?:"[0-9a-f]{64}",?){12}\]/.test(f))).toBe(true);
      // Shops without a profile were asked about more than once: those asks are among the ones compared.
      const profiles = none.asked.filter((f) => f.includes('"kinds":[0]'));
      expect(profiles.filter((f) => f.includes(pk(9))).length).toBeGreaterThan(1);
      for (const [name, is] of Object.entries({ a, b, c })) for (const r of Object.keys(none.by)) expect({ name, r, extra: is.by[r]!.filter((f) => !none.by[r]!.includes(f)).map((f) => f.slice(0, 300)), same: is.by[r]!.join('\n') === none.by[r]!.join('\n') }).toEqual({ name, r, extra: [], same: true });
      // Every row in the same place, the same shape, whatever was looked at: the rows about the viewer are there, empty or not.
      expect(none.layout.filter((l) => /^(Recently viewed|Suggested for you) /.test(l))).toEqual(['Recently viewed cards true', 'Suggested for you cells true']);
      expect(none.layout.indexOf('Recently viewed cards true')).toBeGreaterThan(3);
      expect(a.layout).toEqual(none.layout);
      expect(c.layout).toEqual(none.layout);
      expect(a.rows.find((r) => r.label === 'Suggested for you')!.cards.length).toBeGreaterThan(0);
      // The same pictures, from the same servers, whatever was looked at: the rows about the viewer have none.
      expect(a.pictures.length).toBeGreaterThan(40);
      expect([a.personal, b.personal]).toEqual([0, 0]);
      expect(a.pictures).toEqual(none.pictures);
      expect(c.pictures).toEqual(none.pictures);
      // What nobody's visit would have read isn't shown, rather than asked for.
      expect(c.rows.find((r) => r.label === 'Recently viewed')?.cards).toEqual([]);
      expect([...a.asked, ...b.asked, ...c.asked].filter((f) => /Rare/.test(f))).toEqual([]);
      // Nor does what is kept for the next visit tell one from another.
      expect([a.shelf, b.shelf, c.shelf].map((x) => JSON.parse(x).products)).toEqual([0, 1, 2].map(() => JSON.parse(none.shelf).products));
      const kept = (JSON.parse(a.shelf) as { products: { address: string }[] }).products.map((p) => p.address);
      expect(kept).toEqual([...kept].sort());
    });

    it('never puts the focus on a card about the viewer by itself, so one OK does the same whatever was looked at', { timeout: 90_000 }, async () => {
      // Last time's shelf: five bowls from one shop. Nothing new now, and the shelf's check not answered yet: no row everybody gets has a card.
      const key = new Uint8Array(32).fill(9), bowls = Array.from({ length: 5 }, (_, i) => signed(key, 30402, [['d', `bowl${i}`], ['title', `bowl${i}`], ['price', '30', 'GBP'], ['t', 'home'], ['image', `https://bowls.example/bowl${i}.jpg`]], '', NOW + 100 - i));
      const clock = (NOW + 2000) * 1000;
      localStorage.clear(); vi.setSystemTime(clock); vi.spyOn(Math, 'random').mockReturnValue(0.4); server(false);
      await start({ [PLEB]: { after: 10, events: bowls } }); await pass(20_000);
      const shelf = JSON.parse(localStorage.getItem('sofa-market:last-visit')!) as { products: unknown[] };
      expect(shelf.products).toHaveLength(5);
      const ok = () => { press('Enter'); (document.activeElement as HTMLElement).click(); flush(); };
      async function run(looks: object[]) {
        const by: Record<string, string[]> = {};
        localStorage.clear(); vi.setSystemTime(clock);
        localStorage.setItem('sofa-market:last-visit', JSON.stringify({ ...shelf, at: clock - 60_000 }));
        if (looks.length) remembered({ on: true, looks, refused: [] });
        server(false);
        await start({ [PLEB]: { after: ((f: Record<string, unknown>) => { (by[PLEB] ??= []).push(JSON.stringify(f)); return f['#a'] || f['#e'] ? 'silent' : 10; }) as never, events: [] } });
        await pass(5000);
        const viewed = row('Recently viewed')!.cards.length, focused = (document.activeElement as HTMLElement).dataset.key;
        ok(); await pass(5000);
        return { viewed, focused, by, pictures: [...document.querySelectorAll('img')].map((i) => i.getAttribute('src')), screen: app.router.current.screen.name };
      }
      const none = await run([]), forward = await run(looked(bowls)), back = await run(looked([...bowls].reverse()));
      expect([none.viewed, forward.viewed, back.viewed]).toEqual([0, 5, 5]);
      expect(none.focused).not.toMatch(/bowl/);
      for (const other of [forward, back]) expect({ ...other, viewed: 0 }).toEqual(none);
    });

    it('starts the same however long what was looked at takes to read, with a shelf about to expire too', { timeout: 120_000 }, async () => {
      const { after: shelf } = await visit([], '', 0), looks = looked([...fresh.slice(0, 4), ...from('food')]), DAYS = 14 * 86_400_000;
      const out = async (delay: number, age: number) => { const r = await visit(looks, shelf, 8, { delay, age }); return { by: r.by, pictures: r.pictures, viewed: r.rows.find((x) => x.label === 'Recently viewed')!.cards.length }; };
      for (const age of [60_000, DAYS - 5]) {
        // At once, in 8 ms, or not at all (2 s: given up on after 1.5 s, and kept for this run only).
        const now = await out(0, age), soon = await out(8, age), stalled = await out(2000, age);
        expect([now.viewed > 0, soon.viewed > 0, stalled.viewed]).toEqual([true, true, 0]);
        for (const other of [soon, stalled]) expect({ by: other.by, pictures: other.pictures }).toEqual({ by: now.by, pictures: now.pictures });
      }
      // The shelf 5 ms from its end was still read: one 5 ms past it isn't, and Home asks otherwise.
      expect((await out(0, DAYS + 5)).by).not.toEqual((await out(0, DAYS - 5)).by);
    });

    it('when suggestions are ready changes only their own row, not when the others change', { timeout: 60_000 }, async () => {
      // Food from shops in Bristol, and art from six other shops whose option, saying they send from the UK, no relay has.
      const food = Array.from({ length: 30 }, (_, i) => item(`food fixture ${i}`, i % 6, NOW - i, [['t', 'food'], ['location', 'Bristol']]));
      const art = Array.from({ length: 18 }, (_, i) => signed(shops[6 + (i % 6)]!, 30402, [['d', `art late ${i}`], ['title', `art late ${i}`], ['price', '1100', 'SATS'], ['t', 'art'], ['image', `https://ordinary.example/art-${i}.jpg`], ['shipping_option', `30406:${pk(6 + (i % 6))}:late`]], '', NOW + 100 - i));
      const options = Array.from({ length: 6 }, (_, i) => ({ coord: `30406:${pk(i + 6)}:late`, pubkey: pk(i + 6), d: 'late', title: 'Post', price: { amount: 2, currency: 'GBP' }, from: 'GB', countries: ['GB'], service: 'standard', duration: '' }));
      async function run(history: boolean) {
        localStorage.clear(); vi.setSystemTime((NOW + 2000) * 1000); vi.spyOn(Math, 'random').mockReturnValue(0.4);
        localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { from: true } }));
        if (history) remembered({ on: true, looks: looked(food.slice(0, 5)), refused: [] });
        server(false);
        await start({ [PLEB]: { after: 10, events: [...food, ...art] } });
        await pass(20_000); for (let i = 0; i < 8; i++) app.visit().more(); await pass(500);
        // The pictures each row everybody gets has on the page.
        const pictures = () => JSON.stringify(rows().filter((r) => !/^(Recently viewed|Suggested for you)$/.test(r.label)).map((r) => [r.label, [...r.el.querySelectorAll('img')].map((i) => i.getAttribute('src'))]));
        const times = [`0 ${pictures()}`];
        // Two batches of what says where shops are, 40 ms apart; the model finishes between them, for somebody who looked at things.
        app.place.learn(options.slice(0, 3));
        for (let t = 10; t <= 600; t += 10) {
          await pass(10); // the clock is at t now: the second batch comes 40 ms after the first
          if (t === 20 && history) app.visit().offer({ id: 'suggested', label: 'Suggested for you', products: app.visit().pool().slice(0, 6) });
          if (t === 40) app.place.learn(options.slice(3));
          flush();
          times.push(`${t} ${pictures()}`);
        }
        return { times, suggested: row('Suggested for you')!.cards.length, art: row('Art & Prints')?.cards.length };
      }
      const none = await run(false), some = await run(true);
      expect([none.suggested, some.suggested >= 5]).toEqual([0, true]);
      // The options matter: a row of the art comes once they say where those shops are.
      expect(none.times[0]).not.toMatch(/ordinary\.example/);
      expect(none.art).toBe(12);
      expect(some.times).toEqual(none.times);
    });

    it('when a card about the viewer has the focus, keeps no other row’s card of the same listing', { timeout: 60_000 }, async () => {
      // Two new listings, newest of all, whose options (sent to France only) come late; and food to look at besides.
      const keys = [new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)], pks = keys.map((k) => getPublicKey(k));
      const look = (i: number, v: number) => signed(keys[i]!, 30402, [['d', `look ${i}`], ['title', `Look ${i}`], ['price', '20', 'GBP'], ['t', 'art'], ['image', `https://look-${i}.example/${v}.jpg`], ['shipping_option', `30406:${pks[i]}:fr`]], '', NOW + 9000 + v);
      const options = pks.map((pk) => ({ coord: `30406:${pk}:fr`, pubkey: pk, d: 'fr', title: 'Post', price: { amount: 2, currency: 'GBP' }, from: '', countries: ['FR'], service: 'standard', duration: '', place: '' }));
      const title = (e: { tags: string[][] }) => e.tags[0]![1]!, small = [...deep.filter((e) => /^(food|art) /.test(title(e))), ...who, ...Array.from({ length: 20 }, (_, i) => ships(i % 12, i))];
      async function run(first: number) {
        localStorage.clear(); vi.setSystemTime((NOW + 2000) * 1000); vi.spyOn(Math, 'random').mockReturnValue(0.4);
        // "Delivers to UK", with those that don't say: the two are shown until their options say France.
        localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true, unsaid: true } }));
        const looks = [look(first, 0), look(1 - first, 0), ...from('food').slice(0, 3)];
        remembered({ on: true, looks: looked(looks), refused: [] });
        server(false);
        const sent = [...small, look(0, 0), look(1, 0)];
        await start({ [PLEB]: { after: 10, events: sent } });
        await pass(20_000); for (let i = 0; i < 8; i++) app.visit().more(); await pass(1000);
        expect(row('Just listed')!.cards.slice(0, 2).sort()).toEqual(['Look 0', 'Look 1']);
        // The first card of Recently viewed has the focus: Look 0 for one, Look 1 for the other.
        const card = document.querySelector<HTMLElement>('.shelf[aria-label="Recently viewed"] .card')!;
        card.focus(); flush();
        expect(card.dataset.key).toBe(`viewed-p-30402:${pks[first]}:look ${first}`);
        app.place.learn(options); await pass(1000);
        // Then both shops change their pictures, and Home hears of it.
        sent.push(look(0, 1), look(1, 1));
        const heard = app.catalog.byShops(pks); await pass(3000); await heard; await pass(1000);
        return JSON.stringify(rows().filter((r) => !/^(Recently viewed|Suggested for you)$/.test(r.label)).map((r) => [r.label, [...r.el.querySelectorAll('img')].map((i) => i.getAttribute('src'))]));
      }
      const a = await run(0), b = await run(1);
      expect(a).not.toMatch(/look-/);
      expect(b).toEqual(a);
    });

    it('keeps a suggestion that stops fitting while its "Not interested" has the focus, and the focus with it', { timeout: 60_000 }, async () => {
      const keys = [new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)], pks = keys.map((k) => getPublicKey(k));
      const look = (i: number) => signed(keys[i]!, 30402, [['d', `look ${i}`], ['title', `Look ${i}`], ['price', '20', 'GBP'], ['t', 'art'], ['image', `https://look-${i}.example/0.jpg`], ['shipping_option', `30406:${pks[i]}:fr`]], '', NOW + 9000);
      const options = pks.map((pk) => ({ coord: `30406:${pk}:fr`, pubkey: pk, d: 'fr', title: 'Post', price: { amount: 2, currency: 'GBP' }, from: '', countries: ['FR'], service: 'standard', duration: '', place: '' }));
      const title = (e: { tags: string[][] }) => e.tags[0]![1]!, small = [...deep.filter((e) => /^(food|art) /.test(title(e))), ...who, ...Array.from({ length: 20 }, (_, i) => ships(i % 12, i))];
      localStorage.clear(); vi.setSystemTime((NOW + 2000) * 1000); vi.spyOn(Math, 'random').mockReturnValue(0.4);
      localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true, unsaid: true } }));
      server(false);
      await start({ [PLEB]: { after: 10, events: [...small, look(0), look(1)] } });
      await pass(20_000); for (let i = 0; i < 8; i++) app.visit().more(); await pass(1000);
      const pool = app.visit().pool(), mine = [pool.find((p) => p.title === 'Look 1')!, pool.find((p) => p.title === 'Look 0')!, ...pool.filter((p) => !p.title.startsWith('Look')).slice(0, 4)];
      app.visit().offer({ id: 'suggested', label: 'Suggested for you', products: mine }); await pass(300);
      const key = `no-30402:${pks[0]}:look 0`, no = document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
      no.focus(); flush();
      const cells = row('Suggested for you')!.cards;
      expect(cells.slice(0, 2)).toEqual(['Look 1', 'Look 0']);
      // Its options say France only: it no longer fits, but its cell stays, in its place, and so does the focus.
      app.place.learn(options); await pass(1000);
      expect(document.activeElement).toBe(no);
      expect(no.isConnected).toBe(true);
      expect(row('Suggested for you')!.cards).toEqual(cells.filter((t) => t !== 'Look 1'));
    });

    it('tells no other row, nor the next visit, what was seen withdrawn in a row about the viewer', { timeout: 90_000 }, async () => {
      const keys = [new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)], pks = keys.map((k) => getPublicKey(k));
      const look = (i: number, v: number, more: string[][] = []) => signed(keys[i]!, 30402, [['d', `look ${i}`], ['title', `Look ${i}`], ['price', '20', 'GBP'], ['t', 'art'], ['image', `https://look-${i}.example/${v}.jpg`], ['shipping_option', `30406:${pks[i]}:fr`], ...more], '', NOW + 9000 + v);
      const options = pks.map((pk) => ({ coord: `30406:${pk}:fr`, pubkey: pk, d: 'fr', title: 'Post', price: { amount: 2, currency: 'GBP' }, from: '', countries: ['FR'], service: 'standard', duration: '', place: '' }));
      const title = (e: { tags: string[][] }) => e.tags[0]![1]!, small = [...deep.filter((e) => /^(food|art) /.test(title(e))), ...who, ...Array.from({ length: 20 }, (_, i) => ships(i % 12, i))];
      const pictures = () => JSON.stringify(rows().filter((r) => !/^(Recently viewed|Suggested for you)$/.test(r.label)).map((r) => [r.label, [...r.el.querySelectorAll('img')].map((i) => i.getAttribute('src'))]));
      async function run(first: number) {
        const by: Record<string, string[]> = {}, sent = [...small, look(0, 0), look(1, 0)];
        const relays = () => Object.fromEntries([PLEB, CONDUIT, GENERAL, 'nos.lol', 'relay.damus.io', 'relay.primal.net'].map((name) => [name, { after: ((f: object) => { (by[name] ??= []).push(JSON.stringify(f)); return 10; }) as never, events: name === PLEB ? sent : [] }]));
        localStorage.clear(); vi.setSystemTime((NOW + 2000) * 1000); vi.spyOn(Math, 'random').mockReturnValue(0.4);
        localStorage.setItem('sofa-market:delivery', JSON.stringify({ country: 'GB', filters: { to: true, unsaid: true } }));
        remembered({ on: true, looks: looked([look(first, 0), look(1 - first, 0), ...from('food').slice(0, 3)]), refused: [] });
        server(false);
        await start(relays());
        await pass(20_000); for (let i = 0; i < 8; i++) app.visit().more(); await pass(1000);
        const read = async () => { const got = app.catalog.byShops(pks); await pass(1500); await got; await pass(1000); };
        // The first card of Recently viewed has the focus: Look 0 for one, Look 1 for the other.
        document.querySelector<HTMLElement>('.shelf[aria-label="Recently viewed"] .card')!.focus(); flush();
        app.place.learn(options); await pass(1000);
        sent.push(look(0, 1), look(1, 1)); await read();
        // Both shops close, and open again; then the filters change, and change back, and the pictures too.
        sent.push(...[0, 1].map((i) => signed(keys[i]!, 30402, [...look(i, 1).tags, ['status', 'closed']], '', NOW + 9002))); await read();
        sent.push(look(0, 3), look(1, 3)); await read();
        app.place.learn(options.map((o) => ({ ...o, countries: ['GB'] }))); await pass(200);
        app.setFilters({ unsaid: false }); await pass(5000);
        document.querySelector<HTMLElement>('[data-key="filter-to"]')!.focus();
        app.place.learn(options); await pass(600);
        sent.push(look(0, 4), look(1, 4)); await read();
        const now = pictures(), kept = (JSON.parse(localStorage.getItem('sofa-market:last-visit')!) as { products: { title: string }[] }).products.filter((p) => p.title.startsWith('Look')).map((p) => p.title);
        // The next visit, from the shelf this one kept, with the viewing history gone.
        const clock = (NOW + 2000) * 1000;
        localStorage.setItem('sofa-market:last-visit', JSON.stringify({ ...JSON.parse(localStorage.getItem('sofa-market:last-visit')!), at: clock - 60_000 }));
        localStorage.removeItem('sofa-market:looked-at');
        localStorage.removeItem('fake-idb:sofa-market:kv:looked-at'); // where it was moved to, too: none at all
        vi.setSystemTime(clock);
        for (const k of Object.keys(by)) delete by[k];
        // Its relay doesn't send the two first, so whatever the shelf kept of them is asked about by address.
        sent.splice(0, sent.length, ...small);
        await start(relays()); await pass(20_000);
        expect(app.looks.looks).toEqual([]);
        return { now, next: pictures(), by: JSON.stringify(by), kept };
      }
      const a = await run(0), b = await run(1);
      // The next visit checks, by address, what the shelf kept of the two: the same for both.
      expect(a.kept).toEqual(['Look 0', 'Look 1']);
      expect(Object.values(JSON.parse(a.by) as Record<string, string[]>).flat().filter((f) => f.includes('"#a":[') && f.includes(pks[0]!)).length).toBeGreaterThan(0);
      expect(b).toEqual(a);
    });

    it('with a shop whose one listing says Bristol, looked at or not, this visit and the next', { timeout: 120_000 }, async () => {
      // 85 listings from one shop, all with the same option, which doesn't say where they're sent from; only the oldest says where it is.
      // The shop is the one in the spotlight, whose listings are asked for, unless what was looked at changes that.
      const { newSeed } = await import('../src/lib/market/visit.svelte'), { shuffled } = await import('../src/lib/market/rows');
      vi.setSystemTime(NOW * 1000 + 2_000_000); vi.spyOn(Math, 'random').mockReturnValue(0.4);
      const seed = newSeed(), others = [...new Set(events.map((e) => e.pubkey))];
      let key = generateSecretKey();
      while (shuffled([...others, getPublicKey(key)], `${seed}\nspotlight`, (k) => k)[0] !== getPublicKey(key)) key = generateSecretKey();
      const post = `30406:${getPublicKey(key)}:post`, spotlight = `{"kinds":[30402],"authors":["${getPublicKey(key)}"]`;
      const bristol = Array.from({ length: 85 }, (_, i) => signed(key, 30402, [['d', `Bristol ${i}`], ['title', `Bristol ${i}`], ['price', '12', 'GBP'], ['t', 'food'], ['image', `https://bristol.example/${i}.jpg`], ['shipping_option', post], ...(i === 84 ? [['location', 'Bristol']] : [])], '', NOW + 7000 - i));
      const option = signed(key, 30406, [['d', 'post'], ['title', 'Post'], ['price', '5', 'GBP'], ['service', 'standard'], ['country', 'FR']], '', NOW);
      const opts = { extra: [...bristol, option], filter: 'filter-from' };
      const { after: shelf } = await visit([], '', 0, opts);
      expect(app.visit().seed).toBe(seed);
      const runs = { none: [] as object[], other: looked(from('art')), it: looked([bristol[84]!, ...from('art').slice(1)]) };
      const seen: Record<string, { by: Record<string, string[]>; next: Record<string, string[]>; viewed?: string[] }> = {};
      for (const [name, looks] of Object.entries(runs)) {
        // The next visit's relay doesn't send the shop's listings first: so they are asked about, by address and by id, from the shelf.
        const now = await visit(looks, shelf, 8, opts), next = await visit([], now.after, 0, { ...opts, held: bristol });
        seen[name] = { by: now.by, next: next.by, viewed: now.rows.find((r) => r.label === 'Recently viewed')?.cards };
      }
      // It is on screen, the listing that says Bristol, for the one who looked at it.
      expect(seen.it!.viewed).toContain('Bristol 84');
      expect(Object.values(seen.none!.by).flat().some((f) => f.startsWith(spotlight))).toBe(true);
      const shelfAsks = (by: Record<string, string[]>, tag: string) => by[PLEB]!.filter((f) => f.includes(`"${tag}":[`)).map((f) => (JSON.parse(f) as Record<string, string[]>)[tag]!);
      const addresses = shelfAsks(seen.none!.next, '#a').flat(), ids = shelfAsks(seen.none!.next, '#e').flat();
      expect(addresses.filter((a) => a.includes(getPublicKey(key))).length).toBeGreaterThan(5);
      expect(ids.filter((id) => bristol.some((e) => e.id === id)).length).toBeGreaterThan(5);
      for (const name of ['other', 'it']) for (const r of Object.keys(seen.none!.by)) {
        expect({ name, r, now: seen[name]!.by[r] }).toEqual({ name, r, now: seen.none!.by[r] });
        expect({ name, r, next: seen[name]!.next[r] }).toEqual({ name, r, next: seen.none!.next[r] });
      }
    });
  });

  it('"Recently viewed" shows the latest first, and no pictures at all', async () => {
    server(false);
    const own = item('food 0', 0, NOW + 1, [['t', 'food']]), mine = signed(shops[0]!, 30402, own.tags.map((t) => (t[0] === 'image' ? ['image', 'https://shop-zero.example/a.jpg'] : t)), '', NOW + 2);
    await start({ [PLEB]: { after: 10, events: [...events, mine] } });
    await pass(9000);
    for (const i of [0, 1, 2, 3, 4]) await look(`food ${i}`, i, 4000);
    await pass(6000);
    await start({ [PLEB]: { after: 10, events: [...events, mine] } });
    await pass(9000);
    for (let i = 0; i < 8; i++) { app.visit().more(); await pass(300); }
    const viewed = row('Recently viewed')!;
    expect(viewed.cards).toEqual(['food 4', 'food 3', 'food 2', 'food 1', 'food 0']);
    expect(viewed.all).toBe(false); // there is no more of it
    // No picture, whatever its address, even one another row shows: the shop's initial instead.
    expect(viewed.el.querySelectorAll('img')).toHaveLength(0);
    expect([...viewed.el.querySelectorAll('.card .ph')].map((p) => p.textContent!.length)).toEqual([1, 1, 1, 1, 1]);
    const suggested = row('Suggested for you');
    if (suggested) expect(suggested.el.querySelectorAll('img')).toHaveLength(0);
  });

  it('builds the empty rows about the viewer as the full ones are built, and filling one doesn’t look again for more', async () => {
    server(false);
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    // Elements and classes down to each line of text: the same rules then give the same heights.
    const shape = (el: Element): string => `${el.tagName}.${[...el.classList].filter((c) => !/^svelte-|^(blank|no|gone|long)$/.test(c)).sort().join('.')}`;
    const card = (el: Element) => [shape(el), ...[...el.children].map(shape), ...[...el.querySelector('.meta')!.children].map(shape)].join(' ');
    const cell = (el: Element) => [...el.children].map((c) => (c.classList.contains('card') ? card(c) : shape(c))).join(' | ');
    const viewed = row('Recently viewed')!, suggested = row('Suggested for you')!;
    expect([viewed.cards, suggested.cards]).toEqual([[], []]);
    const full = row('Just listed')!.el.querySelector('.card')!;
    expect([...viewed.el.querySelectorAll('.card')].map(card)).toEqual(Array(5).fill(card(full)));
    expect(viewed.el.querySelectorAll('[data-focusable]')).toHaveLength(0);
    const empty = cell(suggested.el.querySelector('.cell')!);
    // Filled: the same, and Home's watch for the bottom of the page isn't set up again.
    expect(app.visit().complete).toBe(false);
    let made = 0;
    const was = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class { constructor() { made++; } observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
    app.visit().offer({ id: 'suggested', label: 'Suggested for you', products: app.visit().pool().slice(0, 6) }); await pass(300);
    globalThis.IntersectionObserver = was;
    expect(row('Suggested for you')!.cards.length).toBeGreaterThanOrEqual(5);
    expect(cell(row('Suggested for you')!.el.querySelector('.cell')!)).toBe(empty);
    expect(made).toBe(0);
  });

  it('drawing the rows about the viewer writes nothing anywhere, and asks nothing of anyone', async () => {
    server(false);
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [0, 1, 2, 3, 4]) await look(`food ${i}`, i, 4000);
    await pass(6000);
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    app.visit().offer({ id: 'suggested', label: 'Suggested for you', products: app.visit().pool().slice(0, 6) });
    for (let i = 0; i < 8; i++) { app.visit().more(); await pass(300); }
    await pass(30_000);
    const personal = app.visit().rows.filter((r) => r.personal);
    expect(personal.map((r) => [r.id, r.cards.length >= 5])).toEqual([['viewed', true], ['suggested', true]]);
    app.place.set({ to: true, from: true, unsaid: true }); await pass(300);
    const { mount, unmount, flushSync } = await import('svelte');
    const { default: ProductRow } = await import('../src/components/ProductRow.svelte');
    const { Bounded } = await import('../src/lib/bounded');
    // Drawn off the page: jsdom's own upkeep for what is on it would count as a timer.
    const host = document.createElement('div');
    const writes = vi.spyOn(Bounded.prototype, 'set'), stored = vi.spyOn(Storage.prototype, 'setItem'), sent = vi.spyOn(FakeSocket.prototype, 'send'), timers = vi.getTimerCount();
    // Listings this visit hasn't read, that say where they are, as one remembered from the last visit would be.
    const drawn = personal.map((r) => mount(ProductRow, { target: host, props: { row: { ...r, cards: r.cards.map((p) => ({ ...p, address: `${p.address} then`, where: 'Bristol' })) } } }));
    flushSync();
    expect(host.querySelectorAll('.card').length).toBeGreaterThanOrEqual(10);
    expect(host.textContent).toMatch(/Delivers to UK|Delivery not stated|Shop/); // the labels were worked out
    expect({ cache: writes.mock.calls.length, stored: stored.mock.calls.length, sent: sent.mock.calls.length, timers: vi.getTimerCount() - timers }).toEqual({ cache: 0, stored: 0, sent: 0, timers: 0 });
    drawn.forEach((c) => void unmount(c));
    writes.mockRestore(); stored.mockRestore(); sent.mockRestore();
  });

  it('stop being worked out when Home is left, and carry on from there', async () => {
    const signals: AbortSignal[] = [];
    server();
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (url !== '/api/vectors') return answer(url, init);
      signals.push(init!.signal!);
      return signals.length > 1 ? answer(url, init) : new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason as Error)));
    });
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3]) await look(`food ${i}`, i, 5000);
    await pass(3000);
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    app.router.push({ name: 'settings' }); await pass(20_000);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
    await goBack(); await pass(3000);
    suggested(); await pass(300);
    expect(suggested()).toBeDefined();
  });

  it('can be switched off and cleared in Settings, at once', async () => {
    server();
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3]) await look(`food ${i}`, i, 5000);
    expect(app.looks.looks).toHaveLength(3);
    // Kept in IndexedDB (here, the tests' stand-in for it), never in localStorage with the rest.
    await pass(10);
    expect(localStorage.getItem('fake-idb:sofa-market:kv:looked-at')).toMatch(/food 3/);
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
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
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
    expect(localStorage.getItem('fake-idb:sofa-market:kv:looked-at') ?? '').not.toMatch(/food/);
    expect(app.toasts.map((t) => t.text)).toContain('Viewing history cleared.');
    expect(localStorage.getItem('sofa-market:last-visit')).toBeNull(); // until the next read makes a new one
    expect(forgotten).toBe(1);
    app.router.tabTo({ name: 'home' }); await pass(9000);
    expect(suggested()).toBeUndefined();
  });

  /** Things looked at (three, unless said), as kept on this TV. */
  const three = (on = true, n = 3) => ({ on, refused: [], looks: Array.from({ length: n }, (_, k) => k + 1).map((i) => { const e = events.find((x) => x.tags[0]![1] === `food ${i}`)!; return { address: `30402:${e.pubkey}:food ${i}`, id: e.id, title: `food ${i}`, text: `food ${i}. Food & Drink`, at: Date.now() - i * 1000, how: 2 }; }) });
  const idb = () => indexedDB as unknown as { delay: number };
  afterEach(() => { idb().delay = 0; (indexedDB as unknown as { fail: boolean }).fail = false; });

  it('aren’t worked out before it is known whether they are wanted, nor once Home is left', async () => {
    // Saved as off, and slow to read: nothing is worked out meanwhile, nor after.
    remembered(three(false)); idb().delay = 800; server();
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000); suggested(); await pass(5000);
    expect([asked, suggested()]).toEqual([0, undefined]);
    // On, and slow to read; Home is left before it comes: nothing until Home is back.
    remembered(three()); server();
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(9000);
    expect(asked).toBe(0);
    app.router.tabTo({ name: 'home' }); await pass(9000); suggested(); await pass(5000);
    expect(asked).toBeGreaterThan(0);
  });

  it('fills “Recently viewed” on coming back to Home when what was looked at came while away', async () => {
    remembered(three(true, 5)); idb().delay = 800; server();
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(3000);
    app.router.tabTo({ name: 'home' }); await pass(3000);
    expect(row('Recently viewed')!.cards).toEqual(['food 1', 'food 2', 'food 3', 'food 4', 'food 5']);
  });

  it('are never worked out on a list, even one opened before Home ever showed', async () => {
    remembered(three()); idb().delay = 800; server();
    await start({ [PLEB]: { after: 10, events } }, '/?q=food');
    expect(app.router.current.screen.name).toBe('search');
    app.router.push({ name: 'list', id: 'food' }); await pass(9000);
    expect(asked).toBe(0);
    app.router.tabTo({ name: 'home' }); await pass(9000); suggested(); await pass(5000);
    expect(asked).toBeGreaterThan(0);
  });

  it('says when a change in Settings couldn’t be saved, keeps it once it can be, and a later Clear that works says so', async () => {
    const fake = indexedDB as unknown as { fail: boolean };
    const kept = () => JSON.parse(localStorage.getItem('fake-idb:sofa-market:kv:looked-at') ?? 'null') as { on: boolean } | null;
    const button = () => document.querySelector<HTMLButtonElement>('[data-key="suggestions"]')!;
    remembered(three()); server();
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(2000);
    fake.fail = true;
    button().click(); await pass(300);
    expect(app.toasts.map((t) => t.text)).toEqual(['Couldn’t save this; it lasts for this session only.']);
    expect(button().textContent).toBe('Suggestions: off (this session only)');
    expect(kept()!.on).toBe(true);
    // Storage works again: the next change is kept, and so is the setting itself.
    fake.fail = false;
    button().click(); await pass(300); button().click(); await pass(300);
    expect(button().textContent).toBe('Suggestions: off');
    expect(kept()!.on).toBe(false);
    // A failed write, then storage back: Clear says it is cleared, as it is.
    fake.fail = true; button().click(); await pass(300); fake.fail = false;
    app.toasts = [];
    click('clear-looks'); await pass(300);
    [...document.querySelector('[role="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent === 'Clear it')!.click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect(app.toasts.map((t) => t.text)).toEqual(['Viewing history cleared.']);
    expect(kept()).toBeNull();
    // After a restart, off stays off.
    remembered({ on: false, looks: [], refused: [] }); fake.fail = true;
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(2000);
    button().click(); await pass(300);
    fake.fail = false;
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(2000);
    expect(button().textContent).toBe('Suggestions: off');
  });

  it('stops saying a change is for this session only once a later write of any kind is kept', async () => {
    const fake = indexedDB as unknown as { fail: boolean };
    const kept = () => JSON.parse(localStorage.getItem('fake-idb:sofa-market:kv:looked-at') ?? 'null') as { on: boolean } | null;
    const button = () => document.querySelector<HTMLButtonElement>('[data-key="suggestions"]')!;
    remembered(three(false)); server();
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(2000);
    fake.fail = true;
    button().click(); await pass(300);
    expect([button().textContent, kept()!.on]).toEqual(['Suggestions: on (this session only)', false]);
    // Storage works again, and the next thing looked at is kept, with the setting.
    fake.fail = false;
    app.looked(app.visit().rows[0]!.cards[0]!, 5000); await pass(300);
    expect([button().textContent, kept()!.on, document.querySelector('.warn')]).toEqual(['Suggestions: on', true, null]);
  });

  it('can’t be switched or cleared in Settings until it is known what is kept, and says when it is for this session only', async () => {
    remembered(three()); idb().delay = 800; server();
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(100);
    const button = (key: string) => document.querySelector<HTMLButtonElement>(`[data-key="${key}"]`)!;
    expect([button('suggestions').disabled, button('clear-looks').disabled, button('clear-looks').textContent]).toEqual([true, true, 'Loading…']);
    await pass(1000);
    expect([button('suggestions').disabled, button('suggestions').textContent]).toEqual([false, 'Suggestions: on']);
    // A store that doesn't answer: for this session only, and nothing is cleared from it.
    idb().delay = 60_000;
    await start({ [PLEB]: { after: 10, events } });
    app.router.tabTo({ name: 'settings' }); await pass(2000);
    expect(button('suggestions').textContent).toBe('Suggestions: on (this session only)');
    expect(document.querySelector('.warn')!.textContent).toMatch(/lasts for this session only/);
    click('clear-looks'); await pass(300);
    [...document.querySelector('[role="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent === 'Clear it')!.click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect(app.toasts.map((t) => t.text)).toEqual(['This TV’s storage isn’t available right now, so nothing was cleared from it.']);
    expect(localStorage.getItem('fake-idb:sofa-market:kv:looked-at')).toMatch(/food 3/);
  });

  it('says so when what was looked at couldn’t be cleared from this TV’s storage', async () => {
    server();
    await start({ [PLEB]: { after: 10, events } });
    await pass(9000);
    for (const i of [1, 2, 3]) await look(`food ${i}`, i, 5000);
    (indexedDB as unknown as { fail: boolean }).fail = true;
    try {
      app.router.tabTo({ name: 'settings' }); await pass(300);
      click('clear-looks'); await pass(300);
      [...document.querySelector('[role="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent === 'Clear it')!.click();
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      await pass(300);
      expect(app.toasts.map((t) => t.text)).toEqual(['Viewing history couldn’t be cleared from this TV’s storage. Try again.']);
      expect(localStorage.getItem('fake-idb:sofa-market:kv:looked-at')).toMatch(/food 3/); // still there
    } finally { (indexedDB as unknown as { fail: boolean }).fail = false; }
  });
});
