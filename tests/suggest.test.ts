/** "Suggested for you" without a model: made-up vectors, and a made-up helper process. */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getModel } from '../scripts/get-model.mjs';
import { modelPresent } from '../scripts/model.mjs';
import { MAX_ITEMS, readItems, helperEnv, Vectors } from '../scripts/vectors.mjs';
import { createHash } from 'node:crypto';
import type { Product } from '../src/lib/market/model';
import { describe as textOf, KEEP_MS, Looks, MAX_LOOKS, TEXT_MAX, type HistoryStore } from '../src/lib/suggest/history';
import { alike, interests, MAX_SUGGESTED, suggest, type Candidate, type Signal } from '../src/lib/suggest/rank';
import { Suggester } from '../src/lib/suggest/suggestions';
import { sampleProduct } from './helpers/fakes';

const NOW = 1_765_000_000_000, DAY = 86_400_000;
const hex = (n: number) => String(n).padStart(64, '0');
const item = (n: number, title: string, over: Partial<Product> = {}): Product => sampleProduct({ address: `30402:${hex(over.pubkey ? Number(over.pubkey) : n)}:${n}`, pubkey: hex(n), id: hex(n), d: String(n), title, images: [{ url: 'https://a.example/1', order: 0 }], createdAt: n, ...over });
const memory = (v: unknown = null): HistoryStore & { v: unknown } => ({ v, load() { return this.v; }, save(x) { this.v = JSON.parse(JSON.stringify(x)); }, clear() { this.v = null; }, flush: async () => true });

/** Topics are directions; `off` turns a little away from them, each in its own way. */
const TOPICS = ['coffee', 'lamp', 'bike', 'scarf', 'radio', 'map'];
const vec = (topic: string, off = 0, n = 0): Int8Array => {
  const v = new Float64Array(384), t = TOPICS.indexOf(topic);
  v[t] = 1; v[10 + n] = off;
  const l = Math.hypot(...v);
  return Int8Array.from(v, (x) => Math.round((x / l) * 127));
};
let n = 100;
const signal = (topic: string, over: Partial<Signal> = {}): Signal => { n++; return { address: `s${n}`, title: `A ${topic} ${n}`, shop: `shop${n}`, kind: topic, weight: 1, at: NOW - DAY, vector: vec(topic, 0.3, n % 300), ...over }; };
const thing = (topic: string, over: Partial<Candidate> = {}): Candidate => { n++; return { address: `c${n}`, title: `Some ${topic} ${n}`, shop: `shop${n}`, kind: topic, vector: vec(topic, 0.5, n % 300), wild: true, ...over }; };
const few = (topic: string, count: number, over: Partial<Candidate> = {}) => Array.from({ length: count }, () => thing(topic, over));
const run = (signals: Signal[], candidates: Candidate[], extra = {}) => suggest(signals, candidates, { seed: 'a', now: NOW, ...extra });

