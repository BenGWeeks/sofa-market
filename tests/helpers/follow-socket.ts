/** A WebSocket stand-in for Follow's tests (the reader, the publisher and phone signing), from Sofa Live. */
/** Enough of a WebSocket for nostr-tools: handlers set as properties are listeners, as in a browser. */
export class FakeSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  static all: FakeSocket[] = [];
  static onSend: ((ws: FakeSocket, msg: unknown[]) => void) | null = null;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  url: string;
  readyState = 0;
  sent: unknown[][] = [];
  #handlers = new Map<string, EventListener>();
  constructor(url: string | URL) {
    super();
    this.url = String(url);
    FakeSocket.all.push(this);
    setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event('open')); } }, 0);
  }
  #prop(name: string, fn: EventListener | null) {
    const old = this.#handlers.get(name);
    if (old) this.removeEventListener(name, old);
    if (fn) { this.#handlers.set(name, fn); this.addEventListener(name, fn); } else this.#handlers.delete(name);
  }
  set onopen(fn: EventListener | null) { this.#prop('open', fn); }
  set onmessage(fn: EventListener | null) { this.#prop('message', fn); }
  set onclose(fn: EventListener | null) { this.#prop('close', fn); }
  set onerror(fn: EventListener | null) { this.#prop('error', fn); }
  send(data: string) {
    if (this.readyState !== 1) return; // a closed socket drops what is sent, as a browser's does
    const msg = JSON.parse(data) as unknown[];
    this.sent.push(msg);
    FakeSocket.onSend?.(this, msg);
  }
  close() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  receive(msg: unknown[] | string) {
    if (this.readyState !== 1) return;
    this.dispatchEvent(new MessageEvent('message', { data: typeof msg === 'string' ? msg : JSON.stringify(msg) }));
  }
  /** The subscriptions it was asked for and not told to close. */
  get openSubs(): string[] {
    const subs = new Set<string>();
    for (const m of this.sent) { if (m[0] === 'REQ') subs.add(m[1] as string); if (m[0] === 'CLOSE') subs.delete(m[1] as string); }
    return this.readyState === 1 ? [...subs] : [];
  }
}
