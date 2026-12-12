/**
 * Screens as a stack, mirrored in the browser history, so the remote's Back works the way Sofa
 * sends it to web apps (Alt+Left = history back) as well as Escape/Backspace on a keyboard.
 * Dialogs sit over the current screen and are history entries too, so Back closes them first.
 *
 * The history holds one guard entry below the app. Going back onto it means "Back with nowhere
 * left to go": from another tab we return to Home; on Home we ask Sofa for its home screen by
 * putting "[sofa:home]" at the start of the window title for a moment.
 * (Pattern from sofa-podcasts.)
 */
import type { Market } from '../market/model';

export type Dialog =
  | { kind: 'keyboard'; title: string; value?: string; hint?: string; submitLabel?: string; secret?: boolean; onSubmit: (value: string) => void | Promise<void> }
  | { kind: 'confirm'; title: string; body: string; confirmLabel: string; danger?: boolean; onConfirm: () => void | Promise<void>; cancelLabel?: string; onCancel?: () => void | Promise<void> }
  | { kind: 'pair'; /** Pairing the account signed in again (its phone, for Follow): not adding one. */ again?: boolean }
  | { kind: 'country' }
  | { kind: 'phone'; product: string; address: string; pubkey: string; unchecked: boolean; /** There is none left: only to look at. */ soldOut: boolean; text: string; marketplace: string | null }
  | { kind: 'listening'; onText: (text: string) => void }
  | { kind: 'preview'; title: string; body: string; json: string };

interface OpenDialog {
  dialog: Dialog;
  returnFocus: HTMLElement | null;
}

export type Tab = 'home' | 'shops' | 'categories' | 'search' | 'cart' | 'orders' | 'settings' | 'account';

export type Screen =
  | { name: Tab; query?: string }
  | { name: 'product'; address: string }
  | { name: 'shop'; pubkey: string; market?: Market }
  | { name: 'category'; tag: string }
  | { name: 'list'; id: string }
  | { name: 'checkout'; merchant: string }
  | { name: 'order'; orderId: string };

interface Entry {
  screen: Screen;
  /** data-key of the element focused when we left it, to restore on return. */
  focusKey?: string | null;
  /** How far the page, and each sideways row on it, was scrolled. */
  view?: View;
}
export interface View { top: number; strips: Record<string, number> }

export const HOME_MARKER = '[sofa:home]';
const GUARD = 'sofa-market:guard';

export class Router {
  stack = $state<Entry[]>([{ screen: { name: 'home' } }]);
  dialogs = $state<OpenDialog[]>([]);
  current = $derived(this.stack[this.stack.length - 1]!);
  restoreKey: string | null = null;
  restoreView: View | null = null;
  #baseTitle = 'Sofa Market';
  #titleTimer: ReturnType<typeof setTimeout> | null = null;
  #skipPops = 0;
  #afterPop: (() => void)[] = [];

  start(win: Window = window, initial?: Screen): void {
    if (initial) this.stack = [{ screen: initial }];
    win.history.replaceState({ [GUARD]: true }, '');
    win.history.pushState({ depth: 1, dialogs: 0 }, '');
    win.addEventListener('popstate', (e) => this.#onPop(e.state as Record<string, unknown> | null, win));
  }

  get tab(): Tab {
    return this.stack[0]!.screen.name as Tab;
  }

  #remember(): void {
    const active = document.activeElement as HTMLElement | null;
    const entry = this.stack[this.stack.length - 1]!, strips: Record<string, number> = {};
    entry.focusKey = active?.dataset?.key ?? null;
    document.querySelectorAll<HTMLElement>('[data-focus-home] [data-strip]').forEach((s) => { if (s.scrollLeft) strips[s.dataset.strip!] = s.scrollLeft; });
    entry.view = { top: document.querySelector('[data-focus-home]')?.scrollTop ?? 0, strips };
  }

  push(screen: Screen): void {
    const fromDialog = this.dialogs.length > 0;
    this.dialogs = [];
    if (!fromDialog) this.#remember();
    this.stack.push({ screen });
    this.restoreKey = this.restoreView = null;
    const state = { depth: this.stack.length, dialogs: 0 };
    if (fromDialog) history.replaceState(state, ''); else history.pushState(state, '');
  }

  openDialog(dialog: Dialog): void {
    this.dialogs.push({ dialog, returnFocus: document.activeElement as HTMLElement | null });
    history.pushState({ depth: this.stack.length, dialogs: this.dialogs.length }, '');
  }

  /** Close the top dialog (as Back would). Resolves once the history has actually moved, so
   *  an action that navigates next (e.g. a confirmed order) cannot race the pop. */
  closeDialog(): Promise<void> {
    if (!this.dialogs.length) return Promise.resolve();
    return new Promise((resolve) => {
      this.#afterPop.push(resolve);
      history.back();
    });
  }

  /** All of them at once, whatever they were about to do. */
  closeDialogs(): void {
    const left = this.dialogs.length - this.#afterPop.length; // some may be closing already
    this.dialogs = [];
    if (left > 0) {
      this.#skipPops += 1;
      history.go(-left);
    }
  }

  tabTo(screen: Screen & { name: Tab }): void {
    const extra = this.stack.length - 1 + this.dialogs.length;
    this.dialogs = [];
    this.stack = [{ screen }];
    this.restoreKey = this.restoreView = null;
    if (extra > 0) {
      this.#skipPops += 1;
      history.go(-extra);
    }
  }

  back(): void {
    history.back();
  }

  #onPop(state: Record<string, unknown> | null, win: Window): void {
    this.#handlePop(state, win);
    const waiting = this.#afterPop.splice(0);
    waiting.forEach((resolve) => resolve());
  }

  #handlePop(state: Record<string, unknown> | null, win: Window): void {
    if (this.#skipPops > 0) { this.#skipPops--; return; }
    if (state?.[GUARD]) {
      win.history.pushState({ depth: 1, dialogs: 0 }, '');
      this.dialogs = [];
      if (this.stack.length > 1) this.#popTo(1);
      else if (this.tab !== 'home') this.stack = [{ screen: { name: 'home' } }];
      else this.askSofaForHome();
      return;
    }
    const depth = typeof state?.depth === 'number' ? state.depth : 1;
    const dialogs = typeof state?.dialogs === 'number' ? state.dialogs : 0;
    if (dialogs < this.dialogs.length) {
      const closing = this.dialogs[dialogs];
      this.dialogs = this.dialogs.slice(0, dialogs);
      if (depth >= this.stack.length) {
        const back = closing?.returnFocus;
        queueMicrotask(() => { if (back?.isConnected) back.focus({ preventScroll: true }); });
        return;
      }
    }
    if (depth < this.stack.length) this.#popTo(depth);
  }

  #popTo(depth: number): void {
    this.stack = this.stack.slice(0, Math.max(1, depth));
    this.restoreKey = this.current.focusKey ?? null;
    this.restoreView = this.current.view ?? null;
  }

  askSofaForHome(): void {
    if (this.#titleTimer) clearTimeout(this.#titleTimer);
    document.title = `${HOME_MARKER} ${this.#baseTitle}`;
    this.#titleTimer = setTimeout(() => {
      this.#titleTimer = null;
      document.title = this.#baseTitle;
    }, 1500);
  }
}
