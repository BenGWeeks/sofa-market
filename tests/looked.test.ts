// @vitest-environment jsdom
/** Where what was looked at is kept: IndexedDB, never localStorage, which the shelf, filters, saved shops and names need. */
import { beforeEach, describe, expect, it } from 'vitest';
import { Looks, openHistory } from '../src/lib/suggest/history';
import { sampleProduct } from './helpers/fakes';

const KEPT = 'fake-idb:sofa-market:kv:looked-at';
const look = { address: `30402:${'a'.repeat(64)}:vase`, id: 'b'.repeat(64), title: 'Vase', text: 'Vase. Home', at: Date.now(), how: 2 };

describe('the viewing history', () => {
  beforeEach(() => localStorage.clear());

  it('moves what an earlier version kept in localStorage, and keeps nothing there', async () => {
    localStorage.setItem('sofa-market:looked-at', JSON.stringify({ on: true, looks: [look], refused: [] }));
    const looks = new Looks(await openHistory());
    expect(looks.looks.map((l) => l.title)).toEqual(['Vase']);
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
    expect(localStorage.getItem(KEPT)).toMatch(/Vase/);
  });

  it('is there again after a restart, and what is written goes to IndexedDB only', async () => {
    const first = new Looks(await openHistory());
    first.refuse(sampleProduct({ title: 'Vase', description: 'A blue vase' }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
    const again = new Looks(await openHistory());
    expect(again.refused.map((r) => r.title)).toEqual(['Vase']);
  });
});
