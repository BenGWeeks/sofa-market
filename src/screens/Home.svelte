<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import FavouriteShops from '../components/FavouriteShops.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductRow from '../components/ProductRow.svelte';

  const visit = app.enterHome();
  let end = $state<HTMLElement>();
  // Rows are read for a screen before they are needed. Looked at again whenever one is added.
  $effect(() => {
    void visit.rows.length;
    if (!end || visit.complete) return;
    const near = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) visit.more(); }, { root: end.closest('.content'), rootMargin: '0px 0px 100% 0px' });
    near.observe(end);
    return () => near.disconnect();
  });
  // Once this visit's first listings show, so it never slows those down; and again when all are in.
  const live = $derived(!!visit.rows[0]?.cards.length);
  $effect(() => { if ((live || visit.ended) && !visit.down) void app.suggest(visit); });
  onMount(() => () => app.leaveHome());
</script>

<section class="screen home">
  <header class="hero">
    <h1>Shop with Bitcoin, from the sofa</h1>
    <p class="muted">Shops from Plebeian, Conduit and more.</p>
  </header>
  <FilterBar />
  <FavouriteShops />
  {#each visit.rows as row (row.id)}
    {#if row.id === 'just'}<ProductRow {row} waiting={!visit.ended} down={visit.down} partial={visit.partial} onretry={() => visit.retry()} />
    {:else}<ProductRow {row} />{/if}
  {/each}
  {#if !visit.complete}<div bind:this={end}><Loading text="Looking for more…" /></div>
  {:else if visit.rows.length > 1 || !visit.down}
    <div class="row">
      <button class="btn" data-focusable data-key="more-categories" onclick={() => app.router.tabTo({ name: 'categories' })}>All categories</button>
      <button class="btn" data-focusable data-key="more-shops" onclick={() => app.router.tabTo({ name: 'shops' })}>All shops</button>
    </div>
  {/if}
</section>

<style>
  .home { gap: 1.6rem; }
  .hero { display: flex; align-items: baseline; gap: 1.8rem; }
  .hero h1 { font-size: 2.4rem; }
  .hero p { font-size: 1.4rem; }
</style>
