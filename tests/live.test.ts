// @vitest-environment jsdom
/** The real app, mounted, with relays that answer at different times. */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import type { Screen } from '../src/lib/nav/router.svelte';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const shops = Array.from({ length: 4 }, () => generateSecretKey());
const item = (title: string, shop = 0, at = NOW, extra: string[][] = []) => signed(shops[shop]!, 30402, [['d', title], ['title', title], ['price', '100', 'SATS'], ['image', 'https://img.example/a.jpg'], ['t', 'kitchen'], ...extra], '', at);
const testItem = signed(shops[3]!, 30402, [['d', 't'], ['title', 'Test product'], ['price', '1', 'SATS'], ['t', 'kitchen']], '', NOW + 5);
const addressOf = (title: string, shop = 0) => `30402:${getPublicKey(shops[shop]!)}:${title}`;

const PLEB = 'relay.plebeian.market', CONDUIT = 'relay.conduit.market', GENERAL = 'relay.ditto.pub';
let stop: (() => void) | undefined, app: AppState, flush: () => void;

async function start(relays: Record<string, FakeRelay>, screen?: Screen) {
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays(relays);
  history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  const { default: App } = await import('../src/App.svelte');
  app.start();
  if (screen) app.router.stack = [{ screen }];
  const running = mount(App, { target: document.getElementById('app')! });
  void app.remember(); // alongside, as main.ts does
  stop = () => void unmount(running);
  (flush = () => flushSync())();
}
/** Runs the clock; the app, its relays and its timers all go by it. */
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
/** The browser's own history takes a real moment, which the pretend clock doesn't cover. */
const goBack = async () => { const from = app.router.current; app.router.back(); for (let i = 0; i < 200 && app.router.current === from; i++) await new Promise((r) => setImmediate(r)); await pass(500); };
const texts = (selector: string) => [...document.querySelectorAll(`.content ${selector}`)].map((e) => e.textContent!.trim());
const page = () => document.querySelector('.content')!.textContent!;
const nothing = /No listings found|No shops found|No categories yet|Nothing in this category|Nothing matched/;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  localStorage.clear();
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver ??= class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  // jsdom lays nothing out, and only what has a size can be focused.
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

const screens: [string, Screen, string][] = [
  ['Home', { name: 'home' }, '.card .title'],
  ['Shops', { name: 'shops' }, '.shop'],
  ['a category', { name: 'category', tag: 'kitchen' }, '.card .title'],
  ['Categories', { name: 'categories' }, '.words .cat .name'],
  ['Search', { name: 'search', query: 'mug' }, '.card .title'],
];

