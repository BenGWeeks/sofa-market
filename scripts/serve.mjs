#!/usr/bin/env node
/**
 * Serves the built app (dist/) on http://127.0.0.1:8742 for the TV. Node 20.19+, and one dependency, parse5, to read
 * the ordering marker (suggestions need two more, loaded in a process of their own, and only if they are there).
 *
 * Loopback only, nothing outside dist/ (links inside it aren't followed). index.html is sent with "no-cache" so a rebuild shows up
 * on the next load; Vite's hashed files under /assets/ are cached for good.
 *
 * It also lets the page search by voice without ever touching the microphone (./dictate.mjs):
 *   GET  /api/capabilities   {"dictation": true|false, "suggestions": true|false}
 *   POST /api/dictate        asks Sofa to listen; answers with the words
 *
 * And it compares listings for "Suggested for you", on this computer only (./vectors.mjs):
 *   POST /api/vectors        {items: [{id, text}]} -> {ok, vectors: [base64]}; refused (409) if its
 *                            X-Sofa-Market-Epoch is older than the one the last forget came with
 *
 *   node scripts/serve.mjs [--port 8742] [--dir dist] [--allow-ordering-build]
 *
 * It refuses to serve a build whose index.html doesn't say <meta name="sofa-market-ordering" content="off">
 * (vite.config.ts writes it): that build can order. Only a developer passes --allow-ordering-build.
 */
import { readFileSync } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
import { controlSocketPath, dictate, dictationAvailable } from './dictate.mjs';
import { MAX_ITEMS, readItems, Vectors } from './vectors.mjs';

const HOST = '127.0.0.1';
const MAX_BODY = MAX_ITEMS * 4096;
/** Questions waiting for the model. */
const MAX_WAITING = 4;

/** The whole body, or null if it is longer than anything we expect. */
async function read(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) return null; chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * What the page may load. Only our own scripts, and nothing may be embedded or embed us. Pictures
 * and relays live on servers all over the internet, so those stay open, but https and wss only.
 * (Svelte sets a few styles through style="…", hence style-src-attr.)
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' https: data:",
  "connect-src 'self' https: wss:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Why an /api request is refused, or null if it came from our own page.
 *
 * Being on loopback isn't enough: any web page open on the TV could send requests here. The exact
 * Host stops a site that points its own name at 127.0.0.1 (DNS rebinding). For anything that acts,
 * the exact Origin and a custom header (which a page elsewhere can't add without our permission,
 * and we never give it) stop every other page.
 */
export function refusal(req, port, acts) {
  const host = `${HOST}:${port}`;
  const from = req.socket.remoteAddress;
  if (from !== '127.0.0.1' && from !== '::ffff:127.0.0.1') return 'Only this computer may ask';
  if (req.headers.host !== host) return 'Wrong host';
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return 'Wrong site';
  if (!acts) return null;
  if (req.headers.origin !== `http://${host}`) return 'Wrong origin';
  if (req.headers['x-sofa-market'] !== '1') return 'Missing header';
  return null;
}

/** Exit status when the server refuses to start (EX_CONFIG): deploy/sofa-market.service lists it in RestartPreventExitStatus, so systemd doesn't retry in a loop. */
export const REFUSED_EXIT = 78;

/**
 * Why this index.html (its text) must not be served, or null if it says, exactly once, that
 * ordering is off. A missing, "on", repeated, commented-out or text-only marker all refuse. scripts/check-build.ts
 * uses this too, so the scan and the server can't disagree.
 */
