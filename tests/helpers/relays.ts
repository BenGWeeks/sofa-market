/** Pretend relays on pretend WebSockets: each answers every question after its own delay. Nothing leaves the test. */
import type { Filter } from 'nostr-tools/filter';
import { matchFilter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';

export interface FakeRelay {
  events: NostrEvent[]; /** ms, or 'silent' (connects, never answers) or 'down'. */ after: number | 'silent' | 'down' | ((f: Filter) => number | 'silent');
  /** Sent as they are (any text at all) in answer to a question, before its events; and told of each CLOSE. */
  frames?: (sub: string, f: Filter) => string[];
  closed?: (sub: string) => void;
}

let relays: Record<string, FakeRelay> = {};

/**
 * By host name; any other host connects and has nothing. Install `FakeSocket` before the app loads:
 * the relay library keeps the first WebSocket class it sees, so the relays are swapped, not the class.
 */
export const setRelays = (r: Record<string, FakeRelay>): void => { relays = r; };

export const FakeSocket = class {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void; onclose?: (e: unknown) => void; onerror?: (e: unknown) => void; onmessage?: (e: { data: string }) => void;
  #relay: FakeRelay;
  constructor(url: string) {
    this.#relay = relays[new URL(url).hostname] ?? { events: [], after: 1 };
    setTimeout(() => { if (this.#relay.after === 'down') { this.readyState = 3; this.onerror?.({}); this.onclose?.({}); } else { this.readyState = 1; this.onopen?.(); } }, 0);
  }
  send(text: string) {
    const [type, id, ...filters] = JSON.parse(text) as [string, string, ...Filter[]];
    if (type === 'CLOSE') this.#relay.closed?.(id);
    if (type !== 'REQ') return;
    const raw = this.#relay.frames?.(id, filters[0]!);
    if (raw?.length) setTimeout(() => { for (const data of raw) if (this.readyState === 1) this.onmessage?.({ data }); }, 1);
    const { after } = this.#relay, wait = typeof after === 'function' ? after(filters[0]!) : after;
    if (typeof wait !== 'number') return;
    setTimeout(() => {
      const found = this.#relay.events.filter((e) => filters.some((f) => matchFilter(f, e))).sort((a, b) => b.created_at - a.created_at).slice(0, filters[0]!.limit);
      for (const e of found) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    }, wait);
  }
  close() { this.readyState = 3; this.onclose?.({}); }
} as unknown as typeof WebSocket;
