/**
 * Texts in, vectors out, for "Suggested for you". What was worked out once is kept on disk, by the
 * listing's event id, so each listing costs time only once. The file is in order of those ids, so it
 * doesn't tell what was looked at from what that was compared with, and clearing the viewing history
 * deletes it.
 */
import { fork } from 'node:child_process';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIMENSIONS, MODEL, MODEL_DIR, modelPresent } from './model.mjs';

export const MAX_ITEMS = 32, MAX_TEXT = 320;
/** Remembered vectors: about 5 MB. The oldest go first. */
const MAX_KEPT = 12_000;
const ID_BYTES = 32, RECORD = ID_BYTES + DIMENSIONS;
/**
 * Change this when the page describes listings in another way: what was kept is then out of date.
 * 2: earlier files held what was looked at, so they are deleted unread.
 */
const TEXTS = 2;
const IDLE_MS = 15_000, JOB_MS = 90_000, SAVE_MS = 5000, MAX_FAILURES = 3;

export function cacheFile(env = process.env) {
  const base = env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(homedir(), '.cache');
  return join(base, 'sofa-market', `vectors-${MODEL.revision.slice(0, 8)}-${TEXTS}.bin`);
}

/** What the page may ask: [{id, text}], or null if it is anything else. */
export function readItems(body) {
  let items;
  try { items = JSON.parse(body)?.items; } catch { return null; }
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) return null;
  const ok = items.every((i) => i && typeof i.id === 'string' && /^[0-9a-f]{64}$/.test(i.id) && typeof i.text === 'string' && i.text.length > 0 && i.text.length <= MAX_TEXT);
  return ok ? items.map(({ id, text }) => ({ id, text })) : null;
}

/**
 * Nothing of ours reaches the helper but the folder, no graphics card can be found from there, and
 * the model runtime's own reporting (to Microsoft) is off.
 */
export const helperEnv = (env = process.env) => ({ PATH: env.PATH ?? '', CUDA_VISIBLE_DEVICES: '', ORT_DISABLE_TELEMETRY: '1' });
const startWorker = (dir) => fork(fileURLToPath(new URL('./embed-worker.mjs', import.meta.url)), [dir], {
  env: helperEnv(), execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});

export class Vectors {
  #kept = new Map();
  #loaded;
  #worker = null;
  #idle;
  #saving;
  #writing = Promise.resolve();
  #era = 0;
  #failures = 0;
  #queue = Promise.resolve();
  constructor({ dir = MODEL_DIR, file = cacheFile(), start = startWorker, present = modelPresent, idleMs = IDLE_MS, jobMs = JOB_MS } = {}) {
    Object.assign(this, { dir, file, start, present, idleMs, jobMs });
  }

