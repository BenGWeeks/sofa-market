// @vitest-environment jsdom
/**
 * Several accounts on one TV (ordering off): up to four, one active, switched between with no phone.
 * A switch is a sign-out and a sign-in, without forgetting the one left: what was read for anybody's
 * follows is cleared (the suggestions server asked to forget, with a new epoch), and the page reloads.
 */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { cleanPaired, MAX_PAIRED, nextPaired, withPaired } from '../src/lib/market/accounts';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const keys = Array.from({ length: 6 }, () => generateSecretKey()), K = keys.map((k) => getPublicKey(k));
const [A, B, C, D, E] = K as [string, string, string, string, string];
const PLEB = 'relay.plebeian.market';
const profiles = (): FakeRelay => ({ events: keys.map((k, i) => signed(k, 0, [], JSON.stringify({ name: `Person ${'ABCDEF'[i]}` }), 1_765_000_000)), after: 10 });

let stop: (() => void) | undefined, app: AppState, flush: () => void, reloads = 0, forgets: string[] = [];
async function start() {
  stop?.();
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  vi.resetModules();
  globalThis.WebSocket = FakeSocket;
  setRelays({ [PLEB]: profiles() });
  history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  ({ app } = await import('../src/lib/app.svelte'));
  app.reloadPage = () => { reloads++; };
  const { default: App } = await import('../src/App.svelte');
  const add = window.addEventListener, added: [string, EventListenerOrEventListenerObject][] = [];
  window.addEventListener = function (this: Window, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) { added.push([type, listener]); add.call(this, type, listener, options); } as typeof add;
  let running: ReturnType<typeof mount>;
  try {
    app.start();
    running = mount(App, { target: document.getElementById('app')! });
  } finally { window.addEventListener = add; }
  stop = () => { void unmount(running); for (const [type, listener] of added) window.removeEventListener(type, listener); };
  (flush = () => flushSync())();
}
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); await pass(300); };
/** The app asked to reload: it starts again, from what this TV's storage says. */
const reloaded = async () => { expect(reloads).toBeGreaterThan(0); reloads = 0; await start(); };
const listed = () => (JSON.parse(localStorage.getItem('sofa-market:paired') ?? '[]') as { pubkey: string; follows: boolean }[]);
const signedInAs = (who: string, on = true) => { localStorage.setItem('sofa-market:identity', who); if (on) localStorage.setItem('sofa-market:follows-on', who); localStorage.setItem('sofa-market:follows-seen', '1'); };
const key = (k: string) => document.querySelector<HTMLElement>(`[data-key="${k}"]`);
const click = (k: string) => { key(k)!.click(); flush(); };
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, .dialog button')].find((b) => b.textContent === label)!;
const accountPage = async () => { app.router.tabTo({ name: 'account' }); await pass(3000); };
/** Each account listed: its name, and whether it is marked as the one signed in. */
const rowsShown = () => [...document.querySelectorAll('.accounts .account')].map((r) => [r.querySelector('.name')!.textContent, r.querySelector('.tag')?.textContent ?? '']);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'performance'] });
  forgets = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/vectors/forget')) { forgets.push((init?.headers as Record<string, string>)['X-Sofa-Market-Epoch']!); return new Response('{"ok":true}'); }
    throw new Error('offline');
  });
  localStorage.clear(); sessionStorage.clear(); reloads = 0;
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the list kept', () => {
  it('reads back only real keys, once each, the most recently used first, four at most', () => {
    const list = cleanPaired([{ pubkey: A, usedAt: 1 }, { pubkey: 'nope', usedAt: 9 }, { pubkey: B, usedAt: 5, follows: true }, { pubkey: A, usedAt: 7 }, { pubkey: C, usedAt: 3 }, { pubkey: D, usedAt: 4 }, { pubkey: E, usedAt: 2 }, 'x', null]);
    expect(list.map((p) => p.pubkey)).toEqual([B, D, C, E]);
    expect(list.length).toBe(MAX_PAIRED);
    expect(list[0]).toEqual({ pubkey: B, usedAt: 5, follows: true });
    expect(cleanPaired('not a list')).toEqual([]);
    expect(nextPaired(withPaired(list, A, 10), A)?.pubkey).toBe(B);
    expect(nextPaired([{ pubkey: A, usedAt: 1, follows: true }], A)).toBeNull();
  });
});

