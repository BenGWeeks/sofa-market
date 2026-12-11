// `npm run check`, after the build: the page in this repo's dist/ is the release the TV gets, with
// ordering, payments and order-posting locked off. `node scripts/check-build.ts` always scans the
// repo's own dist/ (nothing in the environment can point it elsewhere); the tests call scanBuild
// on made-up builds. (Modelled on Sofa Live's and Sofa Podcasts' scripts/check-build.ts.)
//
// - index.html must carry exactly one <meta name="sofa-market-ordering" content="off"> (the same check
//   scripts/serve.mjs makes), which vite.config.ts writes into every build: a build made with
//   SOFA_MARKET_ORDERING set says "on" instead. The strings are ASCII, so no escaping can hide them.
// - There must be no sourcemaps: they keep the source of code the build dropped.
// - The app is what index.html loads (comments taken out): its module script, then every script
//   and stylesheet reachable from it. That app must be there ("Buy on your phone" is its own
//   marker), or the scan has looked at the wrong thing.
// - No file anywhere in the build may hold what ordering would: its screens, buttons and messages.
// - Follow is on (src/lib/features.ts: FOLLOWING must be true), so its code must really be in the app:
//   its question, the key it keeps the known list under, and its lock.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markerRefusal } from './serve.mjs';
import { FOLLOWING } from '../src/lib/features.ts';

export const DIST = join(fileURLToPath(new URL('..', import.meta.url)), 'dist');

/** Strings only ordering's code holds: the locked build drops all of it. */
export const ORDERING_ONLY = [
  'Buy from the shop',
  'Add to cart',
  'Your cart is empty',
  'No orders yet',
  'Place order',
  'Approve it on your phone',
  'This TV is still placing your last order',
  'Orders you place from this TV appear here',
  'order-payment',
];
/** Strings the app itself must hold, in the locked build: it is really there. */
export const APP_MARKERS = ['Buy on your phone', 'See it on your phone', 'Private keys (nsec) are never accepted'];
/** Strings only Follow's code holds: with FOLLOWING on, the app must hold them. */
export const FOLLOW_MARKERS = ['This updates your public Nostr follow list', 'Your list: ', 'sofa-market:follow-known:', 'sofa-market-follow:', 'New from shops you follow'];

export interface ScanResult {
  problems: string[];
  /** Files index.html loads, directly or not. */
  loaded: number;
}

/** Scan the build in `dir`, made with these flags (the source's own, unless a test says otherwise). */
export function scanBuild(dir: string, flags: { FOLLOWING: boolean } = { FOLLOWING }): ScanResult {
  const problems: string[] = [];
  if (flags.FOLLOWING !== true) problems.push(`FOLLOWING must be true in this version (it is ${String(flags.FOLLOWING)})`);

  /** A path the page asks for ("/assets/x.js", "./x.js", "assets/x.js"), as a file in the build, or null. */
  const inBuild = (ref: string, from: string): string | null => {
    const clean = ref.split(/[?#]/)[0]!;
    const file = normalize(clean.startsWith('/') ? join(dir, clean) : clean.startsWith('./') || clean.startsWith('../') ? join(dirname(from), clean) : join(dir, clean));
    return file.startsWith(dir + sep) && existsSync(file) && statSync(file).isFile() ? file : null;
  };

  const index = join(dir, 'index.html');
  // Comments taken out first: a commented-out <script> or <meta> loads or says nothing.
  const raw = existsSync(index) ? readFileSync(index, 'utf8') : '';
  // The marker is checked on the page exactly as the server sends it, so the scan and the server agree.
  const marker = markerRefusal(raw);
  const html = raw.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  if (marker) problems.push(marker);
  const entries = [...html.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => inBuild(m[1]!, index)).filter((f): f is string => !!f);
  if (!entries.length) problems.push('index.html loads no app (no module script found in the build)');
  const styles = [...html.matchAll(/<link\b[^>]*\brel=["'](?:stylesheet|modulepreload)["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi)].map((m) => inBuild(m[1]!, index)).filter((f): f is string => !!f);

  // Everything the entry can load: static and dynamic imports and Vite's preload lists name the files.
  const reachable = new Set<string>();
  const queue = [...entries, ...styles];
  while (queue.length) {
    const file = queue.shift()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!file.endsWith('.js')) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/["'`]((?:\.{1,2}\/|\/?assets\/)[\w./-]+\.(?:js|css))["'`]/g)) {
      const next = inBuild(m[1]!, file);
      if (next && !reachable.has(next)) queue.push(next);
    }
  }
  const app = [...reachable].map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const s of APP_MARKERS) if (!app.includes(s)) problems.push(`the app index.html loads lacks "${s}"`);
  // Follow is on: its code must really be in the app.
  if (flags.FOLLOWING) for (const s of FOLLOW_MARKERS) if (!app.includes(s)) problems.push(`the app index.html loads lacks Follow's "${s}" (FOLLOWING is on)`);

  const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  const sourcemaps: string[] = [];
  for (const file of existsSync(dir) ? files(dir) : []) {
    if (file.endsWith('.map')) { sourcemaps.push(file.slice(dir.length + 1)); continue; } // they keep the source of code the build dropped
    if (!/\.(js|mjs|html|css|json|webmanifest|svg|txt)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (/\.(js|mjs|css)$/.test(file) && /sourceMappingURL\s*=\s*data:/i.test(text)) sourcemaps.push(`${file.slice(dir.length + 1)} (inline)`);
    for (const s of ORDERING_ONLY) if (text.includes(s)) problems.push(`${file.slice(dir.length + 1)} holds "${s}" (ordering is locked off)`);
  }
  if (sourcemaps.length) problems.push(`sourcemaps are on (${sourcemaps.join(', ')}): they hold source text the build dropped, so the scan can't tell; build without them`);
  return { problems, loaded: reachable.size };
}

// Run as a script: the repo's own dist/, and only that.
const asScript = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (asScript) {
  const { problems, loaded } = scanBuild(DIST);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`build scan passed: ordering locked, Follow in the app (${loaded} files loaded from index.html)`);
}
