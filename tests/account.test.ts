// @vitest-environment jsdom
/** Who is signed in: the menu's account item, the Account page, and their own Nostr profile. */
import { npubEncode } from 'nostr-tools/nip19';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { accountName, localAccountStore, MAX_ACCOUNTS, parseAccount, shortNpub } from '../src/lib/market/account';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const me = generateSecretKey(), ME = getPublicKey(me);
const profile = (meta: Record<string, unknown>, at = 1_765_000_000) => signed(me, 0, [], JSON.stringify(meta), at);
/** A phone signer's session as pairing leaves it (here, with ordering off, only who it is counts). */
const session = { clientSecret: 'a'.repeat(64), userPubkey: ME, bunker: { pubkey: 'c'.repeat(64), relays: ['wss://signer.example'], secret: null } };
const PLEB = 'relay.plebeian.market';

describe('the profile of whoever is signed in', () => {
  it('is called by display name, else name, else a short npub', () => {
    expect(accountName(ME, parseAccount(profile({ display_name: 'Ben W', name: 'ben' })))).toBe('Ben W');
    expect(accountName(ME, parseAccount(profile({ name: 'ben' })))).toBe('ben');
    expect(accountName(ME, parseAccount(profile({ display_name: '  ', about: 'hi' })))).toBe(shortNpub(ME));
    expect(accountName(ME, null)).toBe(shortNpub(ME));
    expect(shortNpub(ME)).toMatch(/^npub1.{5}….{6}$/);
  });

  it('takes a picture only from a public https address, and a well-formed nip05', () => {
    const a = (meta: Record<string, unknown>) => parseAccount(profile(meta))!;
    expect(a({ picture: 'https://pics.example/me.jpg' }).picture).toBe('https://pics.example/me.jpg');
    for (const bad of ['http://pics.example/me.jpg', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://192.168.1.2/me.jpg', 'https://localhost/me.jpg']) expect(a({ picture: bad }).picture, bad).toBe('');
    expect(a({ nip05: 'ben@example.com' }).nip05).toBe('ben@example.com');
    expect(a({ nip05: '_@example.com' }).nip05).toBe('example.com');
    expect(a({ nip05: 'not an address' }).nip05).toBe('');
    expect(parseAccount(signed(me, 0, [], 'not json'))).toBeNull();
  });

  it('is kept on this TV for a few keys at most, and read back through the same rules', () => {
    localStorage.clear();
    const store = localAccountStore(), keys = Array.from({ length: MAX_ACCOUNTS + 2 }, () => getPublicKey(generateSecretKey()));
    keys.forEach((k, i) => { vi.setSystemTime(1_000_000 + i); store.save(k, { displayName: `n${i}`, name: '', picture: '', nip05: '', about: '', at: i }); });
    vi.useRealTimers();
    expect(keys.map((k) => store.load(k)?.displayName ?? null)).toEqual([null, null, 'n2', 'n3', 'n4', 'n5']);
    localStorage.setItem('sofa-market:accounts', JSON.stringify({ [ME]: { displayName: 'x', picture: 'http://evil.example/a.jpg', at: 1 } }));
    expect(localAccountStore().load(ME)).toMatchObject({ displayName: 'x', picture: '' });
  });
});

describe('the menu’s account item and the Account page', () => {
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
  const item = () => document.querySelector<HTMLElement>('[data-key="tab-account"]')!;
  const at = () => (document.activeElement as HTMLElement | null)?.dataset.key;
  const press = (key: string) => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); flush(); };
  /** A relay with my profile, noting what it is asked for my key. */
  const mine = (events = [profile({ display_name: 'Ben W', name: 'ben', picture: 'https://pics.example/me.jpg', nip05: 'ben@example.com', about: 'Makes things.' })]): FakeRelay =>
    ({ events, after: ((f: Filter) => { if (f.authors?.includes(ME) && f.kinds?.includes(0)) asked.push(f); return 10; }) as never });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    localStorage.clear(); asked = [];
    Element.prototype.scrollTo ??= () => {};
    globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
    Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
  });
  afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('signed out, says Sign in at the foot of the menu, is never focused by itself, and opens pairing', async () => {
    await start({ [PLEB]: mine() });
    const items = [...document.querySelectorAll<HTMLElement>('nav [data-focusable]')];
    expect(items.at(-1)).toBe(item());
    expect(item().textContent!.trim()).toBe('Sign in');
    expect(at()).not.toBe('tab-account');
    expect(asked).toEqual([]); // no one's profile is asked for
    const open = vi.spyOn(app.router, 'openDialog').mockImplementation(() => {}); // not really paired
    item().click(); flush();
    expect(open).toHaveBeenCalledWith({ kind: 'pair' });
  });

  it('signed in, shows their display name and picture, or their initial when the picture won’t load', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    expect(item().querySelector('.who')!.textContent).toBe('Ben W');
    const img = item().querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://pics.example/me.jpg');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    img.dispatchEvent(new Event('error')); flush();
    expect(item().querySelector('img')).toBeNull();
    expect(item().querySelector('.avatar')!.textContent).toBe('B');
    expect(at()).not.toBe('tab-account');
  });

  it('asks only for its own profile, once a session, and shows the kept one at once next time', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    expect(asked.length).toBe(1);
    expect(asked[0]).toMatchObject({ kinds: [0], authors: [ME] });
    item().click(); await pass(500);
    app.router.tabTo({ name: 'home' }); await pass(500);
    item().click(); await pass(500);
    expect(asked.length).toBe(1);
    // Next time, with the relay saying nothing: the kept name and picture, at once.
    await start({ [PLEB]: { events: [], after: 'silent' } });
    expect(item().querySelector('.who')!.textContent).toBe('Ben W');
    // A newer profile replaces it; an older one doesn't.
    await start({ [PLEB]: mine([profile({ name: 'older' }, 1_700_000_000)]) });
    expect(item().querySelector('.who')!.textContent).toBe('Ben W');
    await start({ [PLEB]: mine([profile({ name: 'newer' }, 1_766_000_000)]) });
    expect(item().querySelector('.who')!.textContent).toBe('newer');
  });

  it('with no profile, goes by a short npub and its initial', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine([]) });
    expect(item().querySelector('.who')!.textContent).toBe(shortNpub(ME));
    expect(item().querySelector('img')).toBeNull();
    expect(item().querySelector('.avatar')!.textContent).toBe('n'); // shown in capitals
  });

  it('opens the Account page: name, npub, nip05 and about, a QR for the phone, and Back', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    item().click(); await pass(300);
    expect(app.router.current.screen.name).toBe('account');
    const page = document.querySelector('.content')!;
    expect(page.querySelector('h1')!.textContent).toBe('Ben W');
    expect(page.textContent).toContain(shortNpub(ME));
    expect(page.textContent).toContain(npubEncode(ME));
    expect(page.textContent).toContain('ben@example.com');
    expect(page.textContent).toContain('Makes things.');
    expect(page.querySelector('svg[aria-label="QR code"]')).toBeNull();
    const qr = page.querySelector<HTMLElement>('[data-key="account-qr"]')!;
    expect(qr.textContent).toBe('Show my profile on my phone');
    qr.click(); flush();
    expect(page.querySelector('svg[aria-label="QR code"]')).not.toBeNull();
    const back = vi.spyOn(history, 'back');
    page.querySelector<HTMLElement>('[data-key="account-back"]')!.click(); flush();
    expect(back).toHaveBeenCalledOnce();
  });

  it('signs out only once that is confirmed', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    item().click(); await pass(300);
    const signOut = () => { document.querySelector<HTMLElement>('[data-key="account-sign-out"]')!.click(); flush(); };
    const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, .dialog button')].find((b) => b.textContent === label)!;
    signOut(); await pass(100);
    expect(document.body.textContent).toContain('Sign out?');
    expect(document.activeElement).toBe(dialogButton('Cancel')); // a stray OK doesn't sign out
    dialogButton('Cancel').click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect(app.userPubkey).toBe(ME);
    signOut(); await pass(100);
    dialogButton('Sign out').click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect(app.userPubkey).toBe('');
    expect(localStorage.getItem('sofa-market:signer')).toBeNull();
    expect(item().textContent!.trim()).toBe('Sign in');
    expect(app.router.current.screen.name).toBe('home');
  });

  it('is reached with Up and Down along the menu, and Down from it goes into the page', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    app.router.tabTo({ name: 'settings' }); await pass(300);
    // A layout: the menu down the left, the account item at its foot; the page to the right.
    document.querySelectorAll<HTMLElement>('nav [data-focusable]').forEach((t, i, all) => { const top = i === all.length - 1 ? 900 : 100 + i * 80; t.getBoundingClientRect = () => ({ left: 0, right: 300, top, bottom: top + 70, width: 300, height: 70 }) as DOMRect; });
    document.querySelectorAll<HTMLElement>('.content [data-focusable]').forEach((b, i) => { b.getBoundingClientRect = () => ({ left: 400, right: 700, top: 100 + i * 100, bottom: 170 + i * 100, width: 300, height: 70 }) as DOMRect; });
    document.querySelector<HTMLElement>('.content')!.getBoundingClientRect = () => ({ left: 350, right: 9000, top: 0, bottom: 9000 }) as DOMRect;
    document.querySelector<HTMLElement>('[data-key="tab-settings"]')!.focus();
    press('ArrowDown');
    expect(at()).toBe('tab-account');
    press('ArrowUp');
    expect(at()).toBe('tab-settings');
    press('ArrowDown'); press('ArrowDown');
    expect(document.querySelector('.content')!.contains(document.activeElement)).toBe(true);
  });

  it('Settings has the same sign-in, and points to the Account page once signed in', async () => {
    await start({ [PLEB]: mine() });
    app.router.tabTo({ name: 'settings' }); await pass(300);
    const open = vi.spyOn(app.router, 'openDialog').mockImplementation(() => {});
    document.querySelector<HTMLElement>('[data-key="settings-sign-in"]')!.click(); flush();
    expect(open).toHaveBeenCalledWith({ kind: 'pair' });
    open.mockRestore();
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    app.router.tabTo({ name: 'settings' }); await pass(300);
    expect(document.querySelector('.content')!.textContent).toContain('Signed in as Ben W');
    expect(document.querySelector('.content')!.textContent).not.toMatch(/Sign out/);
    document.querySelector<HTMLElement>('[data-key="settings-account"]')!.click(); await pass(300);
    expect(app.router.current.screen.name).toBe('account');
  });
});
