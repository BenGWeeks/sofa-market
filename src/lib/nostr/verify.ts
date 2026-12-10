/**
 * Checking a signature is the slowest thing this app does (about 2 ms), and the same event comes
 * from several relays, for several questions. So each is checked once. An event's id is the hash of
 * everything in it: if that still matches, an event with this id and signature is the one we checked.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { getEventHash } from 'nostr-tools/pure';
import { Bounded } from '../bounded';

export function checkedOnce(check: (ev: NostrEvent) => boolean, max = 12_000): (ev: NostrEvent) => boolean {
  const good = new Bounded<string, string>(max);
  return (ev) => {
    if (typeof ev.sig === 'string' && good.get(ev.id) === ev.sig) {
      try { if (getEventHash(ev) === ev.id) return true; } catch { /* not even an event */ }
    }
    if (!check(ev)) return false;
    good.set(ev.id, ev.sig);
    return true;
  };
}
