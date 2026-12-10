<script lang="ts">
  /** Which country "Delivers to …" means. */
  import { app } from '../lib/app.svelte';
  import { COUNTRIES } from '../lib/market/places';
  import Frame from './Frame.svelte';
  async function choose(code: string) {
    await app.router.closeDialog();
    app.setCountry(code);
  }
</script>

<Frame title="Where are you?" wide>
  <p class="muted">Used for “Delivers to …” and what delivery costs. It stays on this TV.</p>
  <div class="list">
    {#each COUNTRIES as c (c.code)}
      <button class="btn" data-focusable data-autofocus={c.code === app.place.country ? '' : undefined} aria-pressed={c.code === app.place.country} onclick={() => choose(c.code)}>{c.name}{c.code === app.place.country ? ' ✓' : ''}</button>
    {/each}
  </div>
</Frame>

<style>
  .list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; padding-bottom: 1rem; }
  .btn { font-size: 1.5rem; padding: 0.6rem 1rem; text-align: center; }
</style>
