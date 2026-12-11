/**
 * The release build scan (scripts/check-build.ts) on made-up builds, and the TV server's refusal
 * (scripts/serve.mjs) to serve a build that isn't marked as locked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_MARKERS, ORDERING_ONLY, scanBuild } from '../scripts/check-build.ts';
import { orderingRefusal } from '../scripts/serve.mjs';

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
const CLEAN = 'console.log("Buy on your phone")';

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
    build('console.log("something else")');
    expect(scanBuild(dir).problems).toEqual([`the app index.html loads lacks "${APP_MARKERS[0]}"`]);
  });

  it('fails when index.html loads nothing', () => {
    build(CLEAN);
    writeFileSync(join(dir, 'index.html'), OFF);
    expect(scanBuild(dir).problems.join('\n')).toContain('loads no app');
  });

  it.each([['an ordering build', '<meta name="sofa-market-ordering" content="on">'], ['no marker', ''], ['a commented-out marker', `<!-- ${OFF} -->`]])('fails on %s', (_, meta) => {
    build(CLEAN, meta);
    expect(scanBuild(dir).problems.join('\n')).toContain('lacks <meta name="sofa-market-ordering" content="off">');
  });
});

describe('serve.mjs and the ordering marker', () => {
  it('serves a locked build', () => {
    build(CLEAN);
    expect(orderingRefusal(dir)).toBeNull();
  });
  it.each([['an ordering build', '<meta name="sofa-market-ordering" content="on">'], ['an old build with no marker', '']])('refuses %s, saying why', (_, meta) => {
    build(CLEAN, meta);
    expect(orderingRefusal(dir)).toContain('SOFA_MARKET_ORDERING');
  });
  it('refuses a folder with no index.html', () => {
    expect(orderingRefusal(dir)).toContain("can't be read");
  });
});
