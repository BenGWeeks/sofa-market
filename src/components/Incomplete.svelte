<script lang="ts">
  import { app } from '../lib/app.svelte';

  /** Beside a list's heading, if it came without one of the marketplaces' own relays. That is known
   *  a little after the list shows, so this sits where nothing has to move for it. */
  let { partial, onretry }: { partial: Promise<boolean> | undefined; onretry: () => void } = $props();
</script>
{#await partial then gaps}
  {#if gaps}
    <div class="part" role="status">
      <p class="small">Some marketplaces didn’t answer, so this list may be incomplete.</p>
      <button class="btn" data-focusable data-focus-last data-key="retry" onclick={() => { app.catalog.forgetGaps(); onretry(); }}>Try again</button>
    </div>
  {/if}
{/await}
<style>
  .part { flex: none; display: flex; align-items: center; gap: 1.6rem; }
  p { max-width: 26rem; color: var(--warn); }
</style>
