import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import { createServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { controlSocketPath, readReply, type DictationReply } from '../scripts/dictate.mjs';
import { createMarketServer } from '../scripts/serve.mjs';

/** A pretend Sofa on a real unix socket. There is no microphone anywhere near these tests. */
class FakeSofa {
  asked: string[] = [];
  hungUp = 0;
  server: NetServer;
  constructor(path: string, answer: (socket: Socket) => void) {
    this.server = createServer((socket) => {
      socket.on('error', () => {});
      socket.on('close', () => { this.hungUp++; });
      socket.on('data', (d) => { this.asked.push(d.toString()); answer(socket); });
    }).listen(path);
  }
}

/** A pretend model: never the real one. */
const vectors = { can: false, asked: [] as unknown[], available: async () => vectors.can, of: async (items: readonly { id: string; text: string }[]) => { vectors.asked.push(items); if (!vectors.can) throw new Error('no model'); return items.map(() => Int8Array.from({ length: 384 }, (_, i) => i - 128)); }, forgot: 0, forget: async () => { vectors.forgot++; }, close: async () => {} };
let dir: string, socketPath: string, http: Server, port: number, sofa: FakeSofa | undefined;

async function start(answer?: (socket: Socket) => void, dictateTimeoutMs?: number) {
  sofa = answer && new FakeSofa(socketPath, answer);
  http = createMarketServer({ root: dir, socketPath, dictateTimeoutMs, vectors });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  port = (http.address() as AddressInfo).port;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sofa-market-'));
  socketPath = join(dir, 'control.sock');
  writeFileSync(join(dir, 'index.html'), '<title>Sofa Market</title><meta name="sofa-market-ordering" content="off">');
});
afterEach(async () => {
  http.closeAllConnections();
  await new Promise((r) => http.close(r));
  await new Promise((r) => (sofa ? sofa.server.close(r) : r(0)));
  sofa = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const ours = (): Record<string, string> => ({ Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'X-Sofa-Market': '1' });
function ask(path: string, method: string, headers: Record<string, string>, body = '') {
  const req = request({ host: '127.0.0.1', port, path, method, headers });
  const reply = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => { let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => resolve({ status: res.statusCode!, body: text })); });
  });
  req.end(body);
  return { req, reply };
}
const post = async (headers = ours(), body = '') => {
  const { status, body: text } = await ask('/api/dictate', 'POST', headers, body).reply;
  return { status, reply: JSON.parse(text) as DictationReply };
};
const say = (reply: unknown) => (s: Socket) => { s.end(`${JSON.stringify(reply)}\n`); };

