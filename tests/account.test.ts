// @vitest-environment jsdom
/** Who is signed in: the menu's account item, the Account page, and their own Nostr profile. */
import { npubEncode } from 'nostr-tools/nip19';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../src/lib/app.svelte';
import { accountName, localAccountStore, MAX_ACCOUNTS, NO_PROFILE, parseAccount, shortNpub } from '../src/lib/market/account';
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
    expect(keys.map((k) => (store.load(k) as { displayName?: string } | null)?.displayName ?? null)).toEqual([null, null, 'n2', 'n3', 'n4', 'n5']);
    localStorage.setItem('sofa-market:accounts', JSON.stringify({ [ME]: { displayName: 'x', picture: 'http://evil.example/a.jpg', at: 1 } }));
    expect(localAccountStore().load(ME)).toMatchObject({ displayName: 'x', picture: '' });
    // No profile found is kept as just that, never as a profile dated 0.
    localStorage.clear();
    localAccountStore().save(ME, NO_PROFILE);
    expect([localAccountStore().load(ME), localAccountStore().keys()]).toEqual([{ miss: true }, [ME]]);
    // An earlier test build's "no profile": an empty one dated 0. Read as the miss it is.
    localStorage.setItem('sofa-market:accounts', JSON.stringify({ [ME]: { displayName: '', name: '', picture: '', nip05: '', about: '', at: 0 } }));
    expect(localAccountStore().load(ME)).toEqual({ miss: true });
  });
});

/**
 * The phone, as nostr-tools' BunkerSigner sees it: each pairing try waits at each stage (the scan,
 * the connect, the key) until the test answers. The attempt's own relay pool is real but unused;
 * what matters is that it is destroyed.
 */
function fakePhone() {
  const gate = <T>() => { let ok!: (v: T) => void, no!: (e: Error) => void; const p = new Promise<T>((a, b) => { ok = a; no = b; }); p.catch(() => {}); return { p, ok, no }; };
  type Try = { kind: 'qr' | 'bunker'; signal?: AbortSignal; scan: ReturnType<typeof gate<void>>; connect: ReturnType<typeof gate<void>>; key: ReturnType<typeof gate<string>>; close: ReturnType<typeof vi.fn>; destroyed: () => boolean; signer: object; pools: ReturnType<typeof vi.spyOn>[] };
  const tries: Try[] = [];
  /** The phone that answered a QR: its signer joins that same try, on the try's next pool. */
  const QR_PHONE = 'c'.repeat(64);
  let answered: Try | null = null;
  const make = (kind: Try['kind'], pool: { destroy(): void }): Try => {
    // Destroyed: every pool it opened (the QR's listening one, then the signer's own).
    const t = { kind, scan: gate<void>(), connect: gate<void>(), key: gate<string>(), close: vi.fn(async () => {}), pools: [vi.spyOn(pool, 'destroy')] } as unknown as Try;
    t.destroyed = () => t.pools.every((d) => d.mock.calls.length > 0);
    // connect goes out as a raw NIP-46 request, with its permission list (see signer.ts).
    t.signer = { connect: () => t.connect.p, sendRequest: vi.fn((method: string) => (method === 'connect' ? t.connect.p.then(() => 'ack') : Promise.reject(new Error(method)))), getPublicKey: () => t.key.p, close: t.close, signEvent: vi.fn(), nip44Encrypt: vi.fn(), nip44Decrypt: vi.fn() };
    tries.push(t);
    return t;
  };
  const discover = {
    discoverSigner: async (_sk: Uint8Array, _secret: string, _relays: string[], signal: AbortSignal, pool: { destroy(): void }) => {
      const t = make('qr', pool);
      t.signal = signal;
      signal.addEventListener('abort', () => t.scan.no(new Error('subscription closed before connection was established.')));
      await t.scan.p;
      answered = t;
      return QR_PHONE;
    },
  };
  const BunkerSigner = {
    fromBunker: (_sk: Uint8Array, bp: { pubkey: string }, params: { pool: { destroy(): void } }) => {
      if (bp.pubkey === QR_PHONE && answered) { const t = answered; answered = null; t.pools.push(vi.spyOn(params.pool, 'destroy')); return t.signer; }
      return make('bunker', params.pool).signer;
    },
  };
  return { tries, BunkerSigner, discover };
}