  /** Is there a model, and does it work? */
  async available() { return this.#failures < MAX_FAILURES && this.present(this.dir); }

  #load() {
    return (this.#loaded ??= (async () => {
      const era = this.#era;
      // Older files, from another model or an earlier version, go before anything else is done.
      await this.#removeAll(false).catch(() => {});
      // A file that is too big isn't ours.
      const bytes = await stat(this.file).then((s) => (s.size <= MAX_KEPT * RECORD ? readFile(this.file) : Buffer.alloc(0))).catch(() => Buffer.alloc(0));
      if (era !== this.#era) return; // forgotten meanwhile
      for (let at = 0; at + RECORD <= bytes.length && this.#kept.size < MAX_KEPT; at += RECORD) {
        this.#kept.set(bytes.toString('hex', at, at + ID_BYTES), new Int8Array(bytes.buffer.slice(bytes.byteOffset + at + ID_BYTES, bytes.byteOffset + at + RECORD)));
      }
    })());
  }
  #save() {
    clearTimeout(this.#saving);
    this.#saving = undefined;
    // One that failed doesn't hold up the next.
    return (this.#writing = this.#writing.catch(() => {}).then(() => this.#write()));
  }
  async #write() {
    const bytes = Buffer.alloc(this.#kept.size * RECORD);
    let at = 0;
    for (const [id, v] of [...this.#kept].sort(([a], [b]) => (a < b ? -1 : 1))) { bytes.write(id, at, 'hex'); bytes.set(new Uint8Array(v.buffer, v.byteOffset, DIMENSIONS), at + ID_BYTES); at += RECORD; }
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(`${this.file}.part`, bytes, { mode: 0o600 });
      await rename(`${this.file}.part`, this.file);
    } catch { /* worked out again next time */ }
  }

  /** Forget everything, in memory and on disk. What is being worked out now isn't kept either. */
  async forget() {
    this.#era++;
    this.#kept.clear();
    this.#loaded = Promise.resolve();
    clearTimeout(this.#saving);
    this.#saving = undefined;
    // Every version's file, and any half-written one. A failure is told, and blocks nothing after it.
    const done = this.#writing.catch(() => {}).then(() => this.#removeAll(true));
    this.#writing = done.catch(() => {});
    await done;
  }

  /** Vector files in the cache folder: all of them, or all but this version's. */
  async #removeAll(all) {
    const dir = dirname(this.file);
    let names;
    try { names = await readdir(dir); } catch (e) { if (e?.code === 'ENOENT') return; throw e; }
    await Promise.all(names.filter((f) => /^vectors-.*\.bin(\.part)?$/.test(f) && (all || (f !== basename(this.file) && f !== `${basename(this.file)}.part`))).map((f) => rm(join(dir, f), { force: true })));
    if (all) await Promise.all([rm(this.file, { force: true }), rm(`${this.file}.part`, { force: true })]);
  }

  #stop() {
    clearTimeout(this.#idle);
    const w = this.#worker;
    this.#worker = null;
    w?.kill('SIGKILL');
  }
  #work(texts, signal) {
    return new Promise((resolve, reject) => {
      const w = (this.#worker ??= this.start(this.dir)), job = Math.random();
      clearTimeout(this.#idle);
      const end = (error, vectors) => {
        clearTimeout(timer);
        w.off('message', heard).off('exit', died).off('error', died);
        signal?.removeEventListener('abort', unwanted);
        if (error) { if (!signal?.aborted) this.#failures++; this.#stop(); return reject(error); }
        this.#failures = 0;
        this.#idle = setTimeout(() => this.#stop(), this.idleMs);
        this.#idle.unref?.();
        resolve(vectors);
      };
      const heard = (m) => {
        if (m?.failed) return end(new Error(m.failed));
        if (m?.job !== job) return;
        const ok = Array.isArray(m.vectors) && m.vectors.length === texts.length && m.vectors.every((v) => v instanceof Int8Array && v.length === DIMENSIONS);
        end(ok ? null : new Error('no usable answer'), m.vectors);
      };
      const died = () => end(new Error('the model stopped'));
      // Nobody is waiting any more: a model hard at work for nothing is worse than starting it again.
      const unwanted = () => end(new Error('cancelled'));
      signal?.addEventListener('abort', unwanted);
      const timer = setTimeout(() => end(new Error('too slow')), this.jobMs);
      w.on('message', heard).on('exit', died).on('error', died);
      w.send({ job, texts }, (e) => { if (e) died(); });
    });
  }

  /** One vector for each item, in order. One question at a time; `signal`: nobody is waiting any more. */
  of(items, signal) {
    // Asked before everything was forgotten: what comes of it isn't kept.
    const era = this.#era;
    const answer = this.#queue.then(async () => {
      await this.#load();
      const fresh = [...new Map(items.filter((i) => !this.#kept.has(i.id)).map((i) => [i.id, i.text]))];
      const found = new Map(items.filter((i) => this.#kept.has(i.id)).map((i) => [i.id, this.#kept.get(i.id)]));
      if (fresh.length) {
        if (signal?.aborted) throw new Error('cancelled');
        if (!(await this.available())) throw new Error('no model');
        if (signal?.aborted) throw new Error('cancelled');
        const vectors = await this.#work(fresh.map(([, text]) => text), signal);
        fresh.forEach(([id], i) => { found.set(id, vectors[i]); if (era === this.#era) this.#kept.set(id, vectors[i]); });
        for (const id of this.#kept.keys()) { if (this.#kept.size <= MAX_KEPT) break; this.#kept.delete(id); }
        if (era === this.#era) this.#saving ??= setTimeout(() => void this.#save(), SAVE_MS);
      }
      return items.map((i) => found.get(i.id));
    });
    this.#queue = answer.catch(() => {});
    return answer;
  }

  async close() { this.#stop(); if (this.#saving) await this.#save(); await this.#writing.catch(() => {}); }
}
