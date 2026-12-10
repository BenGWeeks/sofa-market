/**
 * One window at a time may show or change orders. Sofa only ever opens one, but nothing stops a
 * second tab in a browser: each would overwrite what the other saved, and go on showing a code to
 * pay after the other had cancelled. The browser hands the lock to one of them, and takes it back
 * when that window closes, crashes or is reloaded.
 */
export const OTHER_WINDOW = 'Sofa Market is already open in another window.';

export class OnlyWindow {
  /** True once this window has the lock. It is then kept for as long as the window is open. */
  held = false;

  /** Resolves when it is known. Without the Web Locks API there is no telling, so the answer is no. */
  claim(locks: Pick<LockManager, 'request'> | null = globalThis.navigator?.locks ?? null, name = 'sofa-market:orders'): Promise<boolean> {
    if (!locks || this.held) return Promise.resolve(this.held);
    return new Promise((resolve) => {
      locks.request(name, { ifAvailable: true }, (lock) => {
        this.held = lock !== null;
        resolve(this.held);
        return lock ? new Promise(() => {}) : undefined;
      }).catch(() => resolve(false));
    });
  }
}
