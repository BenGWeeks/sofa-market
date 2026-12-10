<script lang="ts">
  import type { Snippet } from 'svelte';
  import { TypedEnter } from '../lib/typing';
  /**
   * On-screen keyboard for the remote: arrows and OK. A real keyboard works too (typing, Delete,
   * paste), for long strings such as a wallet connection. With `secret`, the text is shown
   * masked and is never logged. Enter straight after typing submits (see lib/typing).
   */
  let {
    value = $bindable(''),
    submitLabel = 'Done',
    secret = false,
    onsubmit,
    keyPrefix = 'kb',
    beside,
  }: { value?: string; submitLabel?: string; secret?: boolean; onsubmit: (value: string) => void; keyPrefix?: string; beside?: Snippet } = $props();

  const enter = new TypedEnter();
  let root = $state<HTMLElement>();

  let page = $state<'abc' | 'sym'>('abc');
  let shift = $state(false);

  const letters = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm-.'];
  const symbols = ['1234567890', '@:/?=&+_#%', '!\'"()*~,;$', '<>[]{}|\\^`'];
  const rows = $derived((page === 'abc' ? letters : symbols).map((r) => [...r].map((c) => (shift && page === 'abc' ? c.toUpperCase() : c))));

  function type(text: string) {
    value = (value + text).slice(0, 4096);
    if (shift && page === 'abc') shift = false;
  }
  const del = () => { value = value.slice(0, -1); };

  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog is open on top: these keys are its, not ours.
      if (e.ctrlKey || e.metaKey || e.altKey || root?.closest('[inert]')) return;
      if (enter.key(e.key)) { e.preventDefault(); onsubmit(value); return; }
      // Backspace deletes; with nothing left to delete it is Back, as on every other screen.
      // (Not while held down, or clearing the box would also leave the page.)
      if (e.key === 'Backspace' && (value || e.repeat)) { e.preventDefault(); del(); return; }
      if (e.key === 'Backspace') return;
      if (e.key.length === 1) {
        e.preventDefault();
        type(e.key);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.key === ' ') e.preventDefault(); };
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (text && !root?.closest('[inert]')) { e.preventDefault(); type(text.trim()); enter.pasted(); }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('paste', onPaste);
    };
  });

  const shown = $derived(secret ? (value.length > 8 ? `${'•'.repeat(Math.min(24, value.length - 4))}${value.slice(-4)}` : '•'.repeat(value.length)) : value);
</script>

<div class="kb" bind:this={root} onclickcapture={() => enter.clicked()} role="presentation">
  <div class="top">
    <div class="field" aria-live="polite">{shown}<span class="caret"></span></div>
    {@render beside?.()}
  </div>
  {#each rows as row, r (r)}
    <div class="keys">
      {#each row as key, i (i)}
        <button class="key fill" data-focusable data-key="{keyPrefix}-{r}-{i}" data-autofocus={r === 1 && i === 0 ? '' : undefined} onclick={() => type(key)}>{key}</button>
      {/each}
    </div>
  {/each}
  <div class="keys bottom">
    <button class="key fill wide" data-focusable onclick={() => (shift = !shift)} disabled={page !== 'abc'} class:on={shift}>Shift</button>
    <button class="key fill wide" data-focusable onclick={() => (page = page === 'abc' ? 'sym' : 'abc')}>{page === 'abc' ? '#+=' : 'abc'}</button>
    <button class="key fill space" data-focusable onclick={() => type(' ')}>Space</button>
    <button class="key fill wide" data-focusable onclick={del}>Delete</button>
    <button class="key fill wide" data-focusable onclick={() => (value = '')}>Clear</button>
    <button class="key fill go" data-focusable data-key="{keyPrefix}-submit" onclick={() => onsubmit(value)}>{submitLabel}</button>
  </div>
  <p class="small muted hint">A keyboard plugged into the TV works too, and so does paste.</p>
</div>

<style>
  .kb { display: grid; gap: 0.8rem; }
  .top { display: flex; align-items: center; gap: 1.4rem; }
  .field { flex: 1; min-width: 0; min-height: 5rem; padding: 1rem 1.6rem; border-radius: var(--radius); background: var(--surface); font-size: 2.2rem; overflow-wrap: anywhere; user-select: text; }
  :global(.dialog) .field { background: var(--ink); }
  .caret { display: inline-block; width: 0.2rem; height: 2.4rem; margin-left: 0.2rem; vertical-align: -0.3rem; background: var(--fg); animation: blink 1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .keys { display: flex; gap: 0.6rem; }
  .key { flex: 1; min-height: 4.4rem; border-radius: 0.8rem; background: var(--surface-2); font-size: 1.8rem; font-weight: 600; text-align: center; }
  .key:focus { transform: scale(1.03); }
  .key:disabled { opacity: 0.4; }
  .key.on { background: var(--fg); color: var(--bg); }
  .bottom .key { font-size: 1.5rem; }
  .wide { flex: 1.4; }
  .space { flex: 3; }
  .go { flex: 2; font-weight: 800; box-shadow: inset 0 0 0 0.16rem var(--fg); }
  .hint { margin-top: 0.4rem; }
</style>