describe('the menu’s account item and the Account page', () => {
  let stop: (() => void) | undefined, app: AppState, flush: () => void, asked: Filter[];
  async function start(relays: Record<string, FakeRelay>, mocks: { phone?: ReturnType<typeof fakePhone>; ordering?: boolean } = {}) {
    stop?.();
    vi.resetModules();
    vi.doUnmock('nostr-tools/nip46'); vi.doUnmock('../src/lib/nostr/discover'); vi.doUnmock('../src/lib/ordering');
    if (mocks.phone) {
      vi.doMock('nostr-tools/nip46', async (real) => ({ ...(await real<object>()), BunkerSigner: mocks.phone!.BunkerSigner }));
      vi.doMock('../src/lib/nostr/discover', async (real) => ({ ...(await real<object>()), ...mocks.phone!.discover }));
    }
    if (mocks.ordering !== undefined) vi.doMock('../src/lib/ordering', async (real) => ({ ...(await real<object>()), ORDERING: mocks.ordering }));
    globalThis.WebSocket = FakeSocket;
    setRelays(relays);
    history.replaceState(null, '', '/');
    document.body.innerHTML = '<div id="app"></div>';
    const { flushSync, mount, unmount } = await import('svelte');
    ({ app } = await import('../src/lib/app.svelte'));
    app.reloadPage = () => {}; // jsdom can't reload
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
  afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.doUnmock('nostr-tools/nip46'); vi.doUnmock('../src/lib/nostr/discover'); vi.doUnmock('../src/lib/ordering'); });
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); await pass(300); };
  it('shows the sign-in dialog with identity-only wording when ordering is off', async () => {
    await start({ [PLEB]: mine() });
    item().click(); await pass(300);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Sign in with your phone to show your name and picture, and to follow shops. The TV asks your phone to sign only a change to your follow list, when you press Follow, and posts nothing else.');
    expect(dialog.textContent).not.toMatch(/order|receipt|encrypt|deliver/i);
    expect(dialog.querySelector('svg[aria-label="QR code"]')).not.toBeNull();
  });

  const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
  const ticks = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const toasts = () => app.toasts.map((t) => t.text);
  const link = 'bunker://' + 'b'.repeat(64) + '?relay=wss%3A%2F%2Fr.invalid';
  /** Enter a bunker:// link as the keyboard would: it closes, then hands the link over. */
  async function enter(value: string) {
    buttons('Use bunker://').click(); await pass(100);
    const kb = app.router.dialogs.at(-1)!.dialog as unknown as { onSubmit(v: string): void };
    // As KeyboardDialog does: once it has closed, straight away (the pair dialog is put up again in between).
    void app.router.closeDialog().then(() => { flush(); kb.onSubmit(value); });
    await settle();
  }

  it('Cancel before the scan closes everything at once', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    buttons('Cancel').click();
    expect([qr!.signal!.aborted, qr!.destroyed()]).toEqual([true, true]); // before the page has even gone back
    await settle();
    expect(app.router.dialogs).toHaveLength(0);
  });

  it('a key that arrives after Cancel, even before the page has gone back, doesn’t count', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    qr!.scan.ok(); await ticks();
    buttons('Cancel').click();
    qr!.key.ok(ME); await ticks(); // popstate hasn't happened yet
    await settle();
    expect(app.userPubkey).toBe('');
    expect(localStorage.getItem('sofa-market:identity')).toBeNull();
    expect(toasts()).not.toContain('Signed in with your phone');
    expect([qr!.close.mock.calls.length > 0, qr!.destroyed()]).toEqual([true, true]);
  });

  it('Back, as Sofa sends it (Alt+Left) or as BrowserBack or Escape, cancels before the browser goes back', async () => {
    for (const init of [{ key: 'ArrowLeft', altKey: true }, { key: 'BrowserBack' }, { key: 'Escape' }]) {
      const phone = fakePhone();
      await start({ [PLEB]: mine() }, { phone });
      item().click(); await pass(300); await ticks();
      const [qr] = phone.tries;
      qr!.scan.ok(); await ticks();
      const back = vi.spyOn(history, 'back').mockImplementation(() => {}); // the browser hasn't moved yet
      const e = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(e);
      expect([qr!.close.mock.calls.length > 0, qr!.destroyed()], init.key).toEqual([true, true]);
      if (init.altKey) expect(e.defaultPrevented).toBe(false); // still the browser's to do
      qr!.key.ok(ME); await ticks(); await pass(300);
      expect(app.userPubkey, init.key).toBe('');
      expect(toasts(), init.key).not.toContain('Signed in with your phone');
      back.mockRestore();
    }
  });

  it('takes only Alt+Left alone as Back, and stops a held one going back twice', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const send = (init: KeyboardEventInit) => { const e = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }); (document.activeElement ?? document.body).dispatchEvent(e); return e; };
    // Chords the app doesn't take as Back leave the QR on screen working.
    for (const init of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) send({ key: 'ArrowLeft', altKey: true, ...init });
    send({ key: 'Escape', ctrlKey: true });
    expect([qr!.signal!.aborted, qr!.destroyed()]).toEqual([false, false]);
    // A held Alt+Left (say the one that closed the keyboard): its repeats are kept from the browser.
    const repeat = send({ key: 'ArrowLeft', altKey: true, repeat: true });
    expect(repeat.defaultPrevented).toBe(true);
    expect([qr!.signal!.aborted, qr!.destroyed()]).toEqual([false, false]);
    expect(send({ key: 'ArrowLeft', altKey: true, ctrlKey: true, repeat: true }).defaultPrevented).toBe(false);
  });

  it('a late answer after the dialog has gone closes no other dialog', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    qr!.scan.ok(); await ticks();
    buttons('Cancel').click(); await settle();
    app.router.openDialog({ kind: 'confirm', title: 'Another', body: 'B', confirmLabel: 'OK', onConfirm: () => {} }); await pass(100);
    qr!.key.ok(ME); await settle();
    expect(app.userPubkey).toBe('');
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['confirm']);
  });

  it('keeps only the key when a sign-in counts, and lets the phone go', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    qr!.scan.ok(); await ticks(); qr!.key.ok(ME); await settle();
    expect(app.userPubkey).toBe(ME);
    expect(app.signer).toBeNull();
    expect(localStorage.getItem('sofa-market:identity')).toBe(ME);
    expect(localStorage.getItem('sofa-market:signer')).toBeNull(); // no client secret
    expect(app.router.dialogs).toHaveLength(0);
    expect([qr!.close.mock.calls.length > 0, qr!.destroyed()]).toEqual([true, true]);
    expect(toasts()).toContain('Signed in with your phone');
  });

  it('a key that isn’t one is refused, and never says Signed in', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    qr!.scan.ok(); await ticks(); qr!.key.ok('f'.repeat(64)); await settle(); // hex, but no point on the curve
    expect(app.userPubkey).toBe('');
    expect(toasts()).toContain('That signer sent an invalid key.');
    expect(toasts()).not.toContain('Signed in with your phone');
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['pair']);
    expect([app.adoptIdentity('zz'), app.adoptIdentity('f'.repeat(64))]).toEqual([false, false]);
    expect(buttons('Try again')).toBeTruthy();
  });

  it('two bunker links through the keyboard leave no QR subscription open', async () => {
    const phone = fakePhone(), K2 = getPublicKey(generateSecretKey());
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    await enter(link); await enter(link);
    const [, second] = phone.tries.filter((t) => t.kind === 'bunker');
    second!.connect.ok(); await ticks(); second!.key.ok(K2); await settle();
    expect(app.userPubkey).toBe(K2);
    const qrs = phone.tries.filter((t) => t.kind === 'qr');
    expect(qrs.length).toBeGreaterThan(0);
    expect(qrs.map((t) => t.destroyed() && t.signal!.aborted)).toEqual(qrs.map(() => true));
    expect(phone.tries.every((t) => t.destroyed())).toBe(true);
  });

  it('a refused bunker link says why in the dialog on screen, with Try again for a fresh QR', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    await enter(link);
    const dialog = () => document.querySelector('[role="dialog"]')!;
    expect(dialog().textContent).toContain('Connecting to your signer…');
    expect(dialog().querySelector('svg[aria-label="QR code"]')).toBeNull(); // no QR that no longer works
    phone.tries.find((t) => t.kind === 'bunker')!.connect.no(new Error('Refused by the signer.')); await settle();
    expect(dialog().textContent).toContain('Refused by the signer.');
    const before = phone.tries.length;
    buttons('Try again').click(); await pass(300); await ticks();
    expect(dialog().querySelector('svg[aria-label="QR code"]')).not.toBeNull();
    expect(phone.tries.length).toBe(before + 1);
    expect(phone.tries.at(-1)!.kind).toBe('qr');
  });

  it('a held Escape’s repeats don’t cancel the QR on screen', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    vi.spyOn(history, 'back').mockImplementation(() => {});
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true }));
    await ticks();
    expect([qr!.signal!.aborted, qr!.destroyed()]).toEqual([false, false]);
    expect(document.querySelector('[role="dialog"] svg[aria-label="QR code"]')).not.toBeNull();
  });

  it('a bunker link whose connect is refused closes its socket and says why', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    await enter(link);
    const bunker = phone.tries.find((t) => t.kind === 'bunker')!;
    bunker.connect.no(new Error('Refused by the signer.')); await settle();
    expect([bunker.close.mock.calls.length > 0, bunker.destroyed()]).toEqual([true, true]);
    expect(toasts()).toContain('Refused by the signer.');
    expect(app.userPubkey).toBe('');
  });

  it('of two bunker links answered out of order, only the newer counts', async () => {
    const phone = fakePhone(), K1 = getPublicKey(generateSecretKey()), K2 = getPublicKey(generateSecretKey());
    await start({ [PLEB]: mine() }, { phone });
    item().click(); await pass(300); await ticks();
    await enter(link); await enter(link);
    const [first, second] = phone.tries.filter((t) => t.kind === 'bunker');
    first!.connect.ok(); await ticks(); first!.key.ok(K1); await settle();
    expect(app.userPubkey).toBe('');
    expect([first!.close.mock.calls.length > 0, first!.destroyed()]).toEqual([true, true]);
    second!.connect.ok(); await ticks(); second!.key.ok(K2); await settle();
    expect(app.userPubkey).toBe(K2);
    expect(app.router.dialogs).toHaveLength(0);
  });

  it('with ordering on, lets go of a signer whose answer came after Cancel', async () => {
    const phone = fakePhone();
    await start({ [PLEB]: mine() }, { phone, ordering: true });
    item().click(); await pass(300); await ticks();
    const [qr] = phone.tries;
    qr!.scan.ok(); await ticks();
    buttons('Cancel').click();
    qr!.key.ok(ME); await settle();
    expect([qr!.close.mock.calls.length > 0, qr!.destroyed()]).toEqual([true, true]);
    expect(app.userPubkey).toBe('');
    expect(localStorage.getItem('sofa-market:signer')).toBeNull();
  });

  it('signs out on screen even when storage can’t be changed', async () => {
    await start({ [PLEB]: mine() });
    app.adoptIdentity(ME);
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('no', 'SecurityError'); });
    expect(await app.signOut()).toBe(false); // couldn't forget it
    expect([app.userPubkey, app.account]).toEqual(['', null]);
  });

  it('says so when sign-out couldn’t forget the saved login, and not just “Signed out”', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    await start({ [PLEB]: mine() });
    item().click(); await pass(300);
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('no', 'SecurityError'); });
    document.querySelector<HTMLElement>('[data-key="account-sign-out"]')!.click(); flush(); await pass(100);
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, .dialog button')].find((b) => b.textContent === 'Sign out')!.click();
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await pass(300);
    expect([app.userPubkey, toasts()]).toEqual(['', ['Signed out here, but the TV couldn’t forget the saved login: it may sign you back in after a restart.']]);
  });

  it('removes an older build’s client secret even when storage is too full to keep the key', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { if (k === 'sofa-market:identity') throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); });
    await start({ [PLEB]: mine() });
    expect(localStorage.getItem('sofa-market:signer')).toBeNull();
    expect(app.userPubkey).toBe('');
  });

  it('moves an older build’s session to the key alone, removing its client secret', async () => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    await start({ [PLEB]: mine() });
    expect(app.userPubkey).toBe(ME);
    expect(localStorage.getItem('sofa-market:identity')).toBe(ME);
    expect(localStorage.getItem('sofa-market:signer')).toBeNull();
    // A broken old record never hides a good identity, and goes too.
    const other = getPublicKey(generateSecretKey());
    localStorage.setItem('sofa-market:identity', other);
    localStorage.setItem('sofa-market:signer', '{not json');
    await start({ [PLEB]: mine() });
    expect(app.userPubkey).toBe(other);
    expect(localStorage.getItem('sofa-market:signer')).toBeNull();
  });

  it('remembers a profile pushed out of what is kept by others saved since, for the session', async () => {
    const others = Array.from({ length: 4 }, () => generateSecretKey()), keys = others.map((k) => getPublicKey(k));
    // Kept from before: mine the oldest, three others newer.
    localStorage.setItem('sofa-market:accounts', JSON.stringify(Object.fromEntries([[ME, { displayName: 'Ben W', at: 1_765_000_000, seen: 1 }], ...keys.slice(0, 3).map((k, i) => [k, { name: `o${i}`, at: 1_765_000_000, seen: 2 + i }])])));
    const events = [profile({ display_name: 'Ben W' }), ...others.map((k, i) => signed(k, 0, [], JSON.stringify({ name: `o${i}` }), 1_765_000_000))];
    await start({ [PLEB]: mine(events) });
    app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1); // nothing newer: kept as it was (and still the oldest)
    // Signed out, and in as a fifth, saved: mine drops out.
    await app.signOut(); app.adoptIdentity(keys[3]!); await pass(3000);
    expect(localAccountStore().load(ME)).toBeNull();
    await app.signOut(); app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1);
    expect(item().querySelector('.who')!.textContent).toBe('Ben W');
  });

  it('asks for a missing profile once a session, not again on signing back in, nor twice at once', async () => {
    await start({ [PLEB]: mine([]) });
    app.adoptIdentity(ME); app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1);
    await app.signOut(); app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1);
  });

  it('Back from the Account page opened in Settings returns to Settings, on its button', async () => {
    localStorage.setItem('sofa-market:identity', ME);
    await start({ [PLEB]: mine() });
    app.router.tabTo({ name: 'settings' }); await pass(300);
    const button = document.querySelector<HTMLElement>('[data-key="settings-account"]')!;
    button.focus(); button.click(); await pass(300);
    expect(app.router.current.screen.name).toBe('account');
    document.querySelector<HTMLElement>('[data-key="account-back"]')!.click();
    await settle();
    expect(app.router.current.screen.name).toBe('settings');
    expect(at()).toBe('settings-account');
  });

  it('remembers a profile that has dropped out of what is kept, for the session, and asks next session', async () => {
    const others = Array.from({ length: MAX_ACCOUNTS }, () => generateSecretKey());
    const all = [profile({ name: 'me' }), ...others.map((k, i) => signed(k, 0, [], JSON.stringify({ name: `other ${i}` }), 1_765_000_000))];
    localStorage.setItem('sofa-market:identity', ME);
    await start({ [PLEB]: mine(all) });
    expect(asked).toHaveLength(1);
    for (const k of others) { await app.signOut(); app.adoptIdentity(getPublicKey(k)); await pass(3000); }
    await app.signOut(); app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1);
    expect(item().querySelector('.who')!.textContent).toBe('me');
    await start({ [PLEB]: mine(all) }); // the next session: not kept, so asked for
    app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(2);
    expect(item().querySelector('.who')!.textContent).toBe('me');
  });

  it('asks once a session even when what it found couldn’t be kept, or no relay answered', async () => {
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'sofa-market:accounts') throw new DOMException('full', 'QuotaExceededError');
      write.call(this, k, v);
    });
    await start({ [PLEB]: mine([]) });
    app.adoptIdentity(ME); await pass(3000);
    await app.signOut(); app.adoptIdentity(ME); await pass(3000);
    expect(asked).toHaveLength(1);
    vi.restoreAllMocks();
    // Every relay silent: nobody answered, which is asked about again next session, not now.
    asked = [];
    await start(new Proxy({}, { get: () => ({ events: [], after: (f: Filter) => { if (f.authors?.includes(ME)) { if (f.kinds?.includes(0)) asked.push(f); return 'silent'; } return 10; } }) }) as Record<string, FakeRelay>);
    app.adoptIdentity(ME); await pass(8000);
    const once = asked.length;
    expect(once).toBeGreaterThan(0);
    await app.signOut(); app.adoptIdentity(ME); await pass(8000);
    expect(asked).toHaveLength(once);
  });

  it('keeps showing a name it had when no relay answered, even once it is no longer kept', async () => {
    const others = Array.from({ length: MAX_ACCOUNTS }, () => generateSecretKey());
    const events = [profile({ name: 'me' }), ...others.map((k, i) => signed(k, 0, [], JSON.stringify({ name: `other ${i}` }), 1_765_000_000))];
    localStorage.setItem('sofa-market:accounts', JSON.stringify({ [ME]: { name: 'me', at: 1_765_000_000, seen: 1 } }));
    let down = true;
    const r: FakeRelay = { events, after: ((f: Filter) => { if (f.authors?.includes(ME) && f.kinds?.includes(0)) asked.push(f); return down ? 'silent' : 10; }) as never };
    await start(new Proxy({}, { get: () => r }) as Record<string, FakeRelay>);
    app.adoptIdentity(ME); await pass(8000);
    const once = asked.length;
    expect(item().querySelector('.who')!.textContent).toBe('me');
    down = false;
    for (const k of others) { await app.signOut(); app.adoptIdentity(getPublicKey(k)); await pass(3000); }
    expect(localAccountStore().load(ME)).toBeNull(); // pushed out by the others
    await app.signOut(); app.adoptIdentity(ME); await pass(3000);
    expect(item().querySelector('.who')!.textContent).toBe('me');
    expect(asked).toHaveLength(once);
  });

  it('an older build’s empty record is a miss, so a profile dated 0 replaces it', async () => {
    localStorage.setItem('sofa-market:accounts', JSON.stringify({ [ME]: { displayName: '', name: '', picture: '', nip05: '', about: '', at: 0, seen: 1 } }));
    await start({ [PLEB]: mine([profile({ name: 'zero' }, 0)]) });
    app.adoptIdentity(ME); await pass(3000);
    expect(item().querySelector('.who')!.textContent).toBe('zero');
  });

  it('a profile dated 0 still replaces a kept “no profile”', async () => {
    await start({ [PLEB]: mine([]) });
    app.adoptIdentity(ME); await pass(3000);
    expect(localAccountStore().load(ME)).toEqual({ miss: true });
    await start({ [PLEB]: mine([profile({ name: 'zero' }, 0)]) });
    app.adoptIdentity(ME); await pass(3000);
    expect(item().querySelector('.who')!.textContent).toBe('zero');
  });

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
    expect(document.body.textContent).toMatch(/Sign out of .+\?/);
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
