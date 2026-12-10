import { describe, expect, it } from 'vitest';
import { hidden, reveal, step, type Item, type View } from '../src/lib/nav/scroll';

const view = (top: number, max = 2000, height = 1000): View => ({ top, max, height });
const item = (top: number, opts: Partial<Item> = {}, height = 80): Item => ({ top, bottom: top + height, first: false, last: false, ...opts });
const M = 70;

describe('where a page scrolls to', () => {
  it('shows the real top on the first row and the real bottom on the last', () => {
    expect(reveal(view(600), item(400, { first: true }), M)).toBe(0);
    expect(reveal(view(600), item(2500, { last: true }), M)).toBe(2000);
  });

  it('never pushes the focused item off screen to do so', () => {
    expect(reveal(view(1500), item(1400, { first: true }), M)).toBe(1330);
    expect(reveal(view(0), item(1100, { last: true }), M)).toBe(250);
  });

  it('moves no further than it has to in the middle', () => {
    expect(reveal(view(500), item(900), M)).toBe(500);
    expect(reveal(view(500), item(1460), M)).toBe(610);
  });

  it('reads down through text in steps, and only then moves on', () => {
    const from = item(100, { first: true }), next = item(1900, { last: true });
    const first = step(view(0), 'down', from, next, M);
    expect(first).toEqual({ top: 500, move: false });
    expect(step(view(first.top), 'down', from, next, M)).toEqual({ top: 1000, move: false });
    expect(step(view(1000), 'down', from, next, M).move).toBe(true);
  });

  it('carries on to the bottom when there is nothing left to land on', () => {
    const last = item(300, { last: true });
    expect(step(view(0), 'down', last, null, M)).toEqual({ top: 500, move: false });
    expect(step(view(1800), 'down', last, null, M)).toEqual({ top: 2000, move: false });
  });

  it('goes to the top on Up with nothing above', () => {
    expect(step(view(180), 'up', item(250, { first: true }), null, M)).toEqual({ top: 0, move: false });
  });

  it('comes back to an item it had scrolled past before leaving it', () => {
    const at = item(300, { last: true }), above = item(100, { first: true });
    expect(step(view(1500), 'up', at, above, M)).toEqual({ top: 1000, move: false });
    expect(step(view(700), 'up', at, above, M)).toEqual({ top: 230, move: false });
    expect(step(view(230), 'up', at, above, M)).toEqual({ top: 0, move: true });
  });

  it('knows when the focused item is out of sight', () => {
    expect(hidden(view(0), item(100))).toBe(false);
    expect(hidden(view(150), item(100))).toBe(true);
    expect(hidden(view(0), item(990))).toBe(true);
  });
});
