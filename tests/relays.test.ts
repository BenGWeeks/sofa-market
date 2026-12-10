import type { NostrEvent } from 'nostr-tools/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GRACE_MS, MAX_WAIT_MS, RelaysDownError, makeQuery, type Connect } from '../src/lib/nostr/query';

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
    expect(await run(plan, { quick: true })).toEqual({ ids: ['1', '2'], took: 100 + GRACE_MS });
  });

  it('stops soon after there is enough', async () => {
    let n = 0;
    expect((await run({ a: [50, ['1']], b: 'silent', c: 'silent' }, { onEvent: () => n++, enough: () => n >= 1 })).took).toBe(50 + GRACE_MS);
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
