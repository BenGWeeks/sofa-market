/**
 * Where a pane (the page, or an open dialog) scrolls to when the remote moves. Pure numbers, so
 * the rule can be tested without a browser. Everything is in the pane's own content
 * coordinates: 0 is the very top of the page.
 *
 *  - On the first row, show the page's real top: its heading, not just the row. On the last
 *    row, its real bottom. (Unless that would push the row itself off screen.)
 *  - Text with nothing to land on is scrolled in steps of about half a screen. Focus moves on
 *    only once the next item is within reach, so nothing is ever skipped over.
 *  - Up with nothing above goes to the top; Down with nothing below steps to the bottom.
 */
export interface View { top: number; height: number; max: number }
export interface Span { top: number; bottom: number }
export interface Item extends Span {
  /** Nothing to land on above / below it in this pane. */
  first: boolean;
  last: boolean;
}

const STEP = 0.5;
/** A jump never exceeds this share of the pane, so every line of text is on screen at some point. */
const JUMP = 0.9;

const clamp = (top: number, v: View) => Math.round(Math.max(0, Math.min(v.max, top)));

/** The smallest scroll that shows the whole item, with a margin around it. */
function nearest(v: View, s: Span, margin: number): number {
  if (s.top - margin < v.top) return clamp(s.top - margin, v);
  if (s.bottom + margin > v.top + v.height) return clamp(Math.min(s.bottom + margin - v.height, s.top - margin), v);
  return clamp(v.top, v);
}

/** Where to scroll to show an item that has (or is getting) focus. */
export function reveal(v: View, item: Item, margin: number): number {
  if (item.first && item.bottom <= v.height) return 0;
  if (item.last && item.top >= v.max) return v.max;
  return nearest(v, item, margin);
}

/** Less than half of it is on screen: OK must not press what the viewer can't see. */
export function hidden(v: View, s: Span): boolean {
  const seen = Math.min(s.bottom, v.top + v.height) - Math.max(s.top, v.top);
  return seen < (s.bottom - s.top) / 2;
}

/** Up or Down from `current`; `target` is the next item that way, if there is one. */
export function step(v: View, dir: 'up' | 'down', current: Item, target: Item | null, margin: number): { top: number; move: boolean } {
  const sign = dir === 'down' ? 1 : -1;
  const by = v.height * STEP;
  const stepped = clamp(v.top + sign * by, v);
  const towards = (want: number) => (Math.abs(want - v.top) <= by ? want : stepped);

  // We had scrolled past the focused item: this press brings it back first.
  const past = dir === 'down' ? current.bottom > v.top + v.height + 1 : current.top < v.top - 1;
  if (past) {
    const top = towards(reveal(v, current, margin));
    if (Math.sign(top - v.top) === sign) return { top, move: false };
  }
  if (!target) {
    if (dir === 'up' && v.top <= v.height * JUMP) return { top: 0, move: false };
    return { top: stepped, move: false };
  }
  const near = nearest(v, target, margin);
  if (Math.abs(near - v.top) > by) return { top: stepped, move: false };
  const want = reveal(v, target, margin);
  return { top: Math.abs(want - v.top) <= v.height * JUMP ? want : near, move: true };
}
