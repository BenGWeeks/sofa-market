<script lang="ts">
  /** Open while Sofa listens. Closing it (Back, or Cancel) makes Sofa stop. */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { listen } from '../lib/dictation';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Frame from './Frame.svelte';
  import Mic from './Mic.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'listening' }> } = $props();

  onMount(() => {
    const abort = new AbortController();
    const { onText } = dialog;
    void listen((input, init) => fetch(input, init), abort.signal).then(async (heard) => {
      if (abort.signal.aborted || 'cancelled' in heard) return;
      await app.router.closeDialog();
      if ('text' in heard) onText(heard.text); else app.toast(heard.message, 'error');
    });
    return () => abort.abort();
  });
</script>

<Frame title="Listening…">
  <div class="say"><span class="mic"><Mic /></span><p class="muted">Say what you’re looking for, such as “coffee beans”.</p></div>
  <div class="row"><button class="btn" data-focusable onclick={() => app.router.back()}>Cancel</button></div>
</Frame>

<style>
  .say { display: flex; align-items: center; gap: 1.8rem; font-size: 1.7rem; }
  .mic { display: grid; place-items: center; flex: none; width: 6rem; height: 6rem; border-radius: 50%; background: var(--raised); font-size: 2.6rem; animation: breathe 1.2s ease-in-out infinite alternate; }
  @keyframes breathe { from { opacity: 0.55; } }
</style>
