/**
 * Just enough IndexedDB for the viewing history (open, one object store, get, put, delete), as jsdom
 * has none. What it holds is kept in localStorage under its own keys, so `localStorage.clear()`
 * between runs clears it too, as a new TV would be.
 */
type Req<T = unknown> = { result: T; error: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void };
const later = (f: () => void) => void Promise.resolve().then(f);

const slot = (db: string, store: string, key: string) => `fake-idb:${db}:${store}:${key}`;

export function installFakeIndexedDB(): void {
  if (globalThis.indexedDB) return;
  const fake = {
    /** How long opening it takes, for tests of a slow (or stalled) store: `(indexedDB as { delay }).delay`. */
    delay: 0,
    /** Every write fails, as a full or broken store's would: nothing is written, and the transaction says so. */
    fail: false,
    /** If set, each write waits on it, and fails if it resolves true: for tests of writes that overlap. */
    gate: null as null | (() => Promise<boolean>),
    open(name: string) {
      const stores = new Set<string>(JSON.parse(localStorage.getItem(`fake-idb:${name}`) ?? '[]') as string[]);
      const db = {
        createObjectStore(store: string) { stores.add(store); localStorage.setItem(`fake-idb:${name}`, JSON.stringify([...stores])); },
        transaction(store: string) {
          if (!stores.has(store)) throw new Error(`no store ${store}`);
          const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error: unknown; objectStore: (s: string) => unknown } = {
            error: null,
            objectStore: () => {
              const done = <T>(result: T, write = false): Req<T> => {
                const r: Req<T> = { result, error: null }, failed = write && fake.fail;
                later(() => { if (failed) { tx.error = new Error('could not write'); tx.onerror?.(); } else tx.oncomplete?.(); });
                return r;
              };
              const gated = <T>(result: T, effect: () => void): Req<T> => {
                void fake.gate!().then((failed) => { if (failed) { tx.error = new Error('could not write'); tx.onerror?.(); } else { effect(); tx.oncomplete?.(); } });
                return { result, error: null };
              };
              return {
                get: (key: string) => done(localStorage.getItem(slot(name, store, key)) ?? undefined),
                put: (v: string, key: string) => {
                  if (fake.gate) return gated(key, () => localStorage.setItem(slot(name, store, key), v));
                  if (!fake.fail) localStorage.setItem(slot(name, store, key), v); return done(key, true);
                },
                delete: (key: string) => {
                  if (fake.gate) return gated(undefined, () => localStorage.removeItem(slot(name, store, key)));
                  if (!fake.fail) localStorage.removeItem(slot(name, store, key)); return done(undefined, true);
                },
              };
            },
          };
          return tx;
        },
      };
      const req: Req = { result: db, error: null };
      const opened = () => { if (!localStorage.getItem(`fake-idb:${name}`)) req.onupgradeneeded?.(); req.onsuccess?.(); };
      if (fake.delay) setTimeout(opened, fake.delay); else later(opened);
      return req;
    },
  };
  globalThis.indexedDB = fake as unknown as IDBFactory;
}