describe('the ranking', () => {
  it('needs three good signs, and never pads a row', () => {
    const pool = [...few('coffee', 10), ...few('lamp', 10)];
    expect(run([signal('coffee'), signal('coffee')], pool)).toEqual([]);
    // Two listings of one saved shop are one sign.
    expect(run([signal('coffee'), signal('lamp', { saved: true, shop: 'x' }), signal('lamp', { saved: true, shop: 'x' })], pool)).toEqual([]);
    expect(run([signal('coffee'), signal('coffee'), signal('lamp')], pool).length).toBeGreaterThanOrEqual(5);
    expect(run([signal('coffee'), signal('coffee'), signal('lamp')], [...few('coffee', 3), ...few('radio', 50)])).toEqual([]);
  });

  it('keeps separate interests apart and serves each, saying why', () => {
    const signals = [signal('coffee'), signal('coffee'), signal('coffee'), signal('bike')];
    expect(interests(signals, NOW).map((g) => g.signals.length)).toEqual([3, 1]);
    const got = run(signals, [...few('coffee', 30), ...few('bike', 30), ...few('radio', 30)]).filter((s) => !s.wildcard);
    const about = (t: string) => got.filter((g) => g.because.includes(`A ${t}`)).length;
    expect(about('coffee')).toBeGreaterThan(1);
    expect(about('bike')).toBeGreaterThan(1);
    expect(got.every((g) => /^Because you looked at “A (coffee|bike)/.test(g.because))).toBe(true);
    const saved = run([signal('coffee'), signal('coffee'), signal('lamp', { saved: true, title: 'Lamp House' })], few('lamp', 10));
    expect(saved[0]!.because).toBe('Because you saved Lamp House');
  });

  it('counts recent interest for more', () => {
    const signals = [signal('coffee', { at: NOW - 85 * DAY }), signal('coffee', { at: NOW - 85 * DAY }), signal('lamp', { at: NOW })];
    expect(interests(signals, NOW)[0]!.signals[0]!.kind).toBe('lamp');
  });

  it('spreads over shops and kinds, without near-copies, and adds at most two from elsewhere', () => {
    const signals = [signal('coffee'), signal('coffee'), signal('coffee')];
    const copy = vec('coffee', 0.5, 5);
    const pool = [...few('coffee', 20, { shop: 'big' }), ...Array.from({ length: 5 }, () => thing('coffee', { vector: copy })), ...few('coffee', 20), ...few('radio', 9), ...few('map', 9)];
    const got = run(signals, pool), of = new Map(pool.map((c) => [c.address, c])), all = got.map((g) => of.get(g.address)!);
    expect(got.length).toBeLessThanOrEqual(MAX_SUGGESTED);
    expect(all.filter((c) => c.shop === 'big').length).toBeLessThanOrEqual(2);
    expect(all.filter((c) => c.vector === copy).length).toBeLessThanOrEqual(1);
    const wild = got.filter((g) => g.wildcard);
    expect(wild.length).toBeGreaterThan(0);
    expect(wild.length).toBeLessThanOrEqual(2);
    expect(wild.every((w) => w.because === 'Something different')).toBe(true);
    expect(got[0]!.wildcard).toBe(false);
    expect(run(signals, pool)).toEqual(got);
  });

  it('leaves out what they have seen, and what they refused, with things just like it', () => {
    const signals = [signal('coffee'), signal('coffee'), signal('lamp')], pool = [...few('coffee', 12), ...few('lamp', 12)];
    const first = run(signals, [...pool, { ...thing('coffee'), address: signals[0]!.address }]);
    expect(first.map((g) => g.address)).not.toContain(signals[0]!.address);
    const no = pool.find((c) => c.address === first[0]!.address)!, twin = thing('coffee', { vector: no.vector });
    const after = run(signals, [...pool, twin], { refused: [{ address: no.address, vector: no.vector }] }).map((g) => g.address);
    expect(after).not.toContain(no.address);
    expect(after).not.toContain(twin.address);
  });

  it('measures likeness', () => { expect(alike(vec('map'), vec('map'))).toBeCloseTo(1); expect(alike(vec('map'), vec('bike'))).toBe(0); expect(alike(new Int8Array(3), new Int8Array(3))).toBe(0); });
});