describe('voice search through Sofa', () => {
  it('asks one fixed question and returns the words', async () => {
    await start(say({ ok: true, text: ' coffee\tbeans\u0007 ', extra: 'dropped' }));
    expect(await post(ours(), '{"cmd":"open","appId":"evil"}')).toEqual({ status: 200, reply: { ok: true, text: 'coffee beans' } });
    expect(sofa!.asked).toEqual(['{"v":1,"cmd":"dictate","appId":"sofa-market"}\n']);
  });

  it.each(['locked', 'busy', 'invalid', 'failed', 'rate_limited'])('passes on Sofa saying "%s"', async (error) => {
    await start(say({ ok: false, error, message: 'Because.' }));
    expect((await post()).reply).toEqual({ ok: false, error, message: 'Because.' });
  });

  it('copes with nonsense, a hang-up and an endless answer', async () => {
    expect(readReply('not json')).toMatchObject({ ok: false, error: 'failed' });
    expect(readReply('{"ok":true,"text":5}')).toMatchObject({ ok: false, error: 'failed' });
    expect(readReply('null')).toMatchObject({ ok: false, error: 'failed' });
    let n = 0;
    await start((s) => { if (n++) s.write('x'.repeat(40_000)); else s.end(); });
    expect((await post()).reply).toMatchObject({ ok: false, error: 'failed' });
    expect((await post()).reply).toMatchObject({ ok: false, error: 'failed' });
  });

  it('gives up after the time limit and hangs up', async () => {
    await start(() => {}, 60);
    expect((await post()).reply).toMatchObject({ ok: false, error: 'timeout' });
    await expect.poll(() => sofa!.hungUp).toBe(1);
  });

  it('hangs up on Sofa when the page goes away, and can be used again at once', async () => {
    let quiet = true;
    await start((s) => { if (!quiet) say({ ok: true, text: 'tea' })(s); });
    const { req, reply } = ask('/api/dictate', 'POST', ours());
    reply.catch(() => {});
    await expect.poll(() => sofa!.asked.length).toBe(1);
    req.destroy();
    await expect.poll(() => sofa!.hungUp).toBe(1);
    quiet = false;
    expect((await post()).reply).toEqual({ ok: true, text: 'tea' });
  });

  it('listens for one request at a time', async () => {
    let release: Socket | undefined;
    await start((s) => { release = s; });
    const first = post();
    await expect.poll(() => release).toBeTruthy();
    expect(await post()).toMatchObject({ status: 409, reply: { error: 'busy' } });
    say({ ok: true, text: 'first' })(release!);
    expect((await first).reply).toEqual({ ok: true, text: 'first' });
  });

  it('says whether Sofa is there', async () => {
    await start(() => {});
    const can = async () => JSON.parse((await ask('/api/capabilities', 'GET', { Host: `127.0.0.1:${port}` }).reply).body) as unknown;
    expect(await can()).toEqual({ dictation: true, suggestions: false });
    await new Promise((r) => sofa!.server.close(r));
    sofa = undefined;
    expect(await can()).toEqual({ dictation: false, suggestions: false });
    expect((await post()).reply).toMatchObject({ ok: false, error: 'unavailable' });
    writeFileSync(socketPath, 'just a file');
    expect(await can()).toEqual({ dictation: false, suggestions: false });
  });

  it('finds the socket only under an absolute XDG_RUNTIME_DIR', () => {
    expect(controlSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/sofa-launcher/control.sock');
    expect(controlSocketPath({})).toBeNull();
    expect(controlSocketPath({ XDG_RUNTIME_DIR: 'relative' })).toBeNull();
  });
});

describe('no other page can open the microphone', () => {
  const without = (k: string) => { const h: Record<string, string> = ours(); delete h[k]; return h; };
  it('needs our exact Host, Origin and header, and never reaches Sofa otherwise', async () => {
    await start(say({ ok: true, text: 'secret' }));
    const bad: Record<string, string>[] = [
      { ...ours(), Host: `evil.example:${port}` }, { ...ours(), Host: `localhost:${port}` }, { ...ours(), Host: '127.0.0.1' },
      { ...ours(), Origin: 'https://evil.example' }, { ...ours(), Origin: 'null' }, { ...ours(), Origin: `http://127.0.0.1:${port + 1}` }, { ...ours(), Origin: `http://127.0.0.1:${port}.evil.example` },
      without('Origin'), without('X-Sofa-Market'), { ...ours(), 'X-Sofa-Market': 'yes' }, { ...ours(), 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const h of bad) expect((await post(h)).status, JSON.stringify(h)).toBe(403);
    expect(sofa!.asked).toEqual([]);
  });

  it('takes only POST, and gives no cross-site permission', async () => {
    await start(say({ ok: true, text: 'secret' }));
    for (const method of ['GET', 'OPTIONS', 'PUT']) {
      const { req, reply } = ask('/api/dictate', method, ours());
      const headers = await new Promise<Record<string, unknown>>((r) => req.on('response', (res) => r(res.headers)));
      expect((await reply).status).toBe(405);
      expect(headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(sofa!.asked).toEqual([]);
    expect((await ask('/api/capabilities', 'GET', { Host: 'evil.example' }).reply).status).toBe(403);
  });

  it('tells the browser to run only our own scripts', async () => {
    await start();
    const { req, reply } = ask('/', 'GET', { Host: `127.0.0.1:${port}` });
    const headers = await new Promise<Record<string, unknown>>((r) => req.on('response', (res) => r(res.headers)));
    await reply;
    const csp = String(headers['content-security-policy']);
    for (const rule of ["default-src 'none'", "script-src 'self';", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) expect(csp).toContain(rule);
    expect(csp).not.toMatch(/script-src[^;]*unsafe|http:/);
    expect(headers['permissions-policy']).toContain('microphone=()');
  });

  it('never follows a link out of the app’s folder', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'private');
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'ok.txt'), 'fine');
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
    symlinkSync(outside, join(dir, 'folder'));
    const real = dir, alias = join(outside, 'alias');
    symlinkSync(real, alias);
    dir = alias; // the folder itself may be a link: that's whoever set it up
    await start();
    dir = real;
    const get = (p: string) => ask(p, 'GET', { Host: `127.0.0.1:${port}` }).reply;
    expect((await get('/assets/ok.txt')).body).toBe('fine');
    for (const p of ['/link.txt', '/folder/secret.txt']) expect((await get(p)).status, p).toBe(404);
    rmSync(outside, { recursive: true, force: true });
  });

  it('still serves the app, and nothing outside it', async () => {
    await start();
    const h = { Host: `127.0.0.1:${port}` };
    expect((await ask('/?q=tea', 'GET', h).reply).body).toContain('Sofa Market');
    for (const p of ['/../../etc/passwd', '/..%2f..%2fetc/passwd', '/%2e%2e/secret', '/nope']) expect((await ask(p, 'GET', h).reply).status, p).toBeGreaterThanOrEqual(400);
    expect((await ask('/', 'POST', h).reply).status).toBe(405);
  });
});

describe('comparing listings for suggestions', () => {
  const items = [{ id: 'a'.repeat(64), text: 'Lamp' }];
  const compare = (headers: Record<string, string>, body: string, method = 'POST') => ask('/api/vectors', method, headers, body).reply;
  beforeEach(() => { vectors.can = true; vectors.asked = []; });

  it('answers our own page with one vector for each text', async () => {
    await start();
    const r = await compare(ours(), JSON.stringify({ items }));
    expect(r.status).toBe(200);
    const v = Buffer.from((JSON.parse(r.body) as { vectors: string[] }).vectors[0]!, 'base64');
    expect([v.length, v.readInt8(0), v.readInt8(255)]).toEqual([384, -128, 127]);
    expect(vectors.asked).toEqual([items]);
  });

  it('refuses every other page, as voice search does', async () => {
    await start();
    const body = JSON.stringify({ items });
    for (const [k, v] of [['Host', 'evil.example'], ['Origin', 'https://evil.example'], ['X-Sofa-Market', ''], ['Sec-Fetch-Site', 'cross-site']] as const) expect((await compare({ ...ours(), [k]: v }, body)).status, k).toBe(403);
    expect((await compare(ours(), '', 'GET')).status).toBe(405);
    expect(vectors.asked).toEqual([]);
  });

  it('refuses anything that isn’t a short list of texts, however long', async () => {
    await start();
    for (const bad of ['', '{}', JSON.stringify({ items: [{ id: 'x', text: 'y' }] }), JSON.stringify({ items: Array(33).fill(items[0]) })]) expect((await compare(ours(), bad)).status).toBe(400);
    const r = await compare(ours(), 'x'.repeat(400_000)).catch(() => ({ status: 400 })); // or it hangs up
    expect(r.status).toBe(400);
    expect(vectors.asked).toEqual([]);
  });

  it('forgets them when our own page says so, and nobody else’s', async () => {
    await start();
    const forget = (h: Record<string, string>) => ask('/api/vectors/forget', 'POST', h, '').reply;
    expect((await forget({ ...ours(), Origin: 'https://evil.example' })).status).toBe(403);
    expect(vectors.forgot).toBe(0);
    expect((await forget(ours())).status).toBe(200);
    expect(vectors.forgot).toBe(1);
  });

  it('after a forget, refuses anything asked under an older follows epoch (a window that hasn’t heard of a sign-out)', async () => {
    await start();
    const body = JSON.stringify({ items }), at = (n?: number) => (n === undefined ? ours() : { ...ours(), 'X-Sofa-Market-Epoch': String(n) });
    expect((await compare(at(3), body)).status).toBe(200);
    expect((await ask('/api/vectors/forget', 'POST', at(5), '').reply).status).toBe(200);
    for (const old of [at(4), at(), at(-1), { ...ours(), 'X-Sofa-Market-Epoch': 'x' }]) expect((await compare(old, body)).status).toBe(409);
    expect((await compare(at(5), body)).status).toBe(200);
    expect((await compare(at(6), body)).status).toBe(200);
    // An older forget (late, or from a window behind) doesn't take it back.
    expect((await ask('/api/vectors/forget', 'POST', at(2), '').reply).status).toBe(200);
    expect((await compare(at(4), body)).status).toBe(409);
    expect(vectors.asked).toHaveLength(3);
  });

  it('says there are none when the model is missing or fails', async () => {
    await start();
    vectors.can = false;
    expect((await compare(ours(), JSON.stringify({ items }))).status).toBe(503);
  });
});
