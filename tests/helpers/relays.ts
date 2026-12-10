/** Pretend relays on pretend WebSockets: each answers every question after its own delay. Nothing leaves the test. */
import type { Filter } from 'nostr-tools/filter';
import { matchFilter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';

export interface FakeRelay { events: NostrEvent[]; /** Takes messages (and keeps them in `events`). */ writable?: boolean; /** Keeps messages, but its answer never comes back. */ ackLost?: boolean; /** ms, or 'silent' (connects, never answers) or 'down'. */ after: number | 'silent' | 'down' | ((f: Filter) => number | 'silent') }

let relays: Record<string, FakeRelay> = {};

/**
 * By host name; any other host connects and has nothing. Install `FakeSocket` before the app loads:
 * the relay library keeps the first WebSocket class it sees, so the relays are swapped, not the class.
 */
export const setRelays = (r: Record<string, FakeRelay>): void => { relays = r; };

/** How many fake sockets are connected now, by host. */
export const liveSockets = new Map<string, number>();

export const FakeSocket = class {
  static OPEN = 1;
  #host: string;
  readyState = 0;
  onopen?: () => void; onclose?: (e: unknown) => void; onerror?: (e: unknown) => void; onmessage?: (e: { data: string }) => void;
  #relay: FakeRelay;
  constructor(url: string) {
    this.#host = new URL(url).hostname;
    this.#relay = relays[this.#host] ?? { events: [], after: 1 };
    setTimeout(() => { if (this.#relay.after === 'down') { this.readyState = 3; this.onerror?.({}); this.onclose?.({}); } else { this.readyState = 1; liveSockets.set(this.#host, (liveSockets.get(this.#host) ?? 0) + 1); this.onopen?.(); } }, 0);
  }
  send(text: string) {
    const message = JSON.parse(text) as [string, NostrEvent];
    if (message[0] === 'EVENT') {
      const ev = message[1], ok = !!this.#relay.writable || !!this.#relay.ackLost;
      if (ok && !this.#relay.events.some((e) => e.id === ev.id)) this.#relay.events.push(ev);
      if (this.#relay.ackLost) return;
      setTimeout(() => this.onmessage?.({ data: JSON.stringify(['OK', ev.id, ok, ok ? '' : 'blocked: read only']) }), 1);
      return;
    }
    const [type, id, ...filters] = JSON.parse(text) as [string, string, ...Filter[]];
    if (type !== 'REQ') return;
    const { after } = this.#relay, wait = typeof after === 'function' ? after(filters[0]!) : after;
    if (typeof wait !== 'number') return;
    setTimeout(() => {
      const found = this.#relay.events.filter((e) => filters.some((f) => matchFilter(f, e))).sort((a, b) => b.created_at - a.created_at).slice(0, filters[0]!.limit);
      for (const e of found) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    }, wait);
  }
  close() { if (this.readyState === 1) liveSockets.set(this.#host, liveSockets.get(this.#host)! - 1); this.readyState = 3; this.onclose?.({}); }
} as unknown as typeof WebSocket;
