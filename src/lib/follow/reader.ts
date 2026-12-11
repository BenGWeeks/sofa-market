/**
 * Follow's own reader (FOLLOWING): one question to the relays, read-only, that says how each relay
 * answered. Ported from Sofa Live's SocketReader (its one-shot query; Follow needs no subscriptions).
 * The catalogue's reader (../nostr/query) can't say which relay finished and which was cut short,
 * and Follow refuses to change a list unless every relay that must answer has (see change.ts).
 *
 * Everything from a relay is untrusted. Budgets are kept while it arrives: events per relay,
 * characters from all relays, the size of one message, and time. A message that is not text, or
 * too big, is never parsed. What comes out is only event-shaped: callers still check what kind
 * it is, whose it is and its signature (signedEvent) before using it.
 */
import type { Filter } from 'nostr-tools/filter';
import { verifyEvent, type Event } from 'nostr-tools/pure';

/** Events taken from one relay for one question. */
export const MAX_EVENTS_PER_RELAY = 300;
/** Characters taken from all relays for one question. */
export const MAX_RECEIVED_CHARS = 3_000_000;
/** One relay message longer than this is dropped unparsed. */
export const MAX_MESSAGE_CHARS = 64_000;
/** The most tags one event may have. */
export const MAX_TAGS = 2000;
/** How long a question waits for the relays. */
export const QUERY_WAIT_MS = 6000;
/** A message of any kind costs at least this much of the character budget. */
const MESSAGE_COST = 64;
/** A relay may send this many messages more than its event budget (notices and the like). */
const SPARE_MESSAGES = 20;

export interface QueryOptions {
  maxWaitMs?: number;
  /** Abort: every connection is closed at once and the query rejects. */
  signal?: AbortSignal;
  maxEventsPerRelay?: number;
  maxChars?: number;
  /** One message longer than this is dropped unparsed (default MAX_MESSAGE_CHARS). */
  maxMessageChars?: number;
  /** An event with more tags than this is dropped (default MAX_TAGS). */
  maxTags?: number;
  /** Told of each event as it arrives (not yet checked), so nothing that arrived is lost to a stop or a cut. */
  onEvent?: (e: Event) => void;
}

export interface QueryResult {
  /** Event-shaped objects the relays sent (not yet checked). */
  events: Event[];
  /** At least one relay finished the question (its EOSE, or its event budget). */
  complete: boolean;
  /** Relays that said they had sent everything (a real EOSE: not a budget cut or the time limit). */
  eose: number;
  /**
   * Messages for this question that were dropped (too big, not JSON, not text, or not an event
   * within the caps), and relays cut off part way through an answer (by a cap on messages,
   * events or all characters, or a lost connection): what they had still to send was not read.
   * A relay the time limit ends is not a drop: it hasn't answered (no EOSE).
   */
  dropped: number;
  /** Why relays closed the question (CLOSED), as they said it (untrusted, at most 200 characters each). */
  closed?: string[];
}

export interface RelayReader {
  /** Rejects if no relay could be reached, and on abort. */
  query(relays: string[], filters: Filter[], options?: QueryOptions): Promise<QueryResult>;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/** An object with an event's fields, of the right types (nothing checked beyond that). */
export function eventShaped(e: unknown, maxTags = MAX_TAGS): e is Event {
  const v = e as Event;
  return !!v && typeof v === 'object' && typeof v.id === 'string' && HEX64.test(v.id) && typeof v.pubkey === 'string' && HEX64.test(v.pubkey)
    && typeof v.sig === 'string' && HEX128.test(v.sig) && Number.isSafeInteger(v.kind) && Number.isSafeInteger(v.created_at)
    && typeof v.content === 'string' && Array.isArray(v.tags) && v.tags.length <= maxTags
    && v.tags.every((t) => Array.isArray(t) && t.length <= 20 && t.every((x) => typeof x === 'string'));
}

/**
 * Is the signature good? Checked on a fresh copy of the event's own fields, so no "already
 * verified" mark carried over from elsewhere is trusted.
 */
export const signedEvent = ({ id, pubkey, created_at, kind, tags, content, sig }: Event): boolean => {
  try { return verifyEvent({ id, pubkey, created_at, kind, tags: JSON.parse(JSON.stringify(tags)) as string[][], content, sig }); } catch { return false; }
};

export const abortError = (signal?: AbortSignal): Error => (signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));

const subId = () => `f${Math.random().toString(36).slice(2, 10)}`;

function shut(ws: WebSocket, sub: string): void {
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify(['CLOSE', sub]));
    ws.close();
  } catch { /* already closed */ }
}

