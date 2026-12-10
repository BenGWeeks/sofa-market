/**
 * What a relay may send for a question that asks for limits (reviews, comments): charged before
 * the relay library reads (parses) any of it, rejected messages too. The real relay code, on
 * pretend sockets.
 */
import { generateSecretKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signed } from './helpers/fakes';
import { FakeSocket, setRelays, type FakeRelay } from './helpers/relays';

const budget = { maxFrameChars: 64 * 1024, maxMessages: 50, maxChars: 400_000 };
const someone = generateSecretKey();
const good = signed(someone, 31555, [['d', 'a:x'], ['rating', '1', 'thumb']], 'fine');
const frame = (sub: string, ev: object) => JSON.stringify(['EVENT', sub, ev]);

describe('limits charged before reading', () => {
  let parsed: string[], closes: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeSocket;
    parsed = []; closes = [];
    const parse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => { if (typeof text === 'string' && text.includes('"EVENT"')) parsed.push(text); return parse(text, reviver); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  let n = 0;
  const ask = async (relay: FakeRelay, ingress?: typeof budget) => {
    const host = `r${++n}.example`; // a new connection each time (the pool keeps them)
    setRelays({ [host]: { ...relay, closed: (sub) => closes.push(sub) } });
    const { queryRelays } = await import('../src/lib/nostr/relays');
    const r = queryRelays([`wss://${host}`], { kinds: [31555], '#d': ['a:x'] }, ingress ? { ingress } : {});
    const settled = r.then((events) => events, () => []); // all junk is no answer at all
    await vi.advanceTimersByTimeAsync(6000);
    return settled;
  };

  it('drops a message over the size limit unread, and still reads the rest', async () => {
    const huge = { ...good, id: 'a'.repeat(64), content: 'x'.repeat(100_000) };
    const got = await ask({ events: [], after: 5, frames: (sub) => [frame(sub, huge), frame(sub, good)] }, budget);
    expect(got.map((e) => e.id)).toEqual([good.id]);
    expect(parsed.some((t) => t.length > budget.maxFrameChars)).toBe(false);
  });

  it('counts junk too, and once the budget is spent closes the question unread', async () => {
    // Messages the library would reject (bad ids and signatures): each still costs one.
    const junk = Array.from({ length: 400 }, (_, i) => ({ ...good, id: i.toString(16).padStart(64, '0') }));
    await ask({ events: [], after: 5, frames: (sub) => junk.map((ev) => frame(sub, ev)) }, budget);
    expect(parsed.length).toBeLessThanOrEqual(budget.maxMessages);
    expect(closes).toHaveLength(1);
  });

  it('leaves questions that don’t ask for limits as they were', async () => {
    const huge = { ...good, id: 'a'.repeat(64), content: 'x'.repeat(100_000) };
    await ask({ events: [], after: 5, frames: (sub) => [frame(sub, huge)] });
    expect(parsed.some((t) => t.length > budget.maxFrameChars)).toBe(true);
  });
});
