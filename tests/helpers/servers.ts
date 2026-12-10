/**
 * Real servers on 127.0.0.1 for the tests that go over the wire: Nostr relays (WebSocket), a
 * payment provider (LNURL) and a phone's signer (NIP-46). Every frame and request is written
 * down, so a test can search what actually left.
 *
 * The app is given made-up public names (wss://….example). They are led here, to local ports; a
 * name that isn't on the list fails, so nothing can get out to a real server by mistake.
 */
import { createHash } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { matchFilters, type Filter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { makeInvoice } from './invoice';

const loopback = (globalThis as unknown as { __loopbackOnly: { WebSocket: typeof WebSocket; fetch: typeof fetch } }).__loopbackOnly;

/** Just enough of RFC 6455 for text messages: reads masked client frames, writes plain ones. */
function textFrames(socket: Duplex, onText: (text: string) => void): (text: string) => void {
  let buffer = Buffer.alloc(0), message = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const final = (buffer[0]! & 0x80) !== 0, opcode = buffer[0]! & 0x0f;
      let length = buffer[1]! & 0x7f, at = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); at = 10; }
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4), data = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (opcode > 2) continue;
      message = Buffer.concat([message, data]);
      if (final) { const text = message.toString('utf8'); message = Buffer.alloc(0); onText(text); }
    }
  });
  return (text) => {
    const data = Buffer.from(text);
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.alloc(data.length < 65536 ? 4 : 10);
    if (data.length >= 126) { head[0] = 0x81; if (data.length < 65536) { head[1] = 126; head.writeUInt16BE(data.length, 2); } else { head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); } }
    if (socket.writable) socket.write(Buffer.concat([head, data]));
  };
}

export interface RelayOptions {
  /** Wants a login (NIP-42) before it answers, or before it takes an event. */
  loginToRead?: boolean;
  /** Refuses a second subscription on a connection while the first is open. */
  oneSubscription?: boolean;
  loginToWrite?: boolean;
  /** What it says to an event before the login (default "auth-required: log in first"). */
  loginFirst?: string;
  /** Answers every event with this refusal. */
  refuse?: string;
  /** Accepts connections and then says nothing. */
  mute?: boolean;
  /** Never gives more than this many events at a time, newest first, whatever is asked for. */
  page?: number;
}

export class LocalRelay {
  events: NostrEvent[] = [];
  /** Everything clients sent, as it arrived. */
  frames: string[] = [];
  logins: string[] = [];
  /** For every event it was given: who was logged in on that connection, or ''. */
  writers: string[] = [];
  private server: Server;
  private sockets = new Set<Socket>();
  private clients = new Set<{ deaf?: boolean; subs: Map<string, Filter[]>; send: (m: unknown[]) => void }>();

  constructor(readonly name: string, readonly options: RelayOptions = {}) {
    this.server = createServer((_req, res) => { res.writeHead(426).end(); });
    this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); s.on('error', () => {}); });
    this.server.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      let loggedIn = '';
      const write = textFrames(socket, (text) => {
        this.frames.push(text);
        if (this.options.mute || client.deaf) return;
        const [verb, ...rest] = JSON.parse(text) as [string, ...unknown[]];
        if (verb === 'AUTH') {
          const ev = rest[0] as NostrEvent;
          loggedIn = ev.kind === 22242 && verifyEvent(ev) && ev.tags.some((t) => t[0] === 'challenge' && t[1] === 'hello') ? ev.pubkey : '';
          if (loggedIn) this.logins.push(ev.pubkey);
          send(['OK', ev.id, !!loggedIn, '']);
        } else if (verb === 'REQ') {
          const [id, ...filters] = rest as [string, ...Filter[]];
          if (this.options.loginToRead && !loggedIn) { send(['CLOSED', id, 'auth-required: log in first']); return; }
          if (this.options.oneSubscription && client.subs.size) { send(['CLOSED', id, 'error: one subscription per connection']); return; }
          client.subs.set(id, filters);
          const found = this.events.filter((e) => matchFilters(filters, e)).sort((a, b) => b.created_at - a.created_at);
          for (const e of found.slice(0, this.options.page)) send(['EVENT', id, e]);
          send(['EOSE', id]);
        } else if (verb === 'CLOSE') client.subs.delete(rest[0] as string);
        else if (verb === 'EVENT') {
          const ev = rest[0] as NostrEvent;
          this.writers.push(loggedIn);
          if (this.options.loginToWrite && !loggedIn) { send(['OK', ev.id, false, this.options.loginFirst ?? 'auth-required: log in first']); return; }
          if (this.options.refuse) { send(['OK', ev.id, false, this.options.refuse]); return; }
          if (!verifyEvent(JSON.parse(JSON.stringify(ev)) as NostrEvent)) { send(['OK', ev.id, false, 'invalid: bad signature']); return; }
          if (this.events.some((e) => e.id === ev.id)) { send(['OK', ev.id, false, 'duplicate: have it']); return; }
          this.events.push(ev);
          send(['OK', ev.id, true, '']);
          for (const c of this.clients) for (const [sub, filters] of c.subs) if (matchFilters(filters, ev)) c.send(['EVENT', sub, ev]);
        }
      });
      const send = (m: unknown[]) => write(JSON.stringify(m));
      const client: { deaf?: boolean; subs: Map<string, Filter[]>; send: (m: unknown[]) => void } = { subs: new Map<string, Filter[]>(), send };
      this.clients.add(client);
      socket.on('close', () => this.clients.delete(client));
      socket.on('error', () => {});
      if (this.options.loginToRead || this.options.loginToWrite) send(['AUTH', 'hello']);
    });
  }
  listen = () => listen(this.server);
  /** How many connections there are to it. */
  get open(): number { return this.clients.size; }
  /** Cuts them all, or stops hearing them without saying so. New ones are fine. */
  hangUp(): void { for (const s of this.sockets) s.destroy(); }
  deafen(): void { for (const c of this.clients) c.deaf = true; }
  /** Events clients published (not logins). */
  get published(): NostrEvent[] { return this.frames.map((f) => JSON.parse(f) as unknown[]).filter((m) => m[0] === 'EVENT').map((m) => m[1] as NostrEvent); }
  get asked(): string[] { return this.frames.filter((f) => f.startsWith('["REQ"')); }
  close(): void { for (const s of this.sockets) s.destroy(); this.server.close(); }
}

