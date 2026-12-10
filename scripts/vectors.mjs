/**
 * Texts in, vectors out, for "Suggested for you". What was worked out once is kept on disk, by the
 * listing's event id, so each listing costs time only once. The file holds what Home read from the
 * relays. It says nothing about what anybody looked at.
 */
import { fork } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIMENSIONS, MODEL, MODEL_DIR, modelPresent } from './model.mjs';

export const MAX_ITEMS = 32, MAX_TEXT = 480;
/** Remembered vectors: about 5 MB. The oldest go first. */
const MAX_KEPT = 12_000;
const ID_BYTES = 32, RECORD = ID_BYTES + DIMENSIONS;
/** Change this when the page describes listings in another way: what was kept is then out of date. */
const TEXTS = 1;
const IDLE_MS = 60_000, JOB_MS = 90_000, SAVE_MS = 5000, MAX_FAILURES = 3;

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

const startWorker = (dir) => fork(fileURLToPath(new URL('./embed-worker.mjs', import.meta.url)), [dir], {
  // Nothing of ours reaches it but the folder, and no graphics card can be found from there.
  env: { PATH: process.env.PATH ?? '', CUDA_VISIBLE_DEVICES: '' }, execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});

export class Vectors {
  #kept = new Map();
  #loaded;
  #worker = null;
  #idle;
  #saving;
  #failures = 0;
  #queue = Promise.resolve();
  constructor({ dir = MODEL_DIR, file = cacheFile(), start = startWorker, present = modelPresent, idleMs = IDLE_MS, jobMs = JOB_MS } = {}) {
    Object.assign(this, { dir, file, start, present, idleMs, jobMs });
  }

  /** Is there a model, and does it work? */
  async available() { return this.#failures < MAX_FAILURES && this.present(this.dir); }

  #load() {
    return (this.#loaded ??= (async () => {
      const bytes = await readFile(this.file).catch(() => Buffer.alloc(0));
      for (let at = 0; at + RECORD <= bytes.length && this.#kept.size < MAX_KEPT; at += RECORD) {
        this.#kept.set(bytes.toString('hex', at, at + ID_BYTES), new Int8Array(bytes.buffer.slice(bytes.byteOffset + at + ID_BYTES, bytes.byteOffset + at + RECORD)));
      }
    })());
  }
  async #save() {
    clearTimeout(this.#saving);
    this.#saving = undefined;
    const bytes = Buffer.alloc(this.#kept.size * RECORD);
    let at = 0;
    for (const [id, v] of this.#kept) { bytes.write(id, at, 'hex'); bytes.set(new Uint8Array(v.buffer, v.byteOffset, DIMENSIONS), at + ID_BYTES); at += RECORD; }
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(`${this.file}.part`, bytes, { mode: 0o600 });
      await rename(`${this.file}.part`, this.file);
    } catch { /* worked out again next time */ }
  }

  #stop() {
    clearTimeout(this.#idle);
    const w = this.#worker;
    this.#worker = null;
    w?.kill('SIGKILL');
  }
  #work(texts) {
    return new Promise((resolve, reject) => {
      const w = (this.#worker ??= this.start(this.dir)), job = Math.random();
      clearTimeout(this.#idle);
      const end = (error, vectors) => {
        clearTimeout(timer);
        w.off('message', heard).off('exit', died).off('error', died);
        if (error) { this.#failures++; this.#stop(); return reject(error); }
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
      const timer = setTimeout(() => end(new Error('too slow')), this.jobMs);
      w.on('message', heard).on('exit', died).on('error', died);
      w.send({ job, texts }, (e) => { if (e) died(); });
    });
  }

  /** One vector for each item, in order. One question at a time; `signal`: nobody is waiting any more. */
  of(items, signal) {
    const answer = this.#queue.then(async () => {
      await this.#load();
      const fresh = [...new Map(items.filter((i) => !this.#kept.has(i.id)).map((i) => [i.id, i.text]))];
      const found = new Map(items.filter((i) => this.#kept.has(i.id)).map((i) => [i.id, this.#kept.get(i.id)]));
      if (fresh.length) {
        if (signal?.aborted) throw new Error('cancelled');
        if (!(await this.available())) throw new Error('no model');
        const vectors = await this.#work(fresh.map(([, text]) => text));
        fresh.forEach(([id], i) => { found.set(id, vectors[i]); this.#kept.set(id, vectors[i]); });
        for (const id of this.#kept.keys()) { if (this.#kept.size <= MAX_KEPT) break; this.#kept.delete(id); }
        this.#saving ??= setTimeout(() => void this.#save(), SAVE_MS);
      }
      return items.map((i) => found.get(i.id));
    });
    this.#queue = answer.catch(() => {});
    return answer;
  }

  async close() { this.#stop(); if (this.#saving) await this.#save(); }
}
