<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import FavouriteShops from '../components/FavouriteShops.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductRow from '../components/ProductRow.svelte';
  import { FOLLOWED_LABEL, FOLLOWED_WAIT_MS, type Row } from '../lib/market/visit.svelte';

  const visit = app.enterHome();
  let end = $state<HTMLElement>();
  /** Where the buttons at the end went, once there was an end: a row that comes after that goes below them, and moves nothing. */
  let ended = $state(visit.footer || (visit.complete ? visit.rows.length : 0));
  $effect.pre(() => {
    const n = visit.rows.length;
    if (!visit.complete && n === 1) ended = 0; // starting over
    else if (ended > n || (!ended && visit.complete && (n > 1 || !visit.down))) ended = n;
    visit.footer = ended;
  });
  // Rows are read for a screen before they are needed. Looked at again whenever one is added, and
  // only then: a row whose cards change (suggestions filling their place, say) changes nothing here.
  const count = $derived(visit.rows.length);
  $effect(() => {
    void count;
    if (!end || visit.complete) return;
    const near = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) visit.more(); }, { root: end.closest('.content'), rootMargin: '0px 0px 100% 0px' });
    near.observe(end);
    return () => near.disconnect();
  });
  // Once this visit's first listings show, so it never slows those down; and again when all are in.
  const live = $derived(!!visit.rows[0]?.cards.length);
  $effect(() => { if ((live || visit.ended) && !visit.down) void app.suggest(visit); });
  // Its first cards are drawn (effects run after the page is updated): looking for which follows sell may start.
  $effect(() => { if (live) app.homeShown(); });
  onMount(() => () => app.leaveHome());
  /**
   * "New from shops you follow" is always the first row, above "Just listed": its place is kept while it
   * may still come (the list being read), as blank cards that can't be focused, so it arrives in place:
   * for FOLLOWED_WAIT_MS at most. If it turns out empty the place goes.
   */
  // Kept for a while only (a big list can take long to read): then it comes when it comes.
  let patient = $state(true);
  onMount(() => { const t = setTimeout(() => { patient = false; }, FOLLOWED_WAIT_MS); return () => clearTimeout(t); });
  const followed = $derived.by(() => { const slot = app.followedSlot(visit); return slot === 'waiting' && !patient ? null : slot; });
  const keep: Row = { id: 'followed', label: FOLLOWED_LABEL, cards: [], done: false, early: true };
  const others = (rows: readonly Row[]) => rows.filter((r) => r.id !== 'followed');
  // When that place opens or closes above what has the focus, the page scrolls with it: the focused row stays where it is on screen.
  let top = $state<HTMLElement>();
  const open = $derived(!!followed);
  let before: { el: Element; at: number } | null = null;
  $effect.pre(() => {
    void open;
    const el = document.activeElement;
    before = el && el !== document.body && top?.parentElement?.contains(el) ? { el, at: el.getBoundingClientRect().top } : null;
  });
  $effect(() => {
    void open;
    const was = before;
    before = null;
    if (!was || document.activeElement !== was.el) return;
    const moved = was.el.getBoundingClientRect().top - was.at;
    if (moved) was.el.closest('.content')?.scrollBy?.({ top: moved, behavior: 'instant' });
  });
</script>

<section class="screen home">
  <header class="hero">
    <h1>Shop with Bitcoin, from the sofa</h1>
    <p class="muted">Shops from Plebeian, Conduit and more.</p>
  </header>
  <FilterBar />
  <FavouriteShops />
  <div class="top" bind:this={top}>
    {#if followed}<ProductRow row={followed === 'waiting' ? keep : followed} waiting={followed === 'waiting'} />{/if}
  </div>
  {#each others(ended ? visit.rows.slice(0, ended) : visit.rows) as row (row.id)}
    {#if row.id === 'just'}<ProductRow {row} waiting={!visit.ended} down={visit.down} partial={visit.partial} onretry={() => visit.retry()} />
    {:else}<ProductRow {row} />{/if}
  {/each}
  {#if ended}
    <div class="row">
      <button class="btn" data-focusable data-key="more-categories" onclick={() => app.router.tabTo({ name: 'categories' })}>All categories</button>
      <button class="btn" data-focusable data-key="more-shops" onclick={() => app.router.tabTo({ name: 'shops' })}>All shops</button>
    </div>
    {#each others(visit.rows.slice(ended)) as row (row.id)}<ProductRow {row} />{/each}
  {/if}
  {#if !visit.complete}<div bind:this={end}><Loading text="Looking for more…" /></div>{/if}
</section>

<style>
  .home { gap: 1.6rem; }
  /* Only a place to hold that row: it adds no gap of its own when empty. */
  .top { display: contents; }
  .hero { display: flex; align-items: baseline; gap: 1.8rem; }
  .hero h1 { font-size: 2.4rem; }
  .hero p { font-size: 1.4rem; }
</style>
