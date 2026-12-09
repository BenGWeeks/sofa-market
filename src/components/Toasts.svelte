<script lang="ts">
  import { app } from '../lib/app.svelte';
</script>
<div class="toasts" aria-live="polite">
  {#each app.toasts as t (t.id)}<div class="toast {t.tone}">{t.text}</div>{/each}
</div>
<style>
  .toasts { position: fixed; right: 3rem; bottom: 3rem; display: grid; gap: 1rem; z-index: 50; max-width: 45rem; }
  .toast { padding: 1.2rem 1.8rem; border-radius: var(--radius); background: var(--surface-2); border: 0.12rem solid var(--line); font-size: 1.6rem; box-shadow: 0 1rem 3rem rgba(0, 0, 0, 0.5); }
  .ok { border-color: var(--ok); }
  .error { border-color: var(--danger); }
</style>