describe('listings that arrive late', () => {
  it.each(screens)('%s: a fast relay with only things we hide doesn’t make it look empty', async (_name, screen, cards) => {
    await start({ [GENERAL]: { after: 10, events: [testItem] }, [PLEB]: { after: 1200, events: [item('Coffee mug')] }, [CONDUIT]: { after: 20, events: [] } }, screen);
    for (let t = 0; t < 1150; t += 50) { await pass(50); expect(page(), `${t} ms`).not.toMatch(nothing); expect(texts(cards)).toHaveLength(0); }
    await pass(1200);
    expect(texts(cards)).toHaveLength(1);
    expect(page()).not.toMatch(/Test product/);
  });

  it.each(screens)('%s: keeps loading while one relay may still answer, then says there is nothing', async (_name, screen) => {
    await start({ [GENERAL]: { after: 10, events: [testItem] }, 'nos.lol': { after: 'silent', events: [] } }, screen);
    await pass(4000);
    expect(page()).not.toMatch(nothing);
    await pass(3000);
    expect(page()).toMatch(nothing);
  });

  it.each(screens.filter(([n]) => n !== 'Categories'))('%s: what is on screen stays put, with the focus; the rest goes after it', async (_name, screen) => {
    // The late ones are newer, so in a fresh list they would come first.
    await start({
      [GENERAL]: { after: 10, events: [item('Old mug', 0), item('Old mug two', 1, NOW - 5)] },
      [PLEB]: { after: 2500, events: [item('New mug', 2, NOW + 100), item('Old mug', 0)] },
    }, screen);
    await pass(1800);
    const before = [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank), .content .shop')];
    expect(before).toHaveLength(2);
    before[1]!.focus();
    const keys = before.map((e) => e.dataset.key), names = texts('.card .title');
    await pass(6000);
    const after = [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank), .content .shop')];
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2)).toEqual(before); // the very same elements, in the same places
    expect(after.slice(0, 2).map((e) => e.dataset.key)).toEqual(keys);
    expect(texts('.card .title').slice(0, names.length)).toEqual(names);
    expect(document.activeElement).toBe(before[1]);
  });

  it.each(screens.filter(([n]) => n !== 'Categories'))('%s: Back shows the same cards in the same places, less any taken down', async (_name, screen) => {
    const pleb: FakeRelay = { after: 2500, events: [item('New mug', 2, NOW + 100)] };
    await start({ [GENERAL]: { after: 10, events: [item('Old mug', 0), item('Old mug two', 1, NOW - 5)] }, [PLEB]: pleb }, screen);
    await pass(8000);
    const keys = () => [...document.querySelectorAll<HTMLElement>('.content .card:not(.blank), .content .shop')].map((e) => e.dataset.key!);
    const before = keys();
    expect(before).toHaveLength(3);
    document.querySelector<HTMLElement>(`[data-key="${before[2]}"]`)!.focus();
    app.router.push({ name: 'settings' });
    await pass(60_000);
    expect(keys()).toEqual([]);
    await goBack();
    expect(keys()).toEqual(before);
    expect((document.activeElement as HTMLElement).dataset.key).toBe(before[2]);

    app.router.push({ name: 'settings' });
    await pass(100);
    pleb.events.push(signed(shops[0]!, 5, [['a', addressOf('Old mug')]], '', NOW + 50));
    void app.catalog.check(addressOf('Old mug'));
    await pass(6000);
    await goBack();
    // Home's rows keep its place, marked; a plain list closes up.
    if (screen.name === 'home') { expect(keys()).toEqual(before); expect(texts('.card.gone .title')).toEqual(['Old mug']); } else expect(keys()).toEqual([before[1], before[2]]);
  });

  it('Categories: new ones go after those on screen', async () => {
    await start({ [GENERAL]: { after: 10, events: [item('Old mug')] }, [PLEB]: { after: 2500, events: [1, 2, 3].map((n) => item(`Tee ${n}`, 1, NOW, [['t', 'clothing']])) } }, { name: 'categories' });
    await pass(1800);
    expect(texts('.words .cat .name')).toEqual(['kitchen']);
    await pass(6000);
    expect(texts('.words .cat .name')).toEqual(['kitchen', 'clothing']);
  });

  it('Categories: a flood of new tags doesn’t push out one on screen', async () => {
    const flood = Array.from({ length: 30 }, (_, n) => item(`Thing ${n}`, 1, NOW, Array.from({ length: 40 }, (_x, i) => ['t', `a-${n}-${i}`])));
    await start({ [GENERAL]: { after: 10, events: [item('Old mug')] }, [PLEB]: { after: 2500, events: [...flood, ...flood.slice(0, 2)] } }, { name: 'categories' });
    await pass(1800);
    expect(texts('.words .cat .name')).toEqual(['kitchen']);
    await pass(6000);
    expect(texts('.words .cat .name')[0]).toBe('kitchen');
    expect(texts('.words .cat .name')).toHaveLength(120);
  });

});

