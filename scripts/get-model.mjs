#!/usr/bin/env node
/**
 * npm run model: fetch the model for "Suggested for you" into model/ (about 127 MB, once).
 * Each file must have the expected size and checksum, or it is thrown away. Without the model the
 * app works as before, only without suggestions.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checksum, MODEL, MODEL_DIR } from './model.mjs';

export async function getModel({ dir = MODEL_DIR, model = MODEL, get = fetch, say = console.log } = {}) {
  await mkdir(dir, { recursive: true });
  for (const f of model.files) {
    const to = join(dir, f.name), part = `${to}.part`;
    const there = await stat(to).catch(() => null);
    if (there?.size === f.size && (await checksum(to)) === f.sha256) { say(`${f.name}: already here`); continue; }
    say(`${f.name}: downloading ${(f.size / 1e6).toFixed(1)} MB`);
    const r = await get(`${model.from}/${model.revision}/${f.path}`);
    if (!r.ok || !r.body) throw new Error(`${f.name}: the server answered ${r.status}`);
    const file = await open(part, 'w', 0o644), hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of r.body) {
        size += chunk.length;
        if (size > f.size) break;
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally { await file.close(); }
    if (size !== f.size || hash.digest('hex') !== f.sha256) { await rm(part, { force: true }); throw new Error(`${f.name}: not the file we expect, so it was thrown away`); }
    await rename(part, to);
  }
  say(`${model.name} is ready in ${dir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  getModel().catch((e) => { console.error(`No model: ${e.message}`); process.exitCode = 1; });
}