export function markerRefusal(html) {
  // Read as a browser reads it (parse5, the HTML standard's parser): comments, <title>, <script>, attribute values and
  // character references all land where a browser puts them, so text that only looks like a tag is never counted.
  const says = [];
  // Every tag named sofa-market-ordering anywhere (even inside <template>) counts toward "more than one", but only one
  // sitting directly in the document's <head>, saying exactly "off", can authorise serving.
  let inHead = 0;
  const walk = (node, parent) => {
    if (node.nodeName === 'meta' && node.attrs.find((a) => a.name === 'name')?.value.trim().toLowerCase() === 'sofa-market-ordering') {
      says.push(node.attrs.find((a) => a.name === 'content')?.value ?? '');
      if (parent?.nodeName === 'head' && parent.parentNode?.nodeName === 'html') inHead++;
    }
    if (node.content) walk(node.content, node); // <template>: counted, never in <head> itself
    for (const child of node.childNodes ?? []) walk(child, node);
  };
  walk(parse(html), null);
  if (says.length > 1) return `index.html has ${says.length} sofa-market-ordering tags (exactly one, saying "off", is allowed)`;
  if (!says.length) return 'index.html lacks <meta name="sofa-market-ordering" content="off">: this build is old or was not made by this repo\'s vite.config.ts, so it may be able to order';
  if (says[0] !== 'off' || inHead !== 1) return says[0] === 'off' ? 'index.html\'s sofa-market-ordering tag isn\'t in its <head>, where this repo\'s vite.config.ts puts it' : `index.html says ordering is "${says[0]}": this build was made with SOFA_MARKET_ORDERING set, so it can order`;
  // Fail closed as well: the marker's name, written plainly, must appear exactly once in the whole text (the one real tag).
  const seen = html.match(/sofa-market-ordering/gi)?.length ?? 0;
  if (seen !== 1) return `index.html mentions sofa-market-ordering ${seen} times (exactly one <meta> tag, saying "off", is allowed)`;
  return null;
}

/** Why `root` must not be served, or null if its index.html, as it is now, says ordering is off. */
export function orderingRefusal(root) {
  try { return markerRefusal(readFileSync(join(root, 'index.html'), 'utf8')); } catch { return `${join(root, 'index.html')} can't be read`; }
}

/** The file at `name` under `root`, unless it is reached through a symlink, which could lead anywhere. */
async function file(root, path) {
  try {
    if (await realpath(path) !== join(await realpath(root), path.slice(root.length))) return null;
    const s = await stat(path);
    return s.isFile() ? s : null;
  } catch {
    return null;
  }
}