describe('what is on screen stays', () => {
  it('a listing closed by a slower relay keeps its place, says so, and can’t be opened', async () => {
    await start({ [GENERAL]: { after: 10, events: [item('Bowl', 0), item('Cup', 1, NOW - 5)] }, [PLEB]: { after: 2500, events: [item('Bowl', 0, NOW + 10, [['status', 'closed']])] } }, { name: 'category', tag: 'kitchen' });
    await pass(1800);
    expect(page()).not.toMatch(/No longer listed/);
    await pass(6000);
    expect(texts('.card .title')).toEqual(['Bowl', 'Cup']);
    expect(texts('.card.gone .title')).toEqual(['Bowl']);
    document.querySelector<HTMLElement>('.card.gone')!.click();
    await pass(50);
    expect(app.router.current.screen.name).toBe('category');
  });

  it('Home: a newer version that isn’t fit for it shows only a plain notice, in the same place, focused or not', async () => {
    const worse = signed(shops[0]!, 30402, [['d', 'Pottery'], ['title', 'Explicit photos'], ['price', '100', 'SATS'], ['image', 'https://img.example/b.jpg'], ['t', 'kitchen']], '', NOW + 10);
    await start({ [GENERAL]: { after: 10, events: [item('Pottery'), item('Cup', 1, NOW - 5)] }, [PLEB]: { after: 2500, events: [worse] } });
    await pass(1800);
    const just = () => [...document.querySelectorAll('.content .shelf')].find((s) => s.getAttribute('aria-label') === 'Just listed')!;
    expect([...just().querySelectorAll('.card .title')].map((e) => e.textContent)).toEqual(['Pottery', 'Cup']);
    // With the remote: onto Cup, then Left onto Pottery, which is then replaced while it has the focus.
    [...just().querySelectorAll<HTMLElement>('[data-strip] > *')].forEach((c, i) => { c.getBoundingClientRect = () => ({ left: 400 + i * 250, right: 630 + i * 250, top: 200, bottom: 500 }) as DOMRect; });
    document.querySelector<HTMLElement>('.content')!.getBoundingClientRect = () => ({ left: 350, right: 9000, top: 0, bottom: 9000 }) as DOMRect;
    Object.defineProperty(document.querySelector('.content')!, 'clientHeight', { value: 9000 });
    just().querySelectorAll<HTMLElement>('.card')[1]!.focus();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    await pass(50);
    const on = document.activeElement as HTMLElement;
    expect(on.querySelector('.title')!.textContent).toBe('Pottery');
    await pass(6000);
    expect([...just().querySelectorAll('.card .title')].map((e) => e.textContent)).toEqual(['No longer shown here', 'Cup']);
    expect(page()).not.toMatch(/Explicit/);
    expect(just().querySelector('img[src*="b.jpg"]')).toBeNull();
    // The same button, still focused: OK on it opens nothing, and certainly not Cup.
    expect(document.activeElement).toBe(on);
    expect(on.isConnected).toBe(true);
    (document.activeElement as HTMLElement).click();
    await pass(50);
    expect(app.router.current.screen.name).toBe('home');
    expect(document.activeElement).toBe(on);
  });

  it('one found gone, and then back on sale, can be opened again', async () => {
    await start({ [GENERAL]: { after: 10, events: [item('Bowl')] } }, { name: 'category', tag: 'kitchen' });
    await pass(3000);
    const card = app.catalog.cached(addressOf('Bowl'))!;
    // A check earlier in the visit didn't find it; the relays have it again since.
    app.visit().gone = new Set([card.address]);
    expect(app.latest(card)).toEqual({ product: card, gone: false });
    const never = { ...card, address: addressOf('Cup') };
    app.visit().gone = new Set([never.address]);
    expect(app.latest(never).gone).toBe(true);
  });

  it('Shops: eighty shops on screen, and a late one doesn’t push any of them out', async () => {
    const many = Array.from({ length: 85 }, () => generateSecretKey());
    const by = (sk: Uint8Array, n: number) => Array.from({ length: n }, (_, i) => signed(sk, 30402, [['d', `x${i}`], ['title', `Thing ${i}`], ['price', '100', 'SATS']], '', NOW));
    await start({
      [GENERAL]: { after: 10, events: many.slice(0, 40).flatMap((sk) => by(sk, 1)) },
      [CONDUIT]: { after: 1500, events: many.slice(40, 80).flatMap((sk) => by(sk, 1)) },
      [PLEB]: { after: 3000, events: many.slice(80).flatMap((sk) => by(sk, 3)) },
    }, { name: 'shops' });
    const keys = () => [...document.querySelectorAll<HTMLElement>('.content .shop')].map((e) => e.dataset.key!);
    await pass(1400);
    const first = keys();
    expect(first).toHaveLength(40);
    await pass(8000);
    expect(keys().slice(0, 40)).toEqual(first);
    expect(keys().length).toBeLessThanOrEqual(80);
  });

  it('a grid that is already full keeps every card when yet another list comes in', async () => {
    const { LiveList, inOrder } = await import('../src/lib/market/live.svelte');
    const { listed } = await import('../src/lib/market/catalog');
    const { sampleProduct } = await import('./helpers/fakes');
    const of = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => sampleProduct({ address: `a${from + i}`, pubkey: `shop${String(from + i).padStart(3, '0')}` }));
    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const last = [...of(85, 86), ...of(85, 86).map((p) => ({ ...p, address: 'z' })), ...of(0, 80)];
    const live = new LiveList(), shown = () => inOrder(live, 'shops', (l) => { const n = new Map<string, number>(); for (const p of l) n.set(p.pubkey, (n.get(p.pubkey) ?? 0) + 1); return [...n].sort((a, b) => b[1] - a[1]); }, ([k]) => k, 40).map(([k]) => k);
    void live.read(async () => listed(of(0, 40), undefined, wait(100).then(() => listed(of(0, 80), undefined, wait(100).then(() => listed(last))))));
    await pass(10); expect(shown()).toHaveLength(40);
    await pass(100); const full = shown(); expect(full).toHaveLength(80);
    await pass(100); expect(shown()).toEqual(full);
  });

  it('Shops: a shop you follow outside the busiest still shows how many listings it has', async () => {
    const many = Array.from({ length: 45 }, () => generateSecretKey()), quiet = generateSecretKey(), meSk = generateSecretKey(), me = getPublicKey(meSk);
    localStorage.setItem('sofa-market:identity', me); localStorage.setItem('sofa-market:follows-on', me);
    const by = (sk: Uint8Array, n: number) => Array.from({ length: n }, (_, i) => signed(sk, 30402, [['d', `x${i}`], ['title', `Thing ${i}`], ['price', '100', 'SATS']], '', NOW));
    const face = signed(quiet, 0, [], JSON.stringify({ name: 'Quiet shop' }), NOW);
    await start({ [GENERAL]: { after: 10, events: [...many.flatMap((sk) => by(sk, 2)), ...by(quiet, 1), face, signed(meSk, 3, [['p', getPublicKey(quiet)]], '', NOW - 50)] } }, { name: 'shops' });
    await pass(9000);
    expect(texts('.shop')[0]).toMatch(/Quiet shop.*1 recent listing/s);
  });

  it('Categories: an untagged first listing doesn’t make it look empty', async () => {
    const untagged = signed(shops[0]!, 30402, [['d', 'lamp'], ['title', 'Lamp'], ['price', '100', 'SATS']], '', NOW);
    await start({ [GENERAL]: { after: 10, events: [untagged] }, [PLEB]: { after: 2500, events: [item('Lantern', 1, NOW, [['t', 'lighting']])] } }, { name: 'categories' });
    for (let t = 0; t < 2400; t += 200) { await pass(200); expect(page(), `${t} ms`).not.toMatch(nothing); }
    await pass(4000);
    expect(page()).toMatch(/lighting/);
  });
});

