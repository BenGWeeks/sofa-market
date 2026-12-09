<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Category } from '../lib/market/catalog';
  import Loading from '../components/Loading.svelte';

  let categories = $state<Category[]>([]);
  let loading = $state(true);
  onMount(async () => {
    try { categories = Catalog.categories(await app.catalog.latest(500), 60); } finally { loading = false; }
  });
</script>

<section class="screen">
  <h1>Categories</h1>
  {#if loading}<Loading />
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
  .cat { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: 1.6rem 1.8rem; border-radius: var(--radius); background: var(--surface); border: 0.1rem solid var(--line); }
  .cat:focus { background: var(--accent); color: var(--accent-ink); }
  .name { font-weight: 600; font-size: 1.7rem; text-transform: capitalize; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