describe('what this TV remembers', () => {
  it('looks of three seconds or more, a phone code for most; never sensitive ones', () => {
    const l = new Looks(memory(), NOW);
    l.looked(item(1, 'Mug'), 900, NOW); expect(l.looks).toEqual([]);
    l.looked(item(1, 'Mug'), 4000, NOW); l.looked(item(2, 'Lamp'), 60_000, NOW); l.wanted(item(3, 'Bike'), NOW);
    expect(l.looks.map((x) => [x.title, x.how])).toEqual([['Bike', 3], ['Lamp', 2], ['Mug', 1]]);
    l.looked(item(3, 'Bike'), 4000, NOW + 1); // a glance later doesn't make it less wanted
    expect(l.looks[0]).toMatchObject({ title: 'Bike', how: 3 });
    for (const p of [item(5, 'Blood pressure medicine'), item(6, 'Psilocybin capsules'), item(7, 'Gun holster'), item(8, 'Mug', { contentWarning: true }), item(9, 'Mug', { test: true })]) { l.looked(p, 60_000, NOW); l.wanted(p, NOW); l.refuse(p, NOW); }
    expect(l.looks).toHaveLength(3);
    expect(l.refused).toHaveLength(0);
  });

  it('nothing about a plain title whose description says it is private', () => {
    const store = memory(), l = new Looks(store, NOW), kit = item(1, 'Starter kit', { description: 'Home HIV test kit, for personal use.' });
    for (const p of [kit, item(2, 'Starter kit', { summary: 'A kit.', description: 'Home HIV test kit.' }), item(3, 'Box', { specs: [['Contents', 'condoms']] })]) { l.looked(p, 60_000, NOW); l.wanted(p, NOW); l.refuse(p, NOW); }
    expect([l.looks, l.refused, store.v]).toEqual([[], [], null]);
    // Written down before the rules were this strict: gone the next time it is read.
    const old = { address: kit.address, id: kit.id, title: 'Starter kit', text: 'Starter kit. Home HIV test kit', at: NOW, how: 2 };
    expect(new Looks(memory({ on: true, looks: [old], refused: [old] }), NOW).looks).toEqual([]);
  });

  it('nothing at all while switched off, and that is remembered', () => {
    const store = memory(), l = new Looks(store, NOW);
    l.looked(item(1, 'Mug'), 9000, NOW); l.set(false, NOW);
    l.looked(item(2, 'Lamp'), 9000, NOW); l.wanted(item(3, 'Bike'), NOW); l.refuse(item(4, 'Map'), NOW);
    const again = new Looks(store, NOW);
    expect([again.on, again.looks.length, again.refused.length]).toEqual([false, 1, 0]);
    again.clear(NOW);
    expect(store.v).toEqual({ on: false, looks: [], refused: [] });
    again.set(true, NOW); again.clear(NOW);
    expect(store.v).toBeNull();
  });

  it('for 90 days, a fixed number, and only what reads back clean', () => {
    const store = memory(), l = new Looks(store, NOW);
    for (let i = 0; i < MAX_LOOKS + 40; i++) l.looked(item(i, `Thing ${i}`), 5000, NOW + i);
    expect(l.looks).toHaveLength(MAX_LOOKS);
    expect(new Looks(store, NOW + KEEP_MS + 1000).looks).toHaveLength(0);
    const good = (store.v as { looks: object[] }).looks[0]!;
    for (const bad of [null, 1, {}, { ...good, id: 'x' }, { ...good, address: 'x' }, { ...good, title: 5 }, { ...good, at: NOW * 2 }]) expect(new Looks(memory({ looks: [bad], refused: [bad] }), NOW + 500).looks, JSON.stringify(bad)).toEqual([]);
    for (const junk of [null, 5, 'x', [], { looks: 'x' }]) expect(new Looks(memory(junk), NOW).looks).toEqual([]);
  });

  it('describes a listing in a fixed space, without control characters', () => {
    const t = textOf(item(1, 'Lamp\u0007', { tags: ['lighting', 'bitcoin'], description: 'Brass.\n\nTall. '.repeat(200) }));
    expect(t).toMatch(/^Lamp . Home & Garden\. lighting\. Brass\. Tall/);
    expect(t.length).toBeLessThanOrEqual(TEXT_MAX);
  });
});