describe('several accounts on this TV', () => {
  it('one signed in before there could be several is account 1, the active one, with nothing else changing', async () => {
    signedInAs(A);
    const before = { ...localStorage };
    await start();
    expect(app.userPubkey).toBe(A);
    expect(listed()).toEqual([expect.objectContaining({ pubkey: A, follows: true })]);
    expect(reloads).toBe(0);
    expect(forgets).toEqual([]);
    for (const [k, v] of Object.entries(before)) expect(localStorage.getItem(k), k).toBe(v);
    // An older build's whole phone session: its key alone, as account 1.
    localStorage.clear();
    localStorage.setItem('sofa-market:signer', JSON.stringify({ clientSecret: 'a'.repeat(64), userPubkey: B, bunker: { pubkey: 'c'.repeat(64), relays: ['wss://signer.example'] } }));
    await start();
    expect([app.userPubkey, listed().map((p) => p.pubkey), localStorage.getItem('sofa-market:signer')]).toEqual([B, [B], null]);
    // Signed out (storage edited, or a sign-out cut short): nobody is left listed.
    localStorage.removeItem('sofa-market:identity');
    await start();
    expect(localStorage.getItem('sofa-market:paired')).toBeNull();
  });

  it('adds an account with the phone, switches to it at once, and back with no phone; each with its own follows switch', async () => {
    signedInAs(A);
    await start();
    // A switches follows off for themselves.
    app.setUseFollows(false);
    if (reloads) await reloaded();
    expect(app.follows.on).toBe(false);
    // Add account: the pairing gives B's key.
    expect(app.adoptIdentity(B)).toBe(true);
    await reloaded();
    expect(app.userPubkey).toBe(B);
    expect(app.follows.on).toBe(true); // B's own: on, whatever A chose
    expect(app.toasts.map((t) => t.text)).toContainEqual(expect.stringMatching(/^Now signed in as /));
    expect(listed().map((p) => [p.pubkey, p.follows])).toEqual([[B, true], [A, false]]);
    // The Account page lists both, B marked, A to switch to.
    await accountPage();
    expect(rowsShown()).toEqual([['Person B', 'Signed in'], ['Person A', '']]);
    click(`account-switch-${A.slice(0, 8)}`);
    await reloaded();
    expect(app.userPubkey).toBe(A);
    expect(app.follows.on).toBe(false);
    expect(localStorage.getItem('sofa-market:follows-on')).toBeNull();
    app.switchAccount(B);
    await reloaded();
    expect([app.userPubkey, localStorage.getItem('sofa-market:follows-on')]).toEqual([B, B]);
    // One already listed, paired again: a switch to it, not another account.
    expect(app.adoptIdentity(A)).toBe(true);
    await reloaded();
    expect([app.userPubkey, listed().length]).toEqual([A, 2]);
  });

  it('a switch clears what was read for anybody’s follows, asks the server to forget with a new epoch, and reloads', async () => {
    signedInAs(A);
    await start();
    // What A's follows were used for, kept stamped as A's; and the note whose they were.
    localStorage.setItem('sofa-market:follow-owner', A);
    localStorage.setItem('sofa-market:last-visit', JSON.stringify({ '~by': A, '~data': { at: 1 } }));
    localStorage.setItem('sofa-market:shop-faces', JSON.stringify({ '~by': A, '~data': {} }));
    localStorage.setItem('sofa-market:follows', JSON.stringify({ owner: A }));
    const epoch = Number(localStorage.getItem('sofa-market:follows-epoch') ?? 0);
    let atReload: Record<string, string | null> = {};
    const PURGED = ['sofa-market:last-visit', 'sofa-market:shop-faces', 'sofa-market:follows', 'sofa-market:follow-owner', 'sofa-market:purge-pending'];
    app.reloadPage = () => { reloads++; atReload = Object.fromEntries(PURGED.map((k) => [k, localStorage.getItem(k)])); };
    expect(app.adoptIdentity(B)).toBe(true);
    expect(reloads).toBe(1);
    expect(atReload).toEqual(Object.fromEntries(PURGED.map((k) => [k, null])));
    const now = localStorage.getItem('sofa-market:follows-epoch')!;
    expect(Number(now)).toBeGreaterThan(epoch);
    expect(forgets).toEqual([now]);
    expect(localStorage.getItem('sofa-market:identity')).toBe(B);
    // Even with nothing read for anybody's follows, a switch reloads, and the server forgets.
    await reloaded();
    app.switchAccount(A);
    expect(reloads).toBe(1);
    expect(forgets).toHaveLength(2);
  });

  it('closes every dialog on a switch', async () => {
    signedInAs(A); localStorage.setItem('sofa-market:paired', JSON.stringify([{ pubkey: A, usedAt: 2, follows: true }, { pubkey: B, usedAt: 1, follows: true }]));
    await start();
    app.router.openDialog({ kind: 'confirm', title: 'Something for A', body: '', confirmLabel: 'Do it', onConfirm: () => {} });
    flush();
    expect(app.router.dialogs).toHaveLength(1);
    expect(app.switchAccount(B)).toBe(true);
    flush();
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.userPubkey).toBe('');
  });

  it('another window follows a switch (it reloads), and sees accounts added or signed out of', async () => {
    signedInAs(A); localStorage.setItem('sofa-market:paired', JSON.stringify([{ pubkey: A, usedAt: 2, follows: true }]));
    await start();
    // Another window adds B (and is switched to it): the active one changed, so this one reloads.
    localStorage.setItem('sofa-market:paired', JSON.stringify([{ pubkey: B, usedAt: 3, follows: true }, { pubkey: A, usedAt: 2, follows: true }]));
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:paired' }));
    expect(reloads).toBe(0);
    expect(app.paired.map((p) => p.pubkey)).toEqual([B, A]);
    localStorage.setItem('sofa-market:identity', B);
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:identity' }));
    expect(reloads).toBe(1);
    await reloaded();
    expect(app.userPubkey).toBe(B);
    // Another window signs out of A, not the active one: listed without it, no reload.
    localStorage.setItem('sofa-market:paired', JSON.stringify([{ pubkey: B, usedAt: 3, follows: true }]));
    window.dispatchEvent(new StorageEvent('storage', { key: 'sofa-market:paired' }));
    expect([reloads, app.paired.map((p) => p.pubkey)]).toEqual([0, [B]]);
  });

  it('signing out of one that isn’t active forgets only it; of the active one, the most recently used of the rest takes over', async () => {
    signedInAs(A);
    localStorage.setItem('sofa-market:paired', JSON.stringify([{ pubkey: A, usedAt: 4, follows: true }, { pubkey: C, usedAt: 3, follows: false }, { pubkey: B, usedAt: 2, follows: true }]));
    await start();
    await accountPage();
    // B, asked first.
    click(`account-remove-${B.slice(0, 8)}`); await pass(100);
    expect(document.body.textContent).toContain('Sign out of Person B?');
    dialogButton('Sign out').click(); await settle();
    expect(listed().map((p) => p.pubkey)).toEqual([A, C]);
    expect([app.userPubkey, reloads]).toEqual([A, 0]);
    expect(app.toasts.map((t) => t.text)).toContain('Signed out of Person B');
    // A itself: C takes over, with C's follows switch (off).
    click('account-sign-out'); await pass(100);
    expect(document.body.textContent).toContain('switches to Person C');
    dialogButton('Sign out').click(); await settle();
    await reloaded();
    expect([app.userPubkey, listed().map((p) => p.pubkey), app.follows.on]).toEqual([C, [C], false]);
    expect(app.toasts.map((t) => t.text)).toContain('Signed out. Now signed in as Person C');
    // The last one: signed out, nobody listed.
    expect(await app.signOut()).toBe(true);
    expect([app.userPubkey, localStorage.getItem('sofa-market:paired'), localStorage.getItem('sofa-market:identity')]).toEqual(['', null, null]);
  });

  it('keeps four at most: a fifth is refused, and Add account says so, offering to sign out of one', async () => {
    signedInAs(A);
    localStorage.setItem('sofa-market:paired', JSON.stringify([A, B, C, D].map((pubkey, i) => ({ pubkey, usedAt: 10 - i, follows: true }))));
    await start();
    expect(app.accountsFull()).toBe(true);
    expect(app.adoptIdentity(E)).toBe(false);
    expect([app.userPubkey, listed().length, reloads]).toEqual([A, 4, 0]);
    await accountPage();
    click('account-add'); await pass(100);
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('confirm');
    expect(document.body.textContent).toContain('This TV has 4 accounts');
    dialogButton('Choose one').click(); await settle();
    expect(document.activeElement).toBe(key(`account-remove-${B.slice(0, 8)}`));
    // With one signed out of, there is room.
    click(`account-remove-${B.slice(0, 8)}`); await pass(100);
    dialogButton('Sign out').click(); await settle();
    expect(app.accountsFull()).toBe(false);
    click('account-add'); await pass(100);
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('pair');
    expect(document.body.textContent).toContain('Add an account');
  });

  it('the follows switch is each account’s own: off for the last one signed out of carries over to nobody', async () => {
    signedInAs(A);
    await start();
    app.setUseFollows(false);
    if (reloads) await reloaded();
    expect(app.follows.on).toBe(false);
    expect(await app.signOut()).toBe(true);
    if (reloads) await reloaded();
    expect([app.userPubkey, localStorage.getItem('sofa-market:use-follows')]).toEqual(['', null]);
    // B pairs from signed out.
    expect(app.adoptIdentity(B)).toBe(true);
    expect(app.follows.on).toBe(true);
    expect(listed()).toEqual([expect.objectContaining({ pubkey: B, follows: true })]);
    await start();
    expect(app.follows.on).toBe(true);
  });

  it('a reload comes a moment later, so the step back in history that closing dialogs takes can’t cancel it', async () => {
    signedInAs(A);
    const done: string[] = [];
    // The app with its real reloadPage (start() replaces it), and only the reload itself replaced.
    globalThis.WebSocket = FakeSocket;
    setRelays({ [PLEB]: profiles() });
    vi.resetModules();
    ({ app } = await import('../src/lib/app.svelte'));
    app.start();
    app.reloadNow = () => { done.push('reload'); };
    const close = app.router.closeDialogs.bind(app.router);
    app.router.closeDialogs = () => { done.push('closeDialogs'); close(); };
    app.reloadPage();
    expect(done).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual(['reload']);
    // Adding an account: off the screen (dialogs closed) first, then the reload, after.
    done.length = 0;
    app.router.openDialog({ kind: 'confirm', title: 'x', body: '', confirmLabel: 'y', onConfirm: () => {} });
    expect(app.adoptIdentity(B)).toBe(true);
    expect(done).toEqual(['closeDialogs']);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual(['closeDialogs', 'reload']);
  });

  it('when the phone stops answering, says how to put it right', async () => {
    // Loaded here, not above: the relay library keeps the first WebSocket class it sees (see start).
    const { isSignerTimeout, PHONE_SILENT } = await import('../src/lib/nostr/signer');
    // With ordering off nothing is ever signed, so no account can stop answering: only the copy (used with ordering on) is checked.
    expect(PHONE_SILENT).toBe('Your phone didn’t answer. If you removed Sofa from your signer, pair again.');
    expect(isSignerTimeout(new Error(PHONE_SILENT))).toBe(true);
  });
});
