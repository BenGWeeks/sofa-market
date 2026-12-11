import type { NostrEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GRACE_MS, KEY_WAIT_MS, MAX_EVENT_CHARS, MAX_PER_RELAY, MAX_WAIT_MS, RelaysDownError, makeQuery, sizeOf, tidy, type Connect } from '../src/lib/nostr/query';
import { Bounded } from '../src/lib/bounded';

const ev = (id: string): NostrEvent => ({ id, kind: 1, pubkey: 'p', created_at: 1, tags: [], content: '', sig: '' });
/** Each relay: [delay before it answers, what it has], 'down' (refuses) or 'silent' (never answers). */
type Plan = [number, string[]] | 'down' | 'silent';
let closed = 0;
const net = (plan: Record<string, Plan>): Connect => async (url) => {
  const p = plan[url]!;
  if (p === 'down') throw new Error('refused');
  return { subscribe: (_f, on) => { if (p !== 'silent') setTimeout(() => { p[1].forEach((id) => on.onevent(ev(id))); on.oneose(); }, p[0]); return { close: () => { closed++; } }; } };
};
beforeEach(() => { closed = 0; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function run(plan: Record<string, Plan>, options = {}) {
  const t0 = Date.now();
  const result = makeQuery(net(plan))(Object.keys(plan), { kinds: [1] }, options).then((r) => ({ ids: r.map((e) => e.id).sort(), took: Date.now() - t0 }), (error: unknown) => ({ error, took: Date.now() - t0 }));
  await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
  return result;
}

describe('reading from several relays', () => {
  it('merges what they have and finishes when all have answered', async () => {
    expect(await run({ a: [100, ['1', '2']], b: [300, ['2', '3']] })).toEqual({ ids: ['1', '2', '3'], took: 300 });
    expect(closed).toBe(2);
  });

  it('lets the connection skip checking events it already has', async () => {
    const asked: boolean[] = [];
    const connect: Connect = async (url) => ({ subscribe: (_f, on) => { setTimeout(() => { asked.push(on.alreadyHaveEvent('1')); on.onevent(ev('1')); asked.push(on.alreadyHaveEvent('1')); on.oneose(); }, url === 'a' ? 10 : 20); return { close() {} }; } });
    const r = makeQuery(connect)(['a', 'b'], { kinds: [1] });
    await vi.advanceTimersByTimeAsync(50);
    expect(await r).toHaveLength(1);
    expect(asked).toEqual([false, true, true, true]);
  });

  it('hands events over as they arrive, each once', async () => {
    const seen: string[] = [];
    await run({ a: [100, ['1']], b: [200, ['1', '2']] }, { onEvent: (e: NostrEvent) => seen.push(e.id) });
    expect(seen).toEqual(['1', '2']);
  });

  it('does not wait for one slow relay, but gives it a moment', async () => {
    expect(await run({ a: [100, ['1']], b: [200, []], c: 'silent' })).toEqual({ ids: ['1'], took: 200 + GRACE_MS });
    expect(await run({ a: [100, ['1']], b: [200, []], c: [600, ['late']] })).toEqual({ ids: ['1', 'late'], took: 600 });
  });

  it('does not count a relay that is down among those to wait for', async () => {
    expect(await run({ a: [100, ['1']], b: [200, []], c: 'down', d: 'silent' })).toEqual({ ids: ['1'], took: 200 + GRACE_MS });
  });

  it('can go ahead after the first relay that has something', async () => {
    const plan: Record<string, Plan> = { empty: [10, []], a: [100, ['1']], b: [400, ['2']], c: [4000, ['3']], d: 'silent', e: 'silent' };
    expect(await run(plan, { first: (found: NostrEvent[]) => found.length > 0 })).toEqual({ ids: ['1', '2'], took: 100 + GRACE_MS });
  });

  it('stops soon after there is enough', async () => {
    let n = 0;
    expect((await run({ a: [50, ['1']], b: 'silent', c: 'silent' }, { onEvent: () => n++, enough: () => n >= 1 })).took).toBe(50 + GRACE_MS);
  });

  it('gives the relays that matter most longer, and says which didn’t answer', async () => {
    const missing: string[][] = [];
    const options = { key: ['m1', 'm2'], onDone: (_all: NostrEvent[], r: string[]) => missing.push(r) };
    expect(await run({ m1: [300, ['1']], m2: [1500, ['2']], g: [100, ['3']], h: [200, []], i: 'silent' }, options)).toEqual({ ids: ['1', '2', '3'], took: 1500 + GRACE_MS });
    expect(await run({ m1: [300, ['1']], m2: 'silent', g: [100, ['3']] }, options)).toEqual({ ids: ['1', '3'], took: 300 + KEY_WAIT_MS });
    expect(await run({ m1: 'down', m2: 'down', g: [100, ['3']] }, options)).toEqual({ ids: ['3'], took: 100 });
    expect(missing).toEqual([[], ['m2'], ['m1', 'm2']]);
  });

  it('a list answers at once, then reads on until every relay has answered or run out of time', async () => {
    const done: [string[], string[]][] = [];
    const options = { first: (found: NostrEvent[]) => found.length > 0, key: ['m1', 'm2'], onDone: (all: NostrEvent[], r: string[]) => done.push([all.map((e) => e.id).sort(), r]) };
    expect(await run({ m1: [300, ['1']], m2: [1500, ['2']], g: [100, ['3']] }, options)).toEqual({ ids: ['1', '3'], took: 100 + GRACE_MS });
    expect(await run({ m1: [300, ['1']], m2: 'silent', g: [100, ['3']] }, options)).toEqual({ ids: ['1', '3'], took: 100 + GRACE_MS });
    expect(done).toEqual([[['1', '2', '3'], []], [['1', '3'], ['m2']]]);
    expect(closed).toBe(6);
    // A relay long after the marketplaces' own still counts.
    expect(await run({ m1: [300, ['1']], m2: [400, []], g: [4500, ['3']] }, options)).toEqual({ ids: ['1'], took: 300 + GRACE_MS });
    expect(done.at(-1)).toEqual([['1', '3'], []]);
    // Others having nothing says nothing about the marketplaces: wait for those.
    expect(await run({ m1: [1500, ['1']], m2: [1600, ['2']], g: [100, []], h: [100, []], i: [100, []] }, options)).toEqual({ ids: ['1', '2'], took: 1600 });
  });

  it('gives no early answer for events that won’t be shown, nor an empty one while a relay may still answer', async () => {
    const first = (found: NostrEvent[]) => found.some((e) => e.id === 'good');
    expect(await run({ a: [10, ['hidden']], b: [20, []], m: [1200, ['good']] }, { first, key: ['m'] })).toEqual({ ids: ['good', 'hidden'], took: 1200 });
    expect(await run({ a: [10, ['hidden']], b: [20, []], m: [1200, ['good']], c: 'silent' }, { first, key: ['m'] })).toEqual({ ids: ['good', 'hidden'], took: 1200 + GRACE_MS });
    expect(await run({ a: [10, ['hidden']], b: [20, []], m: [30, []], c: 'silent' }, { first, key: ['m'] })).toEqual({ ids: ['hidden'], took: MAX_WAIT_MS });
  });

  it('finishes, with nothing, when there are no relays to ask', async () => {
    const onDone = vi.fn();
    expect(await run({}, { first: () => false, onDone })).toEqual({ ids: [], took: 0 });
    expect(onDone).toHaveBeenCalledWith([], [], true, true);
  });

  it('general relays having nothing proves nothing while the marketplaces’ own are down', async () => {
    const general: Record<string, Plan> = { a: [10, []], b: [20, []], c: [30, []], d: [40, []] };
    expect((await run({ m1: 'down', m2: 'down', ...general }, { key: ['m1', 'm2'] }) as { error: unknown }).error).toBeInstanceOf(RelaysDownError);
    expect(await run({ m1: [10, []], m2: 'down', ...general }, { key: ['m1', 'm2'] })).toMatchObject({ ids: [] });
  });

  it('takes no more from a relay than it asked for, and nothing absurdly big', async () => {
    const ids = (n: number, p = '') => Array.from({ length: n }, (_, i) => `${p}${i}`);
    const ask = async (filter: Filter, plan: Record<string, Plan>) => { const r = makeQuery(net(plan))(Object.keys(plan), filter); await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1); return (await r).length; };
    expect(await ask({ kinds: [1], limit: 20 }, { flood: [10, ids(5000, 'x')], ok: [20, ids(20)] })).toBe(40);
    expect(await ask({ kinds: [1] }, { flood: [10, ids(5000)] })).toBe(MAX_PER_RELAY);
    expect(sizeOf({ content: 'abc', tags: [['t', 'ab']] })).toBe(8);
    expect(sizeOf({ content: 'x'.repeat(MAX_EVENT_CHARS + 1), tags: [] })).toBe(Infinity);
    expect(sizeOf({ content: '', tags: Array.from({ length: 6000 }, () => ['t']) })).toBe(Infinity);
    const huge: Connect = async () => ({ subscribe: (_f, on) => { setTimeout(() => { on.onevent({ ...ev('big'), content: 'x'.repeat(MAX_EVENT_CHARS + 1) }); on.onevent(ev('ok')); on.oneose(); }, 5); return { close() {} }; } });
    const r = makeQuery(huge)(['a'], { kinds: [1] });
    await vi.advanceTimersByTimeAsync(10);
    expect((await r).map((e) => e.id)).toEqual(['ok']);
  });

  it('tells "nobody answered" from "there is nothing"', async () => {
    const dead = await run({ a: 'down', b: 'down', c: 'silent' });
    expect((dead as { error: unknown }).error).toBeInstanceOf(RelaysDownError);
    // One working relay out of three having nothing proves nothing either.
    expect((await run({ a: [10, []], b: 'down', c: 'down' }) as { error: unknown }).error).toBeInstanceOf(RelaysDownError);
    expect(await run({ a: [10, []], b: [20, []], c: 'down' })).toMatchObject({ ids: [] });
    // But whatever did arrive is always worth showing.
    expect(await run({ a: [10, ['1']], b: 'down', c: 'down' })).toMatchObject({ ids: ['1'] });
    expect(await run({})).toMatchObject({ ids: [] });
  });
});

describe('what relays are asked never depends on the order things were seen in', () => {
  it('sends every list in a filter without repeats, in one order', () => {
    expect(tidy({ kinds: [30402, 0, 30402], authors: ['c', 'a', 'b', 'a'], ids: ['2', '1'], '#a': ['z', 'y'], '#d': ['q', 'p', 'q'], limit: 5 }))
      .toEqual({ kinds: [0, 30402], authors: ['a', 'b', 'c'], ids: ['1', '2'], '#a': ['y', 'z'], '#d': ['p', 'q'], limit: 5 });
  });

  it('a cache read changes nothing: not what is kept, nor the order', () => {
    const b = new Bounded<string, number>(2);
    b.set('a', 1); b.set('b', 2);
    b.get('a');
    expect(b.entries()).toEqual([['a', 1], ['b', 2]]);
    b.set('c', 3);
    expect(b.entries()).toEqual([['b', 2], ['c', 3]]);
  });
});

describe('a budget, for strangers’ content', () => {
  /** Each relay sends these, in order: an event id, or 'bad' for one the library turned away. */
  /** 'silent': never answers; 'endless': sends one event and never says it has finished. */
  const flood = (plan: Record<string, string[] | 'silent' | 'endless'>, closes: string[]): Connect => async (url) => ({
    subscribe: (_f, on) => {
      const p = plan[url]!;
      if (p === 'endless') setTimeout(() => on.onevent(ev(`${url}1`)), 10);
      else if (p !== 'silent') setTimeout(() => { for (const id of p) { if (id === 'bad') on.oninvalidevent?.({}); else on.onevent(ev(id)); } on.oneose(); }, 10);
      return { close: () => { closes.push(url); } };
    },
  });
  const read = async (plan: Record<string, string[] | 'silent' | 'endless'>, budget: { perRelay: number; total: number }) => {
    const closes: string[] = [];
    let complete: boolean | undefined;
    const r = makeQuery(flood(plan, closes))(Object.keys(plan), { kinds: [1] }, { budget, onDone: (_a, _m, all) => { complete = all; } });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    return { ids: (await r).map((e) => e.id).sort(), complete, closes };
  };

  it('cuts off only the relay that sends too much, rejected events counting too, and says so', async () => {
    const got = await read({ a: ['1', 'bad', 'bad', 'bad', '2'], b: ['3', '4'] }, { perRelay: 3, total: 100 });
    expect(got.ids).toEqual(['1', '3', '4']); // b's answer is all there
    expect(got.complete).toBe(false);
    expect(got.closes[0]).toBe('a'); // closed at once, before the others
  });

  it('stops reading once the total is spent, and says so', async () => {
    expect(await read({ a: ['1', '2', '3'], b: ['4', '5', '6'] }, { perRelay: 10, total: 4 })).toMatchObject({ complete: false });
  });

  it('is complete when nothing was cut short, even with a slow relay left behind as usual', async () => {
    expect((await read({ a: ['1', 'bad'], b: ['2'] }, { perRelay: 3, total: 100 })).complete).toBe(true);
    expect((await read({ a: ['1'], b: ['2'], c: 'silent' }, { perRelay: 3, total: 100 })).complete).toBe(true);
  });

  it('is cut short when no relay finished, even if something came', async () => {
    expect(await read({ a: 'endless', b: 'silent' }, { perRelay: 3, total: 100 })).toMatchObject({ ids: ['a1'], complete: false });
  });

  /** Each relay: when it starts, and what it sends (one call each), then whether it ends. */
  type Step = { at: number; send: ((on: RelayLikeSub[1]) => void)[]; eose?: boolean };
  type RelayLikeSub = Parameters<Awaited<ReturnType<Connect>>['subscribe']>;
  const scripted = (plan: Record<string, Step>, closes: string[]): Connect => async (url) => ({
    subscribe: (_f, on) => {
      const p = plan[url]!;
      setTimeout(() => { for (const s of p.send) s(on); if (p.eose !== false) on.oneose(); }, p.at);
      // As nostr-tools does: closing a subscription calls its onclose at once.
      return { close: () => { closes.push(url); on.onclose?.(); } };
    },
  });
  const deliver = (id: string) => (on: RelayLikeSub[1]) => on.onevent(ev(id));
  const ask = async (plan: Record<string, Step>, budget: { perRelay: number; total: number; maxContent?: number }) => {
    const closes: string[] = [];
    let complete: boolean | undefined;
    const r = makeQuery(scripted(plan, closes))(Object.keys(plan), { kinds: [1] }, { budget, onDone: (_a, _m, all) => { complete = all; } });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    return { ids: (await r).map((e) => e.id).sort(), complete, closes };
  };

  it('charges every delivery once, a duplicate the library didn’t spot by its id too', async () => {
    // Allowed two; the same event delivered three times is three.
    const got = await ask({ a: { at: 10, send: [deliver('1'), deliver('1'), deliver('1')] }, b: { at: 10, send: [deliver('2')] } }, { perRelay: 2, total: 100 });
    expect(got.complete).toBe(false);
    // One already found and spotted by its id costs one too: not once there and once again.
    let spotted = 0;
    const once = await ask({ a: { at: 10, send: [deliver('1'), (on) => { if (on.alreadyHaveEvent('1')) spotted++; }] } }, { perRelay: 2, total: 100 });
    expect([spotted, once.complete]).toEqual([1, true]);
  });

  it('closes a relay it cut off once, and doesn’t take it for an answer: the others still get their time', async () => {
    const flood = Array.from({ length: 5 }, (_, i) => deliver(`x${i}`));
    const got = await ask({ a: { at: 10, send: flood, eose: false }, b: { at: 100, send: [deliver('b')] }, c: { at: 950, send: [deliver('c')] } }, { perRelay: 3, total: 100 });
    expect(got.ids).toEqual(['b', 'c', 'x0', 'x1', 'x2']);
    expect(got.closes.filter((u) => u === 'a')).toHaveLength(1);
    expect(got.complete).toBe(false);
  });

  it('closes the last relay to be cut off once, even though that ends the question', async () => {
    const flood = Array.from({ length: 5 }, (_, i) => deliver(`x${i}`));
    const got = await ask({ a: { at: 10, send: flood, eose: false } }, { perRelay: 3, total: 100 });
    expect(got.closes).toEqual(['a']);
    expect(got.complete).toBe(false);
  });

  it('a cut relay’s own close (which calls onclose at once) neither ends a healthy peer early nor hides the cut', async () => {
    const flood = Array.from({ length: 5 }, (_, i) => deliver(`x${i}`));
    // The peer answers 50 ms after the cut: still kept.
    const later = await ask({ a: { at: 10, send: flood, eose: false }, b: { at: 60, send: [deliver('b')] } }, { perRelay: 3, total: 100 });
    expect(later.ids).toContain('b');
    expect(later.complete).toBe(false);
    // The peer finished first and the last relay is cut: still not complete.
    const before = await ask({ b: { at: 5, send: [deliver('b')] }, a: { at: 10, send: flood, eose: false } }, { perRelay: 3, total: 100 });
    expect(before.ids).toContain('b');
    expect(before.complete).toBe(false);
  });

  it('without a budget, a key relay sending more than asked is still a whole answer', async () => {
    const closes: string[] = [];
    let result: { complete?: boolean; missing?: string[] } = {};
    const r = makeQuery(scripted({ a: { at: 10, send: [deliver('1'), deliver('2')], eose: false } }, closes))(['a'], { kinds: [1], limit: 1 }, { key: ['a'], onDone: (_a, missing, all) => { result = { complete: all, missing }; } });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    expect((await r).map((e) => e.id)).toEqual(['1']);
    expect(result).toEqual({ complete: true, missing: [] });
    expect(closes).toEqual(['a']);
  });

  const big = (i: number, chars = 250_000) => (on: RelayLikeSub[1]) => on.onevent({ ...ev(`big${i}`), content: 'x'.repeat(chars) });

  it('has no shared size ceiling, but drops what is too big to use, after counting it', async () => {
    // 27.5 MB, every event over the limit: none kept, each one counted (so the relay is cut off).
    const huge = await ask({ a: { at: 10, send: Array.from({ length: 110 }, (_, i) => big(i)) }, b: { at: 10, send: [deliver('b')] } }, { perRelay: 100, total: 1500, maxContent: 64_000 });
    expect(huge.ids).toEqual(['b']);
    expect(huge.complete).toBe(false);
    // Within the limit, as many as the counts allow, past any size ceiling.
    const fine = await ask({ a: { at: 10, send: Array.from({ length: 110 }, (_, i) => big(i)) } }, { perRelay: 300, total: 1500 });
    expect(fine.ids).toHaveLength(110);
    const small = await ask({ a: { at: 10, send: [big(1, 64_000), big(2, 64_001)] } }, { perRelay: 300, total: 1500, maxContent: 64_000 });
    expect(small.ids).toEqual(['big1']);
  });

  it('with no relay to ask, is not a whole answer', async () => {
    let complete: boolean | undefined;
    await makeQuery(scripted({}, []))([], { kinds: [1] }, { budget: { perRelay: 3, total: 10 }, onDone: (_a, _m, all) => { complete = all; } });
    expect(complete).toBe(false);
  });
});

describe('an ordinary question (no budget)', () => {
  it('says it was cut short when the size ceiling ended it', async () => {
    const event = (i: number): NostrEvent => ({ ...ev(`e${i}`), content: 'x'.repeat(250_000) });
    const connect: Connect = async (url) => ({
      subscribe: (_f, on) => { setTimeout(() => { if (url === 'a') on.onevent(ev('a1')); else for (let i = 0; i < 110; i++) on.onevent(event(i)); if (url === 'a') on.oneose(); }, url === 'a' ? 5 : 10); return { close() {} }; },
    });
    let complete: boolean | undefined;
    const r = makeQuery(connect)(['a', 'b'], { kinds: [1] }, { onDone: (_a, _m, all) => { complete = all; } });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    expect((await r).length).toBeLessThan(111);
    expect(complete).toBe(false);
  });
});
