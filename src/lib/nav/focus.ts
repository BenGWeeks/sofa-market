/**
 * Moves real DOM focus with the arrow keys, inside the top focus scope (the newest element
 * with data-focus-scope: an open dialog, else the page). Focusable things are elements with
 * data-focusable (buttons, almost always, so OK/Enter "clicks" them natively). An element can
 * take arrows for itself (a seek bar) by calling preventDefault in its own keydown handler.
 */
import { hidden, reveal, step, type Item, type Span, type View } from './scroll';
import { DIRECTION_KEYS, pickNext } from './spatial';

export function topScope(root: ParentNode = document): HTMLElement {
  const scopes = root.querySelectorAll<HTMLElement>('[data-focus-scope]');
  return scopes[scopes.length - 1] ?? document.body;
}

export function focusables(scope: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-focusable]')).filter((el) => {
    if ((el as HTMLButtonElement).disabled || el.closest('[inert]')) return false;
    // Inside a nested, newer scope? Not ours.
    const own = el.closest('[data-focus-scope]');
    if (own && own !== scope && scope.contains(own)) return false;
    return el.getClientRects().length > 0;
  });
}

/** The `data-key` of what has the focus, or ''. */
export const focusedKey = (): string => (document.activeElement as HTMLElement | null)?.dataset?.key ?? '';

/** What scrolls around an element: the open dialog, or the page's content. The menu has none. */
const paneOf = (el: HTMLElement): HTMLElement | null => el.closest<HTMLElement>('[data-focus-scope], [data-focus-home]');

/** Where a pane is heading while a smooth scroll is still running, so quick presses add up. */
const heading = new WeakMap<HTMLElement, { top: number; at: number }>();

function viewOf(pane: HTMLElement): View {
  const going = heading.get(pane);
  const max = Math.max(0, pane.scrollHeight - pane.clientHeight);
  const top = going && performance.now() - going.at < 1000 ? going.top : pane.scrollTop;
  return { top: Math.min(top, max), height: pane.clientHeight, max };
}

function spanOf(el: HTMLElement, pane: HTMLElement): Span {
  const r = el.getBoundingClientRect();
  const offset = pane.scrollTop - pane.getBoundingClientRect().top - pane.clientTop;
  return { top: r.top + offset, bottom: r.bottom + offset };
}

function itemOf(el: HTMLElement, pane: HTMLElement, all: HTMLElement[]): Item {
  const span = spanOf(el, pane);
  const others = all.filter((o) => o !== el).map((o) => spanOf(o, pane));
  return { ...span, first: !others.some((o) => o.bottom <= span.top + 1), last: !others.some((o) => o.top >= span.bottom - 1) };
}

/** Space kept around a focused item: room for its ring and a glimpse of the next row. */
const margin = (): number => 4 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);

export function scrollPane(pane: HTMLElement, top: number, instant = false): void {
  if (!instant && Math.abs(pane.scrollTop - top) < 1 && !heading.has(pane)) return;
  if (instant) heading.delete(pane); else heading.set(pane, { top, at: performance.now() });
  pane.scrollTo({ top, behavior: instant ? 'instant' : 'smooth' });
}

/** The sideways strip an element is in (product pictures, favourite shops), if it is in one. */
function stripOf(el: HTMLElement, pane: HTMLElement | null): HTMLElement | null {
  for (let box = el.parentElement; box && box !== pane; box = box.parentElement) {
    if (box.scrollWidth > box.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(box).overflowX)) return box;
  }
  return null;
}

/** Scroll that strip so the element is in it. */
function revealSideways(el: HTMLElement, pane: HTMLElement | null, instant: boolean): void {
  const box = stripOf(el, pane);
  if (!box) return;
  const b = box.getBoundingClientRect(), r = el.getBoundingClientRect(), gap = margin() / 2;
  const by = r.left - gap < b.left ? r.left - gap - b.left : r.right + gap > b.right ? r.right + gap - b.right : 0;
  if (by) box.scrollTo({ left: box.scrollLeft + by, behavior: instant ? 'instant' : 'smooth' });
}

/** Focus an element and scroll it into view (the rule is in ./scroll). */
export function focusEl(el: HTMLElement | null | undefined, instant = false): boolean {
  if (!el) return false;
  el.focus({ preventScroll: true });
  const pane = paneOf(el);
  if (pane) scrollPane(pane, reveal(viewOf(pane), itemOf(el, pane, inPane(pane)), margin()), instant);
  revealSideways(el, pane, instant);
  return document.activeElement === el;
}

const inPane = (pane: HTMLElement): HTMLElement[] => focusables(topScope()).filter((el) => paneOf(el) === pane);

/** Less than half of it is on screen at this moment, whatever a running scroll is heading for. */
function outOfSight(el: HTMLElement, pane: HTMLElement): boolean {
  const r = el.getBoundingClientRect(), p = pane.getBoundingClientRect();
  if (hidden({ top: 0, height: pane.clientHeight, max: 0 }, { top: r.top - p.top - pane.clientTop, bottom: r.bottom - p.top - pane.clientTop })) return true;
  const strip = stripOf(el, pane)?.getBoundingClientRect();
  return !!strip && Math.min(r.right, strip.right) - Math.max(r.left, strip.left) < r.width / 2;
}