/** `allowOrdering`: serve builds that may order too (a developer testing it; --allow-ordering-build). */
export function createMarketServer({ root, port, socketPath = controlSocketPath(), dictateTimeoutMs, vectors = new Vectors(), allowOrdering = false }) {
  const json = (res, status, body) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  };
  let listening = false, waiting = 0;
  /**
   * The page's follows epoch (X-Sofa-Market-Epoch, a number that only grows) as of the last forget. A
   * question sent under an older one comes from a window that hasn't heard of a sign-out yet: what it
   * asks may have been read for the shops somebody followed, so it isn't worked out, or kept.
   */
  let forgotAt = 0;
  const epochOf = (req) => { const n = Number(req.headers['x-sofa-market-epoch']); return Number.isSafeInteger(n) && n >= 0 ? n : 0; };

  async function api(req, res, pathname) {
    const acts = ['/api/dictate', '/api/vectors', '/api/vectors/forget'].includes(pathname);
    const method = acts ? 'POST' : 'GET';
    if (!acts && pathname !== '/api/capabilities') return json(res, 404, { ok: false, error: 'invalid', message: 'Not found' });
    if (req.method !== method) { res.setHeader('Allow', method); return json(res, 405, { ok: false, error: 'invalid', message: `Use ${method}` }); }
    const no = refusal(req, server.address()?.port ?? port, acts);
    if (no) return json(res, 403, { ok: false, error: 'invalid', message: no });
    if (pathname === '/api/vectors') return compare(req, res);
    req.resume(); // a body, if any, is thrown away: nothing from the page reaches Sofa
    if (pathname === '/api/vectors/forget') { forgotAt = Math.max(forgotAt, epochOf(req)); return vectors.forget().then(() => json(res, 200, { ok: true })); }
    if (!acts) return json(res, 200, { dictation: await dictationAvailable(socketPath), suggestions: await vectors.available() });

    if (listening) return json(res, 409, { ok: false, error: 'busy', message: 'Already listening' });
    listening = true;
    // The page gave up (Back, or closed): hang up on Sofa, so it stops listening.
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      json(res, 200, await dictate(socketPath, { signal: abort.signal, timeoutMs: dictateTimeoutMs }));
    } finally {
      listening = false;
    }
  }

  async function compare(req, res) {
    const body = await read(req), items = body === null ? null : readItems(body);
    if (items && epochOf(req) < forgotAt) return json(res, 409, { ok: false, error: 'forgotten', message: 'Asked before the last forget' });
    if (!items) { res.setHeader('Connection', 'close'); return json(res, 400, { ok: false, error: 'invalid', message: 'Not a list of texts' }); }
    if (waiting >= MAX_WAITING) return json(res, 409, { ok: false, error: 'busy', message: 'Already working' });
    waiting++;
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      json(res, 200, { ok: true, vectors: (await vectors.of(items, abort.signal)).map((v) => Buffer.from(v.buffer, v.byteOffset, v.length).toString('base64')) });
    } catch { json(res, 503, { ok: false, error: 'unavailable', message: 'No suggestions just now' }); } finally { waiting--; }
  }

  async function page(req, res, name) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const pathname = name.endsWith('/') ? `${name}index.html` : name;
    const path = resolve(join(root, pathname));
    if (!path.startsWith(root + sep)) return res.writeHead(403).end();
    if (!await file(root, path)) return res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    const isHtml = extname(path).toLowerCase() === '.html';
    // Opened once: the size, the date and the bytes (checked, for a page) all come from this one file, even if a rebuild replaces it.
    let fh;
    try { fh = await open(path, 'r'); } catch (e) {
      if (e?.code === 'ENOENT') return res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      throw e;
    }
    try {
      const s = await fh.stat();
      if (!s.isFile()) return res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      const headers = {
        'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': s.size,
        'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'Last-Modified': s.mtime.toUTCString(),
      };
      if (isHtml) {
        // Every page needs the page itself AND the root index.html to say "off" (checked on every request: a rebuild under a running server can change what it holds).
        const bytes = await fh.readFile();
        const why = allowOrdering ? null : markerRefusal(bytes.toString('utf8')) ?? (path === join(root, 'index.html') ? null : orderingRefusal(root));
        if (why) {
          console.error(`Sofa Market: refusing to serve ${pathname}: ${why}`);
          return res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(`Sofa Market is not serving this build: ${why}.\nRebuild without SOFA_MARKET_ORDERING.`);
        }
        res.writeHead(200, { ...headers, 'Content-Length': bytes.length });
        return res.end(req.method === 'HEAD' ? undefined : bytes);
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      await new Promise((done) => {
        const out = fh.createReadStream({ autoClose: false, start: 0 });
        out.on('error', () => { res.destroy(); done(); }).on('end', done);
        res.on('close', () => { out.destroy(); done(); });
        out.pipe(res);
      });
    } finally {
      await fh.close().catch(() => {});
    }
  }

  const server = createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP);
    // The page never uses the TV's own devices: Sofa does the listening.
    res.setHeader('Permissions-Policy', 'microphone=(), camera=(), geolocation=()');
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
      if (pathname.includes('\0')) throw new Error('bad path');
    } catch {
      res.writeHead(400).end();
      return;
    }
    (pathname.startsWith('/api/') ? api(req, res, pathname) : page(req, res, pathname))
      .catch(() => { if (res.headersSent) res.destroy(); else res.writeHead(500).end(); });
  });
  server.on('close', () => void vectors.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
  };
  const port = Number(arg('port', process.env.PORT || 8742));
  const root = resolve(arg('dir', fileURLToPath(new URL('../dist', import.meta.url))));
  const allowed = process.argv.includes('--allow-ordering-build');
  const why = orderingRefusal(root);
  if (why && !allowed) {
    console.error(`Sofa Market: refusing to serve ${root}: ${why}.\nRebuild without SOFA_MARKET_ORDERING (npm run build); a developer testing ordering can pass --allow-ordering-build.`);
    process.exit(REFUSED_EXIT);
  }
  if (why) console.warn(`Sofa Market: WARNING serving a build that may order (--allow-ordering-build): ${why}`);
  const server = createMarketServer({ root, port, allowOrdering: allowed });
  server.listen(port, HOST, () => console.log(`Sofa Market: serving ${root} on http://${HOST}:${port}/`));
  const stop = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
