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
  ['Categories', { name: 'categories' }, '.cat .name'],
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
    const before = [...document.querySelectorAll<HTMLElement>('.content [data-key^="p-"], .content .shop')];
    expect(before).toHaveLength(2);
    before[1]!.focus();
    const keys = before.map((e) => e.dataset.key), names = texts('.card .title');
    await pass(6000);
    const after = [...document.querySelectorAll<HTMLElement>('.content [data-key^="p-"], .content .shop')];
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
    const keys = () => [...document.querySelectorAll<HTMLElement>('.content [data-key^="p-"], .content .shop')].map((e) => e.dataset.key!);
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
    expect(keys()).toEqual([before[1], before[2]]);
  });

  it('Categories: new ones go after those on screen', async () => {
    await start({ [GENERAL]: { after: 10, events: [item('Old mug')] }, [PLEB]: { after: 2500, events: [1, 2, 3].map((n) => item(`Tee ${n}`, 1, NOW, [['t', 'clothing']])) } }, { name: 'categories' });
    await pass(1800);
    expect(texts('.cat .name')).toEqual(['kitchen']);
    await pass(6000);
    expect(texts('.cat .name')).toEqual(['kitchen', 'clothing']);
  });

  it('Home: nothing below the listings shows until they have stopped growing, so nothing is pushed down', async () => {
    await start({ [GENERAL]: { after: 10, events: [item('Old mug')] }, [PLEB]: { after: 2500, events: [item('New mug', 1)] } });
    await pass(1800);
    expect(texts('h2')).toEqual(['Just listed']);
    expect(page()).toMatch(/Looking for more/);
    await pass(6000);
    expect(texts('h2')).toEqual(['Just listed', 'Busy shops', 'Browse by category']);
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
