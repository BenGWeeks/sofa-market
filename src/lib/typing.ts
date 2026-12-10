/**
 * Enter means two things here: OK on the remote presses the highlighted key, but after typing
 * (a real keyboard, or Sofa's own on-screen keyboard, which types the characters and then sends
 * a separate Enter) it means "done". So Enter submits only if the last thing that happened was
 * typing. Moving the highlight, or pressing an on-screen key, gives OK its usual job back.
 */
/**
 * Holding OK makes the key repeat. One press should do one thing: otherwise a long press on
 * "Speak" would open the listening window and then press its Cancel button. The exception is a
 * key of the on-screen keyboard, where holding Delete is handy, for as long as it stays there.
 */
export class OkPress {
  #on: unknown = null;
  /** OK went down with the focus on `target`. True if this press should be ignored. */
  ignore(repeat: boolean, target: unknown, isTypingKey: boolean): boolean {
    if (!repeat) { this.#on = target; return false; }
    return !isTypingKey || target !== this.#on;
  }
}

const MODIFIERS = new Set(['Shift', 'CapsLock', 'AltGraph', 'Control', 'Alt', 'Meta', 'NumLock', 'Unidentified', 'Dead', 'Process']);

export class TypedEnter {
  #typed = false;

  /** A physical key went down. True if it is an Enter that should submit. */
  key(key: string): boolean {
    if (key === 'Enter') {
      const submit = this.#typed;
      this.#typed = false;
      return submit;
    }
    if (key.length === 1 || key === 'Backspace') this.#typed = true;
    else if (!MODIFIERS.has(key)) this.#typed = false;
    return false;
  }
  pasted(): void { this.#typed = true; }
  /** An on-screen key was pressed. */
  clicked(): void { this.#typed = false; }
}
