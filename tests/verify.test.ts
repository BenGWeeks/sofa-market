import { generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { checkedOnce } from '../src/lib/nostr/verify';
import { signed } from './helpers/fakes';

describe('checking signatures once', () => {
  const copy = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const ev = copy(signed(generateSecretKey(), 1, [['t', 'a']], 'hello'));

  it('checks the same event only the first time', () => {
    const slow = vi.fn((e: typeof ev) => verifyEvent(copy(e))), check = checkedOnce(slow);
    for (let i = 0; i < 5; i++) expect(check(copy(ev))).toBe(true);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('is not fooled by anything that borrows a checked id or signature', () => {
    const check = checkedOnce((e) => verifyEvent(copy(e)));
    expect(check(copy(ev))).toBe(true);
    const other = signed(generateSecretKey(), 1, [], 'other');
    for (const change of [{ content: 'bye' }, { tags: [] }, { pubkey: other.pubkey }, { created_at: 1 }, { kind: 5 }, { sig: other.sig }, { id: other.id }, { sig: undefined }, { tags: 'x' }]) expect(check({ ...copy(ev), ...change } as never), JSON.stringify(change)).toBe(false);
    expect(check(copy(ev))).toBe(true);
  });

  it('checks a bad one again every time, and remembers a fixed number', () => {
    const slow = vi.fn((e: typeof ev) => verifyEvent(copy(e))), check = checkedOnce(slow, 1);
    const bad = { ...copy(ev), content: 'x' };
    check(bad); check(bad);
    expect(slow).toHaveBeenCalledTimes(2);
    check(copy(ev)); check(copy(signed(generateSecretKey(), 1, [], 'next'))); check(copy(ev));
    expect(slow).toHaveBeenCalledTimes(5);
  });
});