/**
 * Parse one relay message within the budgets: the [type, sub, payload] array; null if it is for
 * another question; 'dropped' if it couldn't be read (too big, or not JSON).
 */
function readMessage(data: unknown, sub: string, maxChars = MAX_MESSAGE_CHARS): unknown[] | null | 'dropped' {
  if (typeof data !== 'string' || data.length > maxChars) return 'dropped';
  let msg: unknown;
  try { msg = JSON.parse(data); } catch { return 'dropped'; }
  return Array.isArray(msg) && msg[1] === sub ? msg : null;
}

/** wss:// relays only: anything else is never connected to. */
export const relayAllowed = (url: string): boolean => {
  try { const u = new URL(url); return u.protocol === 'wss:' && !u.username && !u.password; } catch { return false; }
};

/**
 * The real one: plain WebSockets, one REQ per relay, no AUTH and no reconnecting.
 * `WS`: for tests; the page's own WebSocket otherwise (looked up when asked).
 */
export class SocketReader implements RelayReader {
  #WS: typeof WebSocket | undefined;

  constructor(WS?: typeof WebSocket) {
    this.#WS = WS;
  }

  query(relays: string[], filters: Filter[], { maxWaitMs = QUERY_WAIT_MS, signal, maxEventsPerRelay = MAX_EVENTS_PER_RELAY, maxChars = MAX_RECEIVED_CHARS, maxMessageChars = MAX_MESSAGE_CHARS, maxTags = MAX_TAGS, onEvent }: QueryOptions = {}): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
      if (signal?.aborted) { reject(abortError(signal)); return; }
      const WS = this.#WS ?? globalThis.WebSocket;
      const targets = relays.filter(relayAllowed);
      const events: Event[] = [];
      const sockets: WebSocket[] = [];
      const sub = subId();
      let chars = 0, opened = 0, finished = 0, eose = 0, dropped = 0, pending = targets.length, settled = false;
      const closed: string[] = [];
      /** Relays that have begun to answer (sent an event) and not finished: cut off by the budget, they count as a drop. */
      const answering = new Set<WebSocket>();
      /** Ends the question. The time limit: relays still answering simply haven't answered (no EOSE). The budget: they are cut off, a drop. */
      const finish = (error?: Error, budget = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (budget) dropped += answering.size;
        signal?.removeEventListener('abort', onAbort);
        for (const ws of sockets) shut(ws, sub);
        if (error) reject(error);
        else if (!opened) reject(new Error('No relay answered'));
        else resolve({ events, complete: finished > 0, eose, dropped, closed });
      };
      const onAbort = () => finish(abortError(signal));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(), maxWaitMs);
      const relayDone = () => { if (--pending <= 0) finish(); };
      for (const url of targets) {
        let ws: WebSocket;
        try { ws = new WS(url); } catch { relayDone(); continue; }
        sockets.push(ws);
        let count = 0, messages = 0, ended = false;
        const end = () => { if (ended) return; ended = true; answering.delete(ws); shut(ws, sub); relayDone(); };
        const cut = () => { if (!ended) { dropped++; end(); } };
        ws.onopen = () => {
          opened++;
          try { ws.send(JSON.stringify(['REQ', sub, ...filters])); } catch { end(); }
        };
        // The connection lost part way through an answer: what it still had to send was not read (a drop).
        ws.onerror = () => { if (answering.has(ws)) cut(); else end(); };
        ws.onclose = () => { if (answering.has(ws)) cut(); else end(); };
        ws.onmessage = (m: MessageEvent) => {
          if (ended || settled) return;
          if (typeof m.data !== 'string') { cut(); return; } // relays speak text: not one to read
          chars += Math.max(MESSAGE_COST, m.data.length);
          if (chars > maxChars) { answering.add(ws); finish(undefined, true); return; } // what it held is not read: a drop, not a quiet end
          if (++messages > maxEventsPerRelay + SPARE_MESSAGES) { cut(); return; }
          const msg = readMessage(m.data, sub, maxMessageChars);
          if (msg === 'dropped') { dropped++; return; }
          if (!msg) return;
          if (msg[0] === 'EVENT') {
            answering.add(ws); // begun to answer (a notice or AUTH alone is not an answer)
            if (eventShaped(msg[2], maxTags)) {
              events.push(msg[2]);
              try { onEvent?.(msg[2]); } catch { /* the caller's own trouble */ }
            } else dropped++;
            if (++count >= maxEventsPerRelay) { finished++; cut(); }
          } else if (msg[0] === 'EOSE') { finished++; eose++; end(); }
          else if (msg[0] === 'CLOSED') { closed.push(typeof msg[2] === 'string' ? msg[2].slice(0, 200) : ''); end(); }
        };
      }
      if (!targets.length) finish();
    });
  }
}
