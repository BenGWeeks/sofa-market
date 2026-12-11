<script lang="ts">
  /** Search by keyboard or by voice; also opened by a ?q= deep link from Sofa. */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { listOf } from '../lib/market/live.svelte';
  import Keyboard from '../components/Keyboard.svelte';
  import Mic from '../components/Mic.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Results from '../components/Results.svelte';
  import { matchesQuery } from '../lib/market/parse';
  import Incomplete from '../components/Incomplete.svelte';

  let { initial = '' }: { initial?: string } = $props();
  let value = $state('');
  let searched = $state('');
  const live = listOf(app.router.current);
  let typing = $state(true);

  /** `again`: coming Back to this page, which still has its results. */
  async function run(q: string, again = false) {
    const query = q.trim().slice(0, 120);
    if (!query) return;
    value = searched = query;
    // Kept with the page, so coming Back from a product shows these results again.
    const here = app.router.current.screen;
    if (here.name === 'search') here.query = query;
    typing = false;
    // Let go of the button that started this, so the first result can take focus.
    (document.activeElement as HTMLElement | null)?.blur();
    // Shops you follow first (signed in), across every answer: only the order changes, the same listings show.
    // Who that is is looked up each time, so signing out (here or in another window) stops it at once.
    live.lead = (p) => app.follows.following.has(p.pubkey);
    const ask = () => app.fitting(app.catalog.search(query), (p) => matchesQuery(p, query)), about = `${query}\n${app.place.about}`;
    await (again ? live.open(ask, (l) => app.catalog.standing(l), about) : live.read(ask, about));
  }

  const speak = () => app.router.openDialog({ kind: 'listening', onText: (text) => void run(text) });

  onMount(() => {
    void app.refreshDictation();
    value = initial;
    if (initial) void run(initial, true);
  });
</script>

{#snippet mic()}
  {#if app.dictation}
    <button class="btn speak" data-focusable data-key="search-mic" data-autofocus={typing ? '' : undefined} onclick={speak}><Mic />Speak</button>
  {/if}
{/snippet}

<section class="screen">
  <div class="top">
    <h1>Search</h1>
    {#if !typing}
      <button class="btn" data-focusable data-key="search-edit" onclick={() => (typing = true)}>“{searched}” · Change search</button>
      {@render mic()}
    {/if}
  </div>
  {#if typing}
    <div class="kb"><Keyboard bind:value submitLabel="Search" onsubmit={run} keyPrefix="search" beside={mic} /></div>
  {/if}
  {#if searched && !typing}
    <FilterBar onchange={() => void run(searched)} />
    <div class="headline"><p class="muted">{live.shown.length ? `${live.shown.length} result${live.shown.length === 1 ? '' : 's'}` : ''}</p>{#if live.ended}<Incomplete partial={live.partial} onretry={() => run(searched)} />{/if}</div>
    <Results {live} onretry={() => run(searched)} empty="Nothing matched “{searched}”." autofocus />
  {/if}
</section>

<style>
  .top { display: flex; gap: 2rem; align-items: center; }
  .kb { max-width: 90rem; }
  .speak { font-weight: 800; }
  .kb .speak { min-height: 5rem; padding: 0 2.4rem; font-size: 1.9rem; }
</style>
