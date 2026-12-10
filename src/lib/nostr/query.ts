/**
 * One read from several relays at once. Three things the library's own query doesn't do:
 *  - it hands over events as they arrive, so a page can fill in while slow relays catch up;
 *  - it doesn't wait for the slowest relay: once most of the working ones have answered, the rest
 *    get a moment more (a relay that is down can take 15 seconds to say so);
 *  - it knows the difference between "there is nothing" and "nobody answered".
 */
import type { Filter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';

export interface QueryOptions {
  maxWaitMs?: number;
  onEvent?: (ev: NostrEvent) => void;
  /** For lists that needn't be complete: go ahead soon after the first relay has sent all it has. */
  quick?: boolean;
  /** Stop waiting for stragglers as soon as this says there is enough. */
  enough?: () => boolean;
}
export type Query = (relays: string[], filter: Filter, options?: QueryOptions) => Promise<NostrEvent[]>;

/** Too few relays answered to say that there is nothing to show. */
export class RelaysDownError extends Error {
  constructor() { super('The marketplaces’ relays did not answer.'); }
}

/** The part of a relay connection this needs (so tests can stand in for one). */
export interface RelayLike {
  subscribe(filters: Filter[], on: { onevent: (ev: NostrEvent) => void; oneose: () => void; onclose: () => void; alreadyHaveEvent: (id: string) => boolean; eoseTimeout: number }): { close(): void };
}
export type Connect = (url: string, timeoutMs: number) => Promise<RelayLike>;

export const MAX_WAIT_MS = 5000;
export const GRACE_MS = 700;

export const makeQuery = (connect: Connect): Query => (relays, filter, { maxWaitMs = MAX_WAIT_MS, onEvent, enough, quick = false } = {}) =>
  new Promise((resolve, reject) => {
    if (!relays.length) { resolve([]); return; }
    const found = new Map<string, NostrEvent>();
    const subs: { close(): void }[] = [];
    let answered = 0, ended = 0, over = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      clearTimeout(grace);
      for (const s of subs) s.close();
      if (!found.size && answered * 2 < relays.length) reject(new RelaysDownError());
      else resolve([...found.values()]);
    };
    const limit = setTimeout(finish, maxWaitMs);

    for (const url of relays) {
      let done = false;
      const end = (ok: boolean) => {
        if (done || over) return;
        done = true;
        ended++;
        if (ok) answered++;
        if (ended === relays.length) finish();
        else if (answered * 2 > relays.length - (ended - answered) || (quick && found.size)) grace ??= setTimeout(finish, GRACE_MS);
      };
      connect(url, maxWaitMs).then((relay) => {
        if (over) return;
        const sub = relay.subscribe([filter], {
          onevent: (ev) => {
            if (over || found.has(ev.id)) return;
            found.set(ev.id, ev);
            onEvent?.(ev);
            if (enough?.()) grace ??= setTimeout(finish, GRACE_MS);
          },
          oneose: () => end(true),
          onclose: () => end(false),
          // Checking a signature is the slow part, so don't check the same event once per relay.
          alreadyHaveEvent: (id) => found.has(id),
          // The library would otherwise call a silent relay "finished" after its own timeout.
          eoseTimeout: maxWaitMs + 60_000,
        });
        if (over) sub.close(); else subs.push(sub);
      }).catch(() => end(false));
    }
  });