const listen = (server: Server) => new Promise<number>((resolve) => { server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)); });

/** A lightning address at wallet.example whose callback is on pay.provider.example, like the real ones. */
export class LocalProvider {
  requests: string[] = [];
  bodies: string[] = [];
  metadata = '[["text/plain","A shop"]]';
  preimage = 'a1'.repeat(32);
  settled = false;
  port = 0;
  /** Set to answer in some other way. */
  answer?: (res: ServerResponse) => void;
  private server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    this.requests.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)}`);
    req.on('data', (c: Buffer) => this.bodies.push(c.toString()));
    if (this.answer) { this.answer(res); return; }
    const now = Math.floor(Date.now() / 1000);
    const body = url.pathname.startsWith('/.well-known/lnurlp/') ? { tag: 'payRequest', callback: 'https://pay.provider.example/cb', minSendable: 1000, maxSendable: 1e11, metadata: this.metadata, commentAllowed: 500 }
      : url.pathname === '/cb' ? { pr: makeInvoice({ sats: Number(url.searchParams.get('amount')) / 1000, metadata: this.metadata, preimage: this.preimage, at: now, expiry: 600 }), verify: 'https://pay.provider.example/verify/1' }
        : { status: 'OK', settled: this.settled, preimage: this.settled ? this.preimage : null };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  listen = async () => (this.port = await listen(this.server));
  close(): void { this.server.closeAllConnections(); this.server.close(); }
}

/** The made-up names this test may reach, and the local port behind each. */
export class LocalNet {
  private ports = new Map<string, number>();
  private closers: (() => void)[] = [];
  /** Names something tried to reach that aren't here. */
  strays: string[] = [];

  async relay(name: string, options?: RelayOptions): Promise<LocalRelay> {
    const r = new LocalRelay(name, options);
    this.ports.set(new URL(name).host, await r.listen());
    this.closers.push(() => r.close());
    return r;
  }
  async provider(...hosts: string[]): Promise<LocalProvider> {
    const p = new LocalProvider(), port = await p.listen();
    for (const h of hosts) this.ports.set(h, port);
    this.closers.push(() => p.close());
    return p;
  }
  /** A name nobody listens on. */
  async deadRelay(name: string): Promise<void> {
    const s = createServer();
    this.ports.set(new URL(name).host, await listen(s));
    await new Promise((r) => s.close(r));
  }
  private port(url: string): number {
    const { host } = new URL(url);
    const port = this.ports.get(host);
    if (!port) { this.strays.push(url); throw new Error(`Test tried to reach ${host}`); }
    return port;
  }

  get WebSocket(): typeof WebSocket {
    const port = (url: string) => this.port(url);
    return class { constructor(url: string) { return new loopback.WebSocket(`ws://127.0.0.1:${port(url)}/`); } } as unknown as typeof WebSocket;
  }
  /** The platform's own fetch, so redirects, time limits and streams behave as they really do. */
  fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    return loopback.fetch(`http://127.0.0.1:${this.port(input)}${url.pathname}${url.search}`, init);
  }) as unknown as typeof fetch;

  close(): void { for (const c of this.closers) c(); }
}

/**
 * The signer app on the phone: answers NIP-46 requests that arrive at its relay, with the
 * buyer's key. Its own key is a different one, as bunkers may do.
 */
export class LocalPhone {
  /** Methods asked for, with the kind for signatures. */
  asked: string[] = [];
  private socket?: WebSocket;
  constructor(private readonly net: LocalNet, private readonly relay: string, private readonly appSk: Uint8Array, private readonly userSk: Uint8Array) {}

  async listen(): Promise<void> {
    const ws = (this.socket = new this.net.WebSocket(this.relay));
    await new Promise((resolve) => { ws.onopen = resolve; });
    const me = getPublicKey(this.appSk);
    ws.onmessage = (m) => {
      const [verb, , ev] = JSON.parse(String(m.data)) as [string, string, NostrEvent];
      if (verb !== 'EVENT') return;
      const key = getConversationKey(this.appSk, ev.pubkey);
      const { id, method, params } = JSON.parse(decrypt(ev.content, key)) as { id: string; method: string; params: string[] };
      const answer = (result: string) => ws.send(JSON.stringify(['EVENT', finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', ev.pubkey]], content: encrypt(JSON.stringify({ id, result }), key) }, this.appSk)]));
      const peer = () => getConversationKey(this.userSk, params[0]!);
      this.asked.push(method === 'sign_event' ? `sign:${(JSON.parse(params[0]!) as { kind: number }).kind}` : method);
      if (method === 'get_public_key') answer(getPublicKey(this.userSk));
      else if (method === 'sign_event') answer(JSON.stringify(finalizeEvent(JSON.parse(params[0]!) as never, this.userSk)));
      else if (method === 'nip44_encrypt') answer(encrypt(params[1]!, peer()));
      else if (method === 'nip44_decrypt') answer(decrypt(params[1]!, peer()));
      else answer('ack');
    };
    ws.send(JSON.stringify(['REQ', 'phone', { kinds: [24133], '#p': [me] }]));
  }
  close(): void { this.socket?.close(); }
}
