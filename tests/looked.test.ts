// @vitest-environment jsdom
/** Where what was looked at is kept: IndexedDB, never localStorage, which the shelf, filters, saved shops and names need. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Looks, OPEN_MS, openHistory } from '../src/lib/suggest/history';
import { sampleProduct } from './helpers/fakes';

const KEPT = 'fake-idb:sofa-market:kv:looked-at';
const look = { address: `30402:${'a'.repeat(64)}:vase`, id: 'b'.repeat(64), title: 'Vase', text: 'Vase. Home', at: Date.now(), how: 2 };

const fake = () => indexedDB as unknown as { delay: number; fail: boolean };

describe('the viewing history', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { fake().delay = 0; fake().fail = false; vi.useRealTimers(); });

  it('drops, unread, what a development build left in localStorage', async () => {
    localStorage.setItem('sofa-market:looked-at', JSON.stringify({ on: false, looks: [look], refused: [] }));
    const store = await openHistory(), looks = new Looks(store);
    expect([looks.looks, looks.on, store.kept]).toEqual([[], true, true]);
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
  });

  it('is there again after a restart, and what is written goes to IndexedDB only', async () => {
    const first = new Looks(await openHistory());
    first.refuse(sampleProduct({ title: 'Vase', description: 'A blue vase' }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(localStorage.getItem('sofa-market:looked-at')).toBeNull();
    const again = new Looks(await openHistory());
    expect(again.refused.map((r) => r.title)).toEqual(['Vase']);
  });

  it('says it is cleared only once IndexedDB has it so, and that it isn’t when it couldn’t be', async () => {
    const looks = new Looks(await openHistory());
    looks.refuse(sampleProduct({ title: 'Vase', description: 'A blue vase' }));
    expect(await looks.clear()).toBe(true);
    expect(localStorage.getItem(KEPT)).toBeNull();
    looks.refuse(sampleProduct({ title: 'Jug', description: 'A jug' }));
    expect(await looks.clear()).toBe(true);
    // Now the store can't be written: clearing says it couldn't be done.
    looks.refuse(sampleProduct({ title: 'Bowl', description: 'A bowl' }));
    await Promise.resolve();
    fake().fail = true;
    expect(await looks.clear()).toBe(false);
  });

  it('tries a write that failed again, and goes by the last one: a failure earlier doesn’t spoil a clear that works', async () => {
    const looks = new Looks(await openHistory());
    fake().fail = true;
    looks.set(false);
    expect(await looks.saved()).toBe(false);
    // Storage works again: the setting is kept at the next flush, though nothing new was written.
    fake().fail = false;
    expect(await looks.saved()).toBe(true);
    expect(new Looks(await openHistory()).on).toBe(false);
    // Fails, then works again: a clear made then says it is cleared, as it is.
    fake().fail = true; looks.set(true);
    expect(await looks.saved()).toBe(false);
    fake().fail = false;
    expect(await looks.clear()).toBe(true);
    expect(localStorage.getItem(KEPT)).toBeNull();
  });

  it('gives up on a store that doesn’t answer, and keeps what is looked at for this run only', async () => {
    vi.useFakeTimers();
    fake().delay = 60_000;
    let store: Awaited<ReturnType<typeof openHistory>> | undefined;
    void openHistory().then((s) => (store = s));
    await vi.advanceTimersByTimeAsync(OPEN_MS - 10);
    expect(store).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
    expect([store!.load(), store!.kept]).toEqual([null, false]);
    store!.save({ on: true, looks: [look], refused: [] });
    expect(localStorage.getItem(KEPT)).toBeNull();
  });
});
