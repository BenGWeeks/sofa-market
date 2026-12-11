/**
 * The release build scan (scripts/check-build.ts) on made-up builds, and the TV server's refusal
 * (scripts/serve.mjs) to serve a build that isn't marked as locked.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_MARKERS, FOLLOW_MARKERS, ORDERING_ONLY, scanBuild } from '../scripts/check-build.ts';
import { createMarketServer, orderingRefusal, REFUSED_EXIT } from '../scripts/serve.mjs';

const ROOT = join(import.meta.dirname, '..');

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sofa-market-scan-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OFF = '<meta name="sofa-market-ordering" content="off">';
/** A build: index.html loading one script that holds `js`. */
function build(js: string, meta: string = OFF) {
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<!doctype html><html><head>${meta}<script type="module" crossorigin src="/assets/index-abc.js"></script></head><body></body></html>`);
  writeFileSync(join(dir, 'assets', 'index-abc.js'), js);
}
const CLEAN = `console.log(${JSON.stringify([...APP_MARKERS, ...FOLLOW_MARKERS])})`;

describe('build scan', () => {
  it('passes a clean, locked build', () => {
    build(CLEAN);
    expect(scanBuild(dir)).toEqual({ problems: [], loaded: 1 });
  });

  it.each(ORDERING_ONLY)('fails when the build holds "%s"', (s) => {
    build(`${CLEAN};"${s}"`);
    expect(scanBuild(dir).problems.join('\n')).toContain(`holds "${s}"`);
  });

  it('fails when an ordering string is in a file index.html does not load', () => {
    build(CLEAN);
    writeFileSync(join(dir, 'assets', 'other.js'), 'Add to cart');
    expect(scanBuild(dir).problems.join('\n')).toContain('holds "Add to cart"');
  });

  it('fails without "Buy on your phone": it did not scan the real app', () => {
    build(`console.log(${JSON.stringify([...APP_MARKERS.slice(1), ...FOLLOW_MARKERS])})`);
    expect(scanBuild(dir).problems).toEqual([`the app index.html loads lacks "Buy on your phone"`]);
  });

  it.each(FOLLOW_MARKERS)('fails without Follow\'s "%s": FOLLOWING is on, so its code must be in the app', (s) => {
    build(`console.log(${JSON.stringify([...APP_MARKERS, ...FOLLOW_MARKERS.filter((m) => m !== s)])})`);
    expect(scanBuild(dir).problems).toEqual([`the app index.html loads lacks Follow's "${s}" (FOLLOWING is on)`]);
  });

  it('fails unless FOLLOWING is true, and Follow\'s code is still no excuse for ordering\'s', () => {
    build(CLEAN);
    expect(scanBuild(dir, { FOLLOWING: false }).problems).toEqual(['FOLLOWING must be true in this version (it is false)']);
    build(`${CLEAN};"Place order"`);
    expect(scanBuild(dir).problems.join('\n')).toContain('holds "Place order"');
  });

  it('fails when index.html loads nothing', () => {
    build(CLEAN);
    writeFileSync(join(dir, 'index.html'), OFF);
    expect(scanBuild(dir).problems.join('\n')).toContain('loads no app');
  });

  it.each([['an ordering build', '<meta name="sofa-market-ordering" content="on">', 'says ordering is "on"'], ['no marker', '', 'lacks <meta name="sofa-market-ordering" content="off">'], ['a commented-out marker', `<!-- ${OFF} -->`, 'lacks <meta']])('fails on %s', (_, meta, why) => {
    build(CLEAN, meta);
    expect(scanBuild(dir).problems.join('\n')).toContain(why);
  });

  it('fails on two tags, one saying on and one off', () => {
    build(CLEAN, `${OFF}<meta name="sofa-market-ordering" content="on">`);
    expect(scanBuild(dir).problems.join('\n')).toContain('2 sofa-market-ordering tags');
  });

  it('says "sourcemaps are on" instead of listing strings held only in a map', () => {
    build(CLEAN);
    writeFileSync(join(dir, 'assets', 'index-abc.js.map'), '{"sourcesContent":["Add to cart"]}');
    const { problems } = scanBuild(dir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sourcemaps are on');
  });

  it('says "sourcemaps are on" for an inline sourcemap in a .js or .css file', () => {
    build(`${CLEAN}\n//# sourceMappingURL=data:application/json;base64,e30=`);
    expect(scanBuild(dir).problems.join('\n')).toContain('sourcemaps are on');
  });

  it('says "sourcemaps are on" for DATA: in capitals, and spaces around =', () => {
    build(`${CLEAN}\n//# sourceMappingURL = DATA:application/json;base64,e30=`);
    expect(scanBuild(dir).problems.join('\n')).toContain('sourcemaps are on');
  });

  it.each([['marker text in the title', `${OFF}<title>sofa-market-ordering</title>`], ['a character reference in the name', '<meta name="sofa&#45;market-ordering" content="on">'], ['marker text in another tag\'s attribute, with no real tag', '<link rel="x" title=\'<meta name="sofa-market-ordering" content="off">\'>']])('fails closed on %s', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toBeTruthy();
  });
  it.each([['inside the title', '<title><meta name="sofa-market-ordering" content="off"></title>'], ['inside a script', '<script>"<meta name=\'sofa-market-ordering\' content=\'off\'>"</script>'], ['inside a textarea', '<textarea><meta name="sofa-market-ordering" content="off"></textarea>']])('refuses a page whose only off marker is text %s (not a real tag), in the server and the scan', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toMatch(/lacks/);
    expect(scanBuild(dir).problems.join('\n')).toMatch(/lacks/);
  });
  it('the scan and the server agree on a second mention of the marker in a comment (both refuse)', () => {
    build(CLEAN, `${OFF}<!-- sofa-market-ordering -->`);
    expect(orderingRefusal(dir)).toBeTruthy();
    expect(scanBuild(dir).problems.join('\n')).toMatch(/mentions sofa-market-ordering 2 times/);
  });
  it('reads attributes as a browser does: "<style>" inside an attribute, or an & in another tag, is harmless', () => {
    build(CLEAN, `<link rel="x" title="Using <style>">${OFF}<meta property="og:url" content="https://x.example/?a=1&amp;b=2">`);
    expect(orderingRefusal(dir)).toBeNull();
  });
  it.each([['inside a <template>', '<template><meta name="sofa-market-ordering" content="off"></template>'], ['in capitals', '<meta name="sofa-market-ordering" content="OFF">'], ['padded', '<meta name="sofa-market-ordering" content=" off ">']])('refuses an off marker %s', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toBeTruthy();
  });
  it('still passes the plain Vite tag', () => {
    build(CLEAN, '<title>Sofa Market</title><meta name="sofa-market-ordering" content="off">');
    expect(orderingRefusal(dir)).toBeNull();
  });

  it.each([['data-content before content', '<meta name="sofa-market-ordering" data-content="off" content="on">'], ['unquoted on beside a quoted off', `${OFF}<meta name=sofa-market-ordering content=on>`]])('refuses %s', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toMatch(/ordering/);
  });
  it('accepts a single unquoted off tag', () => {
    build(CLEAN, '<meta name=sofa-market-ordering content=off>');
    expect(orderingRefusal(dir)).toBeNull();
  });

  it('is ASCII-only, so no escaping can hide a string', () => {
    for (const s of [...ORDERING_ONLY, ...APP_MARKERS]) expect(s).toMatch(/^[\x20-\x7e]+$/);
  });

  it('every ordering string is still in src/ (so a rename can\'t quietly blind the scan)', () => {
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
    const src = files(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const s of [...ORDERING_ONLY, ...APP_MARKERS]) expect(src, s).toContain(s);
  });
});