describe('putting it together', () => {
  const words = ['coffee', 'lamp', 'bike'];
  /** A made-up model: the topic is the word in the text. */
  const server = () => vi.fn(async (_url: string, init?: RequestInit) => {
    const { items } = JSON.parse(String(init!.body)) as { items: { id: string; text: string }[] };
    return new Response(JSON.stringify({ ok: true, vectors: items.map((i) => Buffer.from(vec(words.find((w) => i.text.includes(w)) ?? 'map', 0.4, Number(i.id.slice(-3)) % 300).buffer).toString('base64')) }));
  });
  const pool = [...Array.from({ length: 40 }, (_, i) => item(i + 1, `${words[i % 3]} number ${i}`)), item(90, 'coffee with Psilocybin capsules')];
  const looks = () => { const l = new Looks(memory(), NOW); for (const i of [0, 3, 1]) l.looked(pool[i]!, 5000, NOW); return l; };

  it('asks in small batches, once for each listing, and never for a sensitive one', async () => {
    const fetch = server(), s = new Suggester(fetch);
    const got = await s.pick(looks(), pool, [], 'a', { now: NOW });
    expect(got.length).toBeGreaterThanOrEqual(5);
    expect(got[0]!.because).toMatch(/Because you looked at “(coffee|lamp) number/);
    const asked = fetch.mock.calls.flatMap(([, i]) => (JSON.parse(String(i!.body)) as { items: { text: string }[] }).items.map((x) => x.text));
    expect(Math.max(...fetch.mock.calls.map(([, i]) => (JSON.parse(String(i!.body)) as { items: unknown[] }).items.length))).toBeLessThanOrEqual(MAX_ITEMS);
    expect(asked).toHaveLength(40);
    expect(asked.join()).not.toMatch(/Psilo/);
    const calls = fetch.mock.calls.length;
    await s.pick(looks(), pool, [], 'b', { now: NOW });
    expect(fetch.mock.calls.length).toBe(calls);
  });

  it('sends the same, whatever was looked at, and keeps nothing from before a clear', async () => {
    const sent = async (l: Looks) => { const fetch = server(); await new Suggester(fetch).pick(l, pool, [], 'a', { now: NOW }); return fetch.mock.calls.flatMap(([, i]) => (JSON.parse(String(i!.body)) as { items: { id: string; text: string }[] }).items).sort((a, b) => (a.id < b.id ? -1 : 1)); };
    const other = new Looks(memory(), NOW), away = item(77, 'lamp from far away');
    for (const p of [pool[2]!, pool[5]!, pool[7]!, away]) other.looked(p, 5000, NOW);
    const a = await sent(looks()), b = await sent(other);
    expect(a).toEqual(b);
    expect(a.map((x) => x.id)).not.toContain(away.id);
    // An answer that comes after a clear is thrown away, and asked for again.
    let release = () => {};
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/forget')) return new Response('{"ok":true}');
      const answer = await server()(url, init);
      if (fetch.mock.calls.length === 1) await new Promise<void>((done) => { release = done; });
      return answer;
    }), s = new Suggester(fetch);
    const first = s.pick(looks(), pool, [], 'a', { now: NOW });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(await s.forget()).toBe(true);
    release();
    expect(await first).toEqual([]);
    expect((await s.pick(looks(), pool, [], 'a', { now: NOW })).length).toBeGreaterThan(0);
    expect(await new Suggester(async () => new Response('', { status: 500 })).forget()).toBe(false);
  });

  it('a forget owed is sent, and must work, before anything else is sent; every request says its follows epoch', async () => {
    let owed: number | null = 7, up = false;
    const sent: { url: string; epoch: string | undefined }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url, epoch: (init?.headers as Record<string, string>)['X-Sofa-Market-Epoch'] });
      if (url.endsWith('/forget')) return new Response('{"ok":true}', { status: up ? 200 : 503 });
      return server()(url, init);
    });
    const s = new Suggester(fetch, { owed: () => owed, paid: (e) => { if (owed !== null && owed <= e) owed = null; }, epoch: () => 9 });
    expect(await s.pick(looks(), pool, [], 'a', { now: NOW })).toEqual([]);
    expect(sent).toEqual([{ url: '/api/vectors/forget', epoch: '7' }]);
    expect(owed).toBe(7);
    up = true;
    expect((await s.pick(looks(), pool, [], 'a', { now: NOW })).length).toBeGreaterThan(0);
    expect(sent.slice(1, 3)).toEqual([{ url: '/api/vectors/forget', epoch: '7' }, { url: '/api/vectors', epoch: '9' }]);
    expect(sent.filter((x) => x.url.endsWith('/forget'))).toHaveLength(2);
    expect(owed).toBeNull();
    // Sent so it goes even if the page reloads straight after; and a plain forget says the epoch now.
    expect(fetch.mock.calls.find(([u]) => u.endsWith('/forget'))![1]).toMatchObject({ keepalive: true });
    await s.forget();
    expect(sent.at(-1)).toEqual({ url: '/api/vectors/forget', epoch: '9' });
  });

  it('a run that began before a sign-out elsewhere is refused from then on: nothing it learnt is kept', async () => {
    // A server as scripts/serve.mjs is: a batch under an epoch older than the last forget's is refused (409).
    let epoch = 1, forgotAt = 0, release = () => {};
    const kept = new Set<string>();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const at = Number((init?.headers as Record<string, string>)['X-Sofa-Market-Epoch']);
      if (url.endsWith('/forget')) { forgotAt = Math.max(forgotAt, at); kept.clear(); return new Response('{"ok":true}'); }
      if (at < forgotAt) return new Response('{"ok":false}', { status: 409 });
      const answer = await server()(url, init);
      for (const i of (JSON.parse(String(init!.body)) as { items: { id: string }[] }).items) kept.add(i.id);
      // B's first answer is held.
      if (fetch.mock.calls.length === 1) await new Promise<void>((done) => { release = done; });
      return answer;
    });
    const b = new Suggester(fetch, { owed: () => null, paid: () => {}, epoch: () => epoch });
    const run = b.pick(looks(), pool, [], 'a', { now: NOW });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    // A signs out: the epoch moves on, and the server forgets (B hasn't heard yet).
    epoch = 2;
    await fetch('/api/vectors/forget', { headers: { 'X-Sofa-Market-Epoch': '2' } });
    expect(kept.size).toBe(0);
    release();
    expect(await run).toEqual([]);
    const batches = fetch.mock.calls.filter(([u]) => u === '/api/vectors');
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.map(([, i]) => (i?.headers as Record<string, string>)['X-Sofa-Market-Epoch'])).toEqual(batches.map(() => '1'));
    expect(kept.size).toBe(0);
  });

  it('gives nothing when off, short of signs, or when the server fails', async () => {
    const off = looks(); off.set(false, NOW);
    const fetch = server(), s = new Suggester(fetch);
    expect(await s.pick(off, pool, [], 'a', { now: NOW })).toEqual([]);
    expect(await s.pick(new Looks(memory(), NOW), pool, [], 'a', { now: NOW })).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    for (const answer of [async () => { throw new Error('gone'); }, async () => new Response('{}', { status: 503 }), async () => new Response('{"vectors":[]}')]) expect(await new Suggester(answer).pick(looks(), pool, [], 'a', { now: NOW })).toEqual([]);
  });
});