/**
 * If the focused item is off screen (scrolled past by reading on, or not there yet because the
 * page is still moving), show it at once. True if it had to: that press of OK should then do
 * nothing else, so it never opens something the viewer hasn't seen.
 */
export function bringBack(): boolean {
  const el = document.activeElement as HTMLElement | null;
  const pane = el?.matches('[data-focusable]') ? paneOf(el) : null;
  if (!el || !pane || !outOfSight(el, pane)) return false;
  return focusEl(el, true);
}

/**
 * Where focus goes when nothing more specific asks: a data-autofocus element, else the first
 * thing inside the page's own content (marked data-focus-home), else the first of all. So a
 * page opens on its first listing or main button, not on the menu. (Something marked
 * data-focus-last, such as a notice above the listings, only if there is nothing else.)
 */
export function preferred(all: HTMLElement[]): HTMLElement | undefined {
  const list = all.filter(chosen);
  return list.find((el) => el.hasAttribute('data-autofocus')) ?? list.find((el) => el.closest('[data-focus-home]') && !el.hasAttribute('data-focus-last')) ?? list.find((el) => el.closest('[data-focus-home]')) ?? list[0];
}

/** Coming back to a page: everything scrolled as it was, and focus on what it was on. */
export function focusAgain(el: HTMLElement, view: { top: number; strips: Record<string, number> }): void {
  const pane = paneOf(el);
  if (pane) {
    heading.delete(pane);
    pane.scrollTop = view.top;
    pane.querySelectorAll<HTMLElement>('[data-strip]').forEach((s) => { s.scrollLeft = view.strips[s.dataset.strip!] ?? 0; });
  }
  el.focus({ preventScroll: true });
  if (pane && outOfSight(el, pane)) focusEl(el, true);
}

/**
 * May focus be put here without the viewer moving it there? Not in a row about the viewer
 * (data-personal): which of those is first depends on what was looked at, and one OK on it would
 * then ask for different things. The viewer reaches them only by pressing a direction into them.
 */
export const chosen = (el: HTMLElement): boolean => !el.closest('[data-personal]');

/** Focus the element with this key, else the preferred one. */
export function focusInitial(scope = topScope(), key?: string | null): void {
  const list = focusables(scope);
  const byKey = key ? list.find((el) => el.dataset.key === key && chosen(el)) : undefined;
  focusEl(byKey ?? preferred(list));
}

/** The page item you were on when you last went to the menu. */
let leftFrom: HTMLElement | null = null;

/** Handle an arrow key: move focus, or scroll. Returns true if the key was used. */
export function moveFocus(key: string): boolean {
  const dir = DIRECTION_KEYS[key];
  if (!dir) return false;
  const scope = topScope();
  const list = focusables(scope);
  const current = document.activeElement as HTMLElement | null;
  if (!current || !list.includes(current)) {
    focusInitial(scope);
    return true;
  }
  const next = (among: HTMLElement[]): HTMLElement | undefined => {
    const others = among.filter((el) => el !== current);
    return others[pickNext(current.getBoundingClientRect(), others.map((el) => el.getBoundingClientRect()), dir)];
  };
  const pane = paneOf(current);
  if (dir === 'left' || dir === 'right') {
    if (bringBack()) return true;
    // A row keeps Left and Right to itself: Left from its first card is the menu, Right from its last does nothing.
    const strip = current.closest<HTMLElement>('[data-strip]');
    if (strip) {
      const beside = next(list.filter((el) => strip.contains(el)));
      if (beside) return focusEl(beside);
      if (dir === 'right') return true;
      leftFrom = current;
      return focusEl(next(list.filter((el) => !paneOf(el))));
    }
    // From the menu into the page: back to where you were, or the page's main item if it's new.
    const page = !pane && dir === 'right' ? list.filter((el) => paneOf(el)) : [];
    const to = page.length ? (leftFrom && page.includes(leftFrom) ? leftFrom : preferred(page)) : next(list);
    if (to && pane && !paneOf(to)) leftFrom = current;
    return focusEl(to);
  }

  // Up and Down stay in their own part of the screen: the menu, or the page. (Otherwise Up from
  // a page's first item lands on whichever menu item is higher, and the page never scrolls up.)
  const target = next(list.filter((el) => paneOf(el) === pane));
  if (!pane) {
    if (target) return focusEl(target);
    // Down from the menu's last item (Settings) goes into the page, as Right does: otherwise a
    // page opened from the bottom of the menu can't be reached or scrolled with Down.
    if (dir === 'down') {
      const page = list.filter((el) => paneOf(el));
      if (page.length) return focusEl(leftFrom && page.includes(leftFrom) ? leftFrom : preferred(page));
    }
    const page = dir === 'up' ? scope.querySelector<HTMLElement>('[data-focus-home]') : null;
    if (page) scrollPane(page, 0);
    return true;
  }
  const all = inPane(pane);
  const plan = step(viewOf(pane), dir, itemOf(current, pane, all), target ? itemOf(target, pane, all) : null, margin());
  if (plan.move && target) {
    target.focus({ preventScroll: true });
    revealSideways(target, pane, false);
  }
  scrollPane(pane, plan.top);
  return true;
}
