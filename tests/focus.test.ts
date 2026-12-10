// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { bringBack, focusEl, moveFocus } from '../src/lib/nav/focus';

/**
 * jsdom has no layout, so this gives it one: each element's place comes from data-at="left,top",
 * and the page scrolls under a 1000px window. The shape is Settings': a menu on the left, and
 * buttons with a lot of text above, between and below them.
 */
const H = 1000, FULL = 2600;
let page: HTMLElement;
/** Set this to see smooth scrolls start but not yet arrive. */
let moving: number[] | null;

beforeEach(() => {
  moving = null;
  document.body.innerHTML = `
    <nav>${['home', 'shops', 'settings'].map((k, i) => `<button data-focusable data-key="${k}" data-at="0,${180 + i * 90}"></button>`).join('')}</nav>
    <main data-focus-home>
      <button data-focusable data-key="sign-in" data-autofocus data-at="400,390"></button>
      <button data-focusable data-key="live" data-at="400,1030"></button>
      <button data-focusable data-key="fiat" data-at="400,1300"></button>
      <button data-focusable data-key="rates" data-at="600,1300"></button>
    </main>`;
  page = document.querySelector('main')!;
  let top = 0;
  Object.defineProperties(page, {
    clientHeight: { value: H }, scrollHeight: { value: FULL },
    scrollTop: { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(FULL - H, v)); } },
    scrollTo: { value: (o: { top: number; behavior?: string }) => { if (moving && o.behavior !== 'instant') moving.push(o.top); else page.scrollTop = o.top; } },
    getBoundingClientRect: { value: () => new DOMRect(300, 0, 1500, H) },
  });
  document.querySelectorAll<HTMLElement>('[data-at]').forEach((el) => {
    const [x, y] = el.dataset.at!.split(',').map(Number) as [number, number];
    const rect = () => new DOMRect(x, y - (page.contains(el) ? page.scrollTop : 0), 150, 80);
    el.getBoundingClientRect = rect;
    el.getClientRects = () => [rect()] as unknown as DOMRectList;
  });
});

const at = () => (document.activeElement as HTMLElement).dataset.key;
const press = (key: string, times = 1) => { for (let i = 0; i < times; i++) moveFocus(key); };

describe('the remote on a long page', () => {
  it('reaches the very bottom, then the very top again, without leaving the page', () => {
    focusEl(document.querySelector<HTMLElement>('[data-key="sign-in"]'));
    press('ArrowDown', 12);
    expect(page.scrollTop).toBe(FULL - H);
    press('ArrowUp', 12);
    expect(page.scrollTop).toBe(0);
    expect(at()).toBe('sign-in'); // not a menu item
  });

  it('never jumps past text: no press moves more than a screen', () => {
    focusEl(document.querySelector<HTMLElement>('[data-key="sign-in"]'));
    for (const key of ['ArrowDown', 'ArrowUp']) {
      for (let i = 0; i < 12; i++) {
        const before = page.scrollTop;
        press(key);
        expect(Math.abs(page.scrollTop - before)).toBeLessThan(H);
      }
    }
  });

  it('Up at the top of the menu also takes the page to its top', () => {
    page.scrollTop = 700;
    document.querySelector<HTMLElement>('[data-key="home"]')!.focus();
    press('ArrowUp');
    expect(page.scrollTop).toBe(0);
    expect(at()).toBe('home');
  });

  it('Down from the menu\'s last item (Settings) goes into the page and then scrolls it', () => {
    document.querySelector<HTMLElement>('[data-key="settings"]')!.focus();
    press('ArrowDown');
    expect(at()).toBe('sign-in');
    press('ArrowDown', 12);
    expect(page.scrollTop).toBe(FULL - H);
  });

  it('Down inside the menu still moves along the menu', () => {
    document.querySelector<HTMLElement>('[data-key="home"]')!.focus();
    press('ArrowDown');
    expect(at()).toBe('shops');
  });

  it('enters the page at its main item, and comes back to where you were', () => {
    document.querySelector<HTMLElement>('[data-key="settings"]')!.focus();
    press('ArrowRight');
    expect(at()).toBe('sign-in');
    press('ArrowDown', 2);
    const left = at();
    press('ArrowLeft');
    expect(document.activeElement!.closest('nav')).toBeTruthy();
    press('ArrowRight');
    expect(at()).toBe(left);
  });

  it('OK on something scrolled out of sight shows it first', () => {
    focusEl(document.querySelector<HTMLElement>('[data-key="fiat"]'));
    expect(bringBack()).toBe(false);
    press('ArrowDown', 3);
    page.scrollTop = FULL - H;
    expect(bringBack()).toBe(true);
    expect(bringBack()).toBe(false);
  });

  it('a quick OK while the page is still moving doesn’t press what isn’t on screen yet', () => {
    focusEl(document.querySelector<HTMLElement>('[data-key="sign-in"]'));
    moving = [];
    press('ArrowDown');
    expect(at()).toBe('live'); // it has the focus…
    expect(moving).not.toEqual([]);
    expect(page.scrollTop).toBe(0); // …but is still below the screen
    expect(bringBack()).toBe(true); // so OK only shows it, at once
    expect(page.scrollTop).toBeGreaterThan(0);
    expect(bringBack()).toBe(false); // and the next OK presses it
  });
});
