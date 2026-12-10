<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Category } from '../lib/market/catalog';
  import { inOrder, listOf } from '../lib/market/live.svelte';
  import Loading from '../components/Loading.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  const live = listOf(app.router.current);
  const ask = () => app.catalog.recent(500);
  const load = () => live.read(ask);
  const categories = $derived(inOrder<Category>(live, 'categories', (l) => Catalog.categories(l, 1000), (c) => c.tag, 60));
  onMount(() => void live.open(ask, (l) => app.catalog.standing(l)));
</script>

<section class="screen">
  <div class="headline"><h1>Categories</h1>{#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
  {#if live.down}<Unreachable onretry={load} />
  {:else if !categories.length && !live.ended}<Loading />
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
