// @vitest-environment jsdom
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The whole app, as built, in a pretend browser. Every connection it tries to open is noted and refused. */
let opened: string[], stop: (() => void) | undefined, flush: () => void;

async function start(url = '/') {
  vi.resetModules();
  history.replaceState(null, '', url);
  document.body.innerHTML = '<div id="app"></div>';
  const { flushSync, mount, unmount } = await import('svelte');
  const { app } = await import('../src/lib/app.svelte');
  const { default: App } = await import('../src/App.svelte');
  app.start();
  const running = mount(App, { target: document.getElementById('app')! });
  void app.remember(); // alongside, as main.ts does
  stop = () => void unmount(running);
  (flush = () => flushSync())();
  await new Promise((r) => setTimeout(r, 50));
  return app;
}

beforeEach(() => {
  localStorage.clear();
  opened = [];
  globalThis.WebSocket = class { constructor(url: string) { opened.push(new URL(url).hostname); throw new Error('no network in tests'); } } as unknown as typeof WebSocket;
  Element.prototype.scrollTo ??= () => {};
  globalThis.IntersectionObserver ??= class { observe() {} disconnect() {} } as unknown as typeof IntersectionObserver;
});
afterEach(() => { stop?.(); stop = undefined; });

const key = (init: KeyboardEventInit) => { const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); (document.activeElement ?? document.body).dispatchEvent(e); return e; };

describe('starting the app with ordering switched off', () => {
  // A phone signer's session left in storage by an older version.
  const user = getPublicKey(generateSecretKey());
  const session = { clientSecret: 'a'.repeat(64), userPubkey: user, bunker: { pubkey: 'c'.repeat(64), relays: ['wss://signer.example'], secret: null } };

  it.each(['/', '/?q=coffee', '/?screen=checkout', '/#/orders'])('knows who signed in, but never calls their signer (opened at %s)', async (url) => {
    localStorage.setItem('sofa-market:signer', JSON.stringify(session));
    const app = await start(url);
    expect(app.signer).toBeNull();
    expect(app.userPubkey).toBe(user); // only to say who it is, in the menu
    expect(opened.length).toBeGreaterThan(0); // it did look for listings…
    expect(opened).not.toContain('signer.example'); // …but never called the signer
    expect(localStorage.getItem('sofa-market:signer')).toBeNull(); // its client secret is gone…
    expect(localStorage.getItem('sofa-market:identity')).toBe(user); // …and only the key is kept
    expect([...document.querySelectorAll('.tab:not(.account)')].map((t) => t.textContent?.trim())).toEqual(['Home', 'Shops', 'Categories', 'Search', 'Settings']);
    expect(document.querySelector('.account .who')!.textContent).toMatch(/^npub1/);
    expect(document.body.textContent).not.toMatch(/sign in|checkout|dry run/i);
  });
});

describe('Back', () => {
  it('never touches Alt+Left, which is how Sofa sends it', async () => {
    const app = await start();
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    for (const repeat of [false, true]) expect(key({ key: 'ArrowLeft', altKey: true, repeat }).defaultPrevented).toBe(false);
    app.router.openDialog({ kind: 'confirm', title: 'T', body: 'B', confirmLabel: 'OK', onConfirm: () => {} });
    flush();
    expect(key({ key: 'ArrowLeft', altKey: true }).defaultPrevented).toBe(false);
    expect(back).not.toHaveBeenCalled();
    back.mockRestore();
  });

  it('held down, goes back once', async () => {
    await start();
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    for (const k of ['Escape', 'Backspace', 'GoBack', 'BrowserBack']) {
      back.mockClear();
      key({ key: k });
      for (let i = 0; i < 5; i++) expect(key({ key: k, repeat: true }).defaultPrevented, k).toBe(true);
      expect(back, k).toHaveBeenCalledOnce();
    }
    back.mockRestore();
  });
});
