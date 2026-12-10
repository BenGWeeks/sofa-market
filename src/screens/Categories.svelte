<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Category } from '../lib/market/catalog';
  import Loading from '../components/Loading.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  let categories = $state<Category[]>([]);
  let loading = $state(true);
  let down = $state(false);
  let partial = $state.raw<Promise<boolean>>();
  async function load() {
    loading = true;
    down = false;
    try {
      const found = await app.catalog.recent(500);
      partial = found.partial;
      categories = Catalog.categories(found, 60);
    } catch { down = true; } finally { loading = false; }
  }
  onMount(load);
</script>

<section class="screen">
  <div class="headline"><h1>Categories</h1>{#if !loading && !down}<Incomplete {partial} onretry={load} />{/if}</div>
  {#if loading}<Loading />
  {:else if down}<Unreachable onretry={load} />
  {:else if !categories.length}<p class="empty">No categories yet.</p>
  {:else}
    <div class="grid">
      {#each categories as c (c.tag)}
        <button class="cat" data-focusable data-key="cat-{c.tag}" onclick={() => app.router.push({ name: 'category', tag: c.tag })}>
          <span class="name">{c.tag}</span><span class="small muted">{c.count}</span>
        </button>
      {/each}
    </div>
  {/if}
</section>

<style>
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 1.4rem; }
  .cat { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: 1.6rem 1.8rem; border-radius: var(--radius); background: var(--surface); }
  .cat:focus { transform: scale(1.03); }
  .name { font-weight: 600; font-size: 1.7rem; text-transform: capitalize; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
