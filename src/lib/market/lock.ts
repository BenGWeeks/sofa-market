/**
 * One window at a time may write orders. Sofa only ever opens one, but nothing stops a second tab
 * in a browser, and each would overwrite what the other saved. The browser hands the lock to one
 * of them and takes it back when that window closes, crashes or is reloaded.
 */
export class OnlyWindow {
  /** True once this window has the lock. Until then, and in any other window, orders can't be changed. */
  held = false;

  /** Resolves when it is known. Without the Web Locks API there is no telling, so the answer is no. */
  claim(locks: Pick<LockManager, 'request'> | null = globalThis.navigator?.locks ?? null, name = 'sofa-market:orders'): Promise<boolean> {
    if (!locks) return Promise.resolve(false);
    return new Promise((resolve) => {
      locks.request(name, { ifAvailable: true }, (lock) => {
        this.held = lock !== null;
        resolve(this.held);
        return lock ? new Promise(() => {}) : undefined; // kept for as long as the window is open
      }).catch(() => resolve(false));
    });
  }
}
