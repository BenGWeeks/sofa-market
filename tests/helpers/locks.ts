/**
 * Web Locks for tests (jsdom has none): exclusive locks by name, waiting in turn, or
 * `ifAvailable`. One instance shared by two TVs (or windows) is two windows of the same origin.
 */
export class FakeLocks {
  held = new Set<string>();
  #waiting = new Map<string, (() => void)[]>();
  /** How many requests have been made, by name (sign-out and sign-in take the lock too). */
  asked: string[] = [];

  async request(name: string, a: LockOptions | LockGrantedCallback<unknown>, b?: LockGrantedCallback<unknown>): Promise<unknown> {
    const options = typeof a === 'function' ? {} : a;
    const callback = (typeof a === 'function' ? a : b)!;
    this.asked.push(name);
    if (this.held.has(name)) {
      if (options.ifAvailable) return callback(null);
      await new Promise<void>((resolve) => { const q = this.#waiting.get(name) ?? []; q.push(resolve); this.#waiting.set(name, q); });
    }
    this.held.add(name);
    try {
      return await callback({ name, mode: 'exclusive' } as Lock);
    } finally {
      const next = this.#waiting.get(name)?.shift();
      if (next) next(); else this.held.delete(name);
    }
  }

  async query(): Promise<LockManagerSnapshot> { return { held: [...this.held].map((name) => ({ name, mode: 'exclusive' })), pending: [] }; }
}

/** BroadcastChannel for tests: every channel made from one bus hears the others (not itself), a moment later. */
export class FakeBus {
  #members = new Set<EventTarget>();
  channel(): Pick<BroadcastChannel, 'postMessage' | 'addEventListener' | 'close'> {
    const me = new EventTarget();
    this.#members.add(me);
    return {
      postMessage: (data: unknown) => { for (const m of this.#members) if (m !== me) queueMicrotask(() => m.dispatchEvent(new MessageEvent('message', { data }))); },
      addEventListener: ((type: string, fn: EventListener) => me.addEventListener(type, fn)) as BroadcastChannel['addEventListener'],
      close: () => void this.#members.delete(me),
    };
  }
}