describe('the server’s side', () => {
  let dir = '';
  const made: Vectors[] = [];
  afterEach(async () => { for (const v of made.splice(0)) await v.close(); if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });
  class FakeWorker extends EventEmitter {
    killed = false; jobs: string[][] = [];
    constructor(private readonly answer: (w: FakeWorker, m: { job: number; texts: string[] }) => unknown) { super(); }
    send(m: { job: number; texts: string[] }) { this.jobs.push(m.texts); setImmediate(() => this.answer(this, m)); }
    kill() { this.killed = true; }
  }
  const right = (w: FakeWorker, m: { job: number; texts: string[] }) => w.emit('message', { job: m.job, vectors: m.texts.map((t) => vec('map', 0.1, t.length)) });
  const make = (answer: (w: FakeWorker, m: { job: number; texts: string[] }) => unknown = right, over = {}) => {
    dir ||= mkdtempSync(join(tmpdir(), 'sofa-vectors-'));
    const workers: FakeWorker[] = [];
    const v = new Vectors({ dir, file: join(dir, 'cache', 'v.bin'), present: async () => true, start: () => { const w = new FakeWorker(answer); workers.push(w); return w; }, ...over } as never);
    made.push(v);
    return { v, workers };
  };
  const items = (...ids: number[]) => ids.map((i) => ({ id: hex(i), text: 'x'.repeat(i) }));

  it('works each listing out once, even after a restart', async () => {
    const a = make(), first = await a.v.of(items(1, 2, 1));
    expect(a.workers[0]!.jobs).toEqual([['x', 'xx']]);
    expect(first[0]).toEqual(first[2]);
    await a.v.of(items(2, 3));
    expect(a.workers[0]!.jobs).toEqual([['x', 'xx'], ['xxx']]);
    await a.v.close();
    expect(a.workers[0]!.killed).toBe(true);
    const b = make();
    expect(await b.v.of(items(1, 2, 3))).toEqual([...first.slice(0, 2), vec('map', 0.1, 3)]);
    expect(b.workers).toEqual([]);
  });

  it('lets the helper go when idle', async () => {
    const { v, workers } = make(right, { idleMs: 20 });
    await v.of(items(1));
    await vi.waitFor(() => expect(workers[0]!.killed).toBe(true));
    await v.of(items(2));
    expect(workers).toHaveLength(2);
  });

  it('gives up on a model that keeps failing, and one that hangs or answers nonsense', async () => {
    const fails = make((w) => w.emit('message', { failed: 'broken' }));
    for (let i = 1; i <= 3; i++) { expect(await fails.v.available()).toBe(true); await expect(fails.v.of(items(i))).rejects.toThrow('broken'); }
    expect(await fails.v.available()).toBe(false);
    await expect(fails.v.of(items(9))).rejects.toThrow('no model');
    expect(fails.workers).toHaveLength(3);
    await expect(make((w) => w.emit('exit')).v.of(items(1))).rejects.toThrow('stopped');
    await expect(make(() => {}, { jobMs: 20 }).v.of(items(1))).rejects.toThrow('too slow');
    await expect(make((w, m) => w.emit('message', { job: m.job, vectors: [[1, 2]] })).v.of(items(1))).rejects.toThrow('no usable');
  });

  it('stops the helper when nobody is waiting any more, and that isn’t a failure', async () => {
    const { v, workers } = make((w, m) => { if (m.texts[0] !== 'x') right(w, m); });
    for (let i = 0; i < 4; i++) {
      const stop = new AbortController(), wait = v.of(items(1), stop.signal);
      await vi.waitFor(() => expect(workers[i]?.jobs).toHaveLength(1));
      stop.abort();
      await expect(wait).rejects.toThrow('cancelled');
      expect(workers[i]!.killed).toBe(true);
    }
    expect(await v.available()).toBe(true);
    expect(await v.of(items(2))).toHaveLength(1);
  });

  it('keeps them in the order of their ids, whoever asked first, and forgets them all when told', async () => {
    const a = make(), file = join(dir, 'cache', 'v.bin');
    await a.v.of(items(7, 3)); await a.v.of(items(9, 1)); await a.v.close();
    const bytes = readFileSync(file), ids = Array.from({ length: 4 }, (_, i) => bytes.toString('hex', i * 416, i * 416 + 32));
    expect(ids).toEqual([1, 3, 7, 9].map(hex));
    const b = make();
    await b.v.of(items(1, 3)); await b.v.forget();
    expect(existsSync(file)).toBe(false);
    expect(b.workers).toEqual([]);
    await b.v.of(items(1));
    expect(b.workers).toHaveLength(1); // worked out anew
    // Told while it works: what comes of that isn't kept.
    const hold: (() => void)[] = [], c = make((w, m) => hold.push(() => right(w, m))), wait = c.v.of(items(5));
    await vi.waitFor(() => expect(hold).toHaveLength(1));
    await c.v.forget(); hold[0]!(); await wait; await c.v.close();
    expect(existsSync(file)).toBe(false);
  });

  it('deletes files of earlier versions before anything else, and keeps nothing asked for before a clear', async () => {
    const hold: (() => void)[] = [], { v } = make((w, m) => hold.push(() => right(w, m)));
    mkdirSync(join(dir, 'cache'), { recursive: true }); writeFileSync(join(dir, 'cache', 'vectors-e8f8c211-1.bin'), 'looked at');
    const one = v.of(items(5)), two = v.of(items(6));
    await vi.waitFor(() => expect(hold).toHaveLength(1));
    expect(existsSync(join(dir, 'cache', 'vectors-e8f8c211-1.bin'))).toBe(false);
    await v.forget();
    hold[0]!(); await one;
    await vi.waitFor(() => expect(hold).toHaveLength(2)); hold[1]!(); await two;
    await v.close();
    expect(existsSync(join(dir, 'cache', 'v.bin'))).toBe(false);
  });

  it('clears every version’s file, even before any work, and says when it couldn’t', async () => {
    const { v } = make(), cache = join(dir, 'cache');
    mkdirSync(cache, { recursive: true });
    for (const f of ['vectors-e8f8c211-1.bin', 'vectors-e8f8c211-1.bin.part', 'vectors-0badc0de-2.bin', 'v.bin', 'v.bin.part']) writeFileSync(join(cache, f), 'looked at');
    writeFileSync(join(cache, 'model.onnx'), 'not ours');
    await v.forget();
    expect(['vectors-e8f8c211-1.bin', 'vectors-e8f8c211-1.bin.part', 'vectors-0badc0de-2.bin', 'v.bin', 'v.bin.part'].filter((f) => existsSync(join(cache, f)))).toEqual([]);
    expect(existsSync(join(cache, 'model.onnx'))).toBe(true);
    // One that can't be deleted: Clear says so, and once it can be, the next try works, as does all else.
    mkdirSync(join(cache, 'vectors-stuck-1.bin')); writeFileSync(join(cache, 'vectors-stuck-1.bin', 'x'), 'x');
    await expect(v.forget()).rejects.toThrow();
    rmSync(join(cache, 'vectors-stuck-1.bin'), { recursive: true });
    await expect(v.forget()).resolves.toBeUndefined();
    expect(await v.of(items(4))).toHaveLength(1);
    await v.close();
    expect(existsSync(join(cache, 'v.bin'))).toBe(true);
  });

  it('doesn’t read a file that can’t be its own', async () => {
    const { v, workers } = make(), file = join(dir, 'cache', 'v.bin');
    mkdirSync(join(dir, 'cache')); writeFileSync(file, Buffer.alloc(12_001 * 416, 1));
    await v.of([{ id: '01'.repeat(32), text: 'a' }]);
    expect(workers).toHaveLength(1);
  });

  it('gives the helper nothing but the folder, no graphics card, and no reporting', () => {
    expect(helperEnv({ PATH: '/bin', HOME: '/home/x', HTTPS_PROXY: 'p' })).toEqual({ PATH: '/bin', CUDA_VISIBLE_DEVICES: '', ORT_DISABLE_TELEMETRY: '1' });
  });

  it('says so when there is no model', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sofa-vectors-'));
    expect(await modelPresent(dir)).toBe(false);
    const v = new Vectors({ dir, file: join(dir, 'v.bin') }); made.push(v);
    expect(await v.available()).toBe(false);
    await expect(v.of(items(1))).rejects.toThrow('no model');
  });

  it('takes only a short list of ids and texts', () => {
    const ok = { id: hex(1), text: 'a' };
    expect(readItems(JSON.stringify({ items: [{ ...ok, more: 1 }] }))).toEqual([ok]);
    for (const bad of ['', 'x', '[]', '{}', { items: [] }, { items: Array(MAX_ITEMS + 1).fill(ok) }, { items: [{ ...ok, id: '../x' }] }, { items: [{ ...ok, text: 'x'.repeat(321) }] }, { items: [{ ...ok, text: 5 }] }, { items: [null] }]) expect(readItems(typeof bad === 'string' ? bad : JSON.stringify(bad)), JSON.stringify(bad).slice(0, 60)).toBeNull();
  });

  it('keeps a downloaded file only if it is exactly the one expected', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sofa-model-'));
    const good = Buffer.from('the model'), model = { name: 'm', revision: 'r1', from: 'https://h.example/resolve', files: [{ name: 'a.bin', path: 'onnx/a.bin', size: good.length, sha256: createHash('sha256').update(good).digest('hex') }] };
    const get = vi.fn(async (_u: string) => new Response(good)), say = () => {};
    for (const wrong of ['the m0del', 'the model and more', 'the']) await expect(getModel({ dir, model, get: (async () => new Response(wrong)) as never, say })).rejects.toThrow('not the file');
    expect(existsSync(join(dir, 'a.bin'))).toBe(false);
    await getModel({ dir, model, get: get as never, say });
    expect(get.mock.calls[0]![0]).toBe('https://h.example/resolve/r1/onnx/a.bin');
    expect(readFileSync(join(dir, 'a.bin'), 'utf8')).toBe('the model');
    await getModel({ dir, model, get: get as never, say });
    expect(get).toHaveBeenCalledTimes(1);
    writeFileSync(join(dir, 'a.bin'), 'tampered!');
    await getModel({ dir, model, get: get as never, say });
    expect(readFileSync(join(dir, 'a.bin'), 'utf8')).toBe('the model');
  });
});