describe('the phone code', () => {
  const dialog = () => document.querySelector('[role=dialog], .dialog')?.textContent ?? '';
  const open = async () => {
    await pass(3000);
    void app.openOnPhone(app.catalog.cached(addressOf('Mug'))!);
    await pass(4100);
  };
  const isListing = (f: { kinds?: number[] }) => f.kinds?.includes(30402);

  it('has no warning when every marketplace answered about the listing and about deletions', async () => {
    await start({ [PLEB]: { after: 10, events: [item('Mug')] }, [CONDUIT]: { after: 300, events: [] }, 'nos.lol': { after: 'silent', events: [] } });
    await open();
    expect(dialog()).toMatch(/Mug/);
    expect(dialog()).not.toMatch(/couldn’t check/);
  });

  it('waits for a slow marketplace as long as it can, rather than warn', async () => {
    await start({ [PLEB]: { after: 10, events: [item('Mug')] }, [CONDUIT]: { after: (f) => (f.kinds?.includes(0) ? 10 : 3000), events: [] } });
    await open();
    expect(dialog()).toMatch(/Mug/);
    expect(dialog()).not.toMatch(/couldn’t check/);
  });

  it.each([
    ['a marketplace doesn’t answer about the listing', (f: { kinds?: number[]; '#d'?: string[] }) => (f['#d'] ? 'silent' : 10)],
    ['a marketplace doesn’t answer about deletions', (f: { kinds?: number[]; '#a'?: string[]; '#e'?: string[] }) => (f['#a'] || f['#e'] ? 'silent' : 10)],
    ['a marketplace answers after the deadline', (f: { '#d'?: string[] }) => (f['#d'] ? 4500 : 10)],
  ] as [string, FakeRelay['after']][])('warns when %s', async (_why, after) => {
    await start({ [PLEB]: { after: 10, events: [item('Mug')] }, [CONDUIT]: { after, events: [] } });
    await open();
    expect(dialog()).toMatch(/Mug/);
    expect(dialog()).toMatch(/couldn’t check whether this is still for sale/);
  });

  it('isn’t shown for a listing whose closed version comes from the slower marketplace', async () => {
    await start({ [PLEB]: { after: 10, events: [item('Mug')] }, [CONDUIT]: { after: (f) => (isListing(f) && !f['#d'] ? 'silent' : 1800), events: [item('Mug', 0, NOW + 10, [['status', 'closed']])] } });
    await open();
    expect(dialog()).toBe('');
    expect(document.body.textContent).toMatch(/taken this listing down/);
  });

  it('follows the listing: a fresh check on opening, a new code for a new version, a warning when a check fails', async () => {
    const d = 'Mug', pleb: FakeRelay = { after: 10, events: [item(d)] }, conduit: FakeRelay = { after: 20, events: [] };
    const codes: string[] = [];
    await start({ [PLEB]: pleb, [CONDUIT]: conduit });
    await pass(3000);
    app.router.push({ name: 'product', address: addressOf(d) });
    await pass(1500); // the page's own check is done
    const link = vi.spyOn(app, 'phoneLink').mockImplementation((p) => { codes.push(p.id); return { text: `nostr:${p.id}`, marketplace: null }; });
    const edited = item(d, 0, NOW + 20);
    pleb.events.push(edited);
    void app.openOnPhone(app.catalog.cached(addressOf(d))!);
    await pass(4100);
    expect(codes.at(-1)).toBe(edited.id);

    const again = item(d, 0, NOW + 30);
    pleb.events.push(again);
    await pass(21_000);
    expect(codes.at(-1)).toBe(again.id);
    expect(dialog()).not.toMatch(/couldn’t check/);

    conduit.after = 'silent';
    await pass(30_000);
    expect(dialog()).toMatch(/couldn’t check whether this is still for sale/);
    conduit.after = 20;
    await pass(30_000);
    expect(dialog()).not.toMatch(/couldn’t check/);
    link.mockRestore();
  });

  it('goes away if the shop takes the listing down while it is open', async () => {
    const pleb: FakeRelay = { after: 10, events: [item('Mug')] };
    await start({ [PLEB]: pleb });
    await open();
    expect(document.querySelector('[role=dialog] svg, .dialog svg, .qr')).not.toBeNull();
    pleb.events.push(signed(shops[0]!, 5, [['a', addressOf('Mug')]], '', NOW + 50));
    await pass(21_000);
    expect(dialog()).toMatch(/No longer for sale/);
    expect(document.querySelector('[role=dialog] svg, .dialog svg, .qr')).toBeNull();
    expect((document.activeElement as HTMLElement).textContent).toBe('Done');
  });
});