/** The real vite.config.ts, built into `out`; the environment is the one a shell would give it. */
function realBuild(out: string, ordering: boolean) {
  const { VITEST, VITEST_WORKER_ID, VITEST_POOL_ID, SOFA_MARKET_ORDERING, ...env } = process.env;
  void [VITEST, VITEST_WORKER_ID, VITEST_POOL_ID, SOFA_MARKET_ORDERING];
  execFileSync(join(ROOT, 'node_modules', '.bin', 'vite'), ['build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: ROOT, env: { ...env, NODE_ENV: 'production', ...(ordering ? { SOFA_MARKET_ORDERING: 'developer-testing-only' } : {}) }, stdio: 'pipe' });
}

describe('the real vite build', () => {
  it('locked: the scan passes', () => {
    realBuild(dir, false);
    expect(scanBuild(dir).problems).toEqual([]);
  }, 60_000);

  it('with SOFA_MARKET_ORDERING set: the scan reports the marker and every ordering string', () => {
    realBuild(dir, true);
    const text = scanBuild(dir).problems.join('\n');
    expect(text).toContain('says ordering is "on"');
    for (const s of ORDERING_ONLY) expect(text, s).toContain(`holds "${s}"`);
  }, 60_000);
});

describe('serve.mjs and the ordering marker', () => {
  it('serves a locked build', () => {
    build(CLEAN);
    expect(orderingRefusal(dir)).toBeNull();
  });
  it.each([['an ordering build', '<meta name="sofa-market-ordering" content="on">'], ['an old build with no marker', '']])('refuses %s, saying why', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toMatch(/ordering/);
  });
  it('refuses a folder with no index.html', () => {
    expect(orderingRefusal(dir)).toContain("can't be read");
  });
  it('refuses two tags, one saying on', () => {
    build(CLEAN, `${OFF}<meta name="sofa-market-ordering" content="on">`);
    expect(orderingRefusal(dir)).toContain('2 sofa-market-ordering tags');
  });

  it('checks the page it sends, not index.html: another .html saying "on" is refused', async () => {
    build(CLEAN);
    writeFileSync(join(dir, 'other.html'), '<meta name="sofa-market-ordering" content="on">');
    const server = createMarketServer({ root: dir, socketPath: null, vectors: { available: async () => false, of: async () => [], close: async () => {} } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const get = (path: string) => new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }).on('error', reject).end();
    });
    try {
      expect(await get('/')).toBe(200);
      expect(await get('/other.html')).toBe(503);
      writeFileSync(join(dir, 'ok.html'), OFF);
      expect(await get('/ok.html')).toBe(200);
      build(CLEAN, '<meta name="sofa-market-ordering" content="on">'); // root says on, the sibling says off
      expect(await get('/ok.html')).toBe(503);
      expect(await get('/gone.html')).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it('refuses the next page after a rebuild under a running server turns ordering on', async () => {
    build(CLEAN);
    const server = createMarketServer({ root: dir, socketPath: null, vectors: { available: async () => false, of: async () => [], close: async () => {} } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const get = () => new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: '/', headers: { Host: `127.0.0.1:${port}` } }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode!, body })); }).on('error', reject).end();
    });
    try {
      expect((await get()).status).toBe(200);
      build(CLEAN, '<meta name="sofa-market-ordering" content="on">'); // the rebuild
      const after = await get();
      expect(after.status).toBe(503);
      expect(after.body).toContain('ordering');
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('serve.mjs from the command line', () => {
  const serve = ROOT + '/scripts/serve.mjs';
  it('refuses to start on an ordering build, with its own exit status', () => {
    build(CLEAN, '<meta name="sofa-market-ordering" content="on">');
    const r = spawnSync(process.execPath, [serve, '--dir', dir, '--port', '0'], { encoding: 'utf8', timeout: 20_000 });
    expect(r.status).toBe(REFUSED_EXIT);
    expect(r.stderr).toContain('refusing to serve');
    expect(r.stderr).toContain('--allow-ordering-build');
  });
  it('starts on an ordering build with --allow-ordering-build, and says so', async () => {
    build(CLEAN, '<meta name="sofa-market-ordering" content="on">');
    const child = spawn(process.execPath, [serve, '--dir', dir, '--port', '0', '--allow-ordering-build'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    try {
      for (let i = 0; i < 200 && !out.includes('serving'); i++) await new Promise((r) => setTimeout(r, 50));
      expect(out).toContain('serving');
      expect(err).toContain('WARNING');
    } finally {
      child.kill('SIGTERM');
    }
  });
});
