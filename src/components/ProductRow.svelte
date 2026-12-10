<script lang="ts">
  /**
   * One shelf: cards side by side, the next ones peeping in, and "See all" at the end once no more
   * can come. `waiting`: its place is kept while its first listings are on their way.
   */
  import { app } from '../lib/app.svelte';
  import type { Row } from '../lib/market/visit.svelte';
  import ProductCard from './ProductCard.svelte';
  import ShopName from './ShopName.svelte';
  import Incomplete from './Incomplete.svelte';
  let { row, waiting = false, down = false, partial, onretry }: { row: Row; waiting?: boolean; down?: boolean; partial?: Promise<boolean>; onretry?: () => void } = $props();
  const seeAll = () => app.router.push(row.shop ? { name: 'shop', pubkey: row.shop, market: row.cards[0]!.market } : { name: 'list', id: row.id });
</script>

<!-- data-personal: focus goes into a row about the viewer only when the viewer moves it there. -->
<section class="shelf" aria-label={row.label} data-personal={row.personal ? '' : undefined}>
  <div class="head">
    <h2>{row.label}{#if row.shop}: <ShopName pubkey={row.shop} ask={false} />{/if}</h2>
    {#if onretry && row.cards.length}<Incomplete {partial} {onretry} />{/if}
  </div>
  {#if row.cards.length}
    <div class="strip" data-strip={row.id}>
      {#each row.cards as p (p.address)}
        {#if row.id === 'suggested'}
          {@const no = app.isRefused(p)}
          <div class="cell" class:no>
            <ProductCard product={p} name="{row.id}-" ask={false} bare={row.personal} home />
            <!-- Its room is always kept, so nothing moves; it shows for the one in focus. -->
            <p class="why small">{no ? 'Thanks. You won’t see this suggested again.' : app.because.get(p.address) ?? ''}</p>
            <button class="btn" data-focusable data-key="no-{p.address}" aria-label={no ? `Undo: ${p.title}` : `Not interested in ${p.title}`} onclick={() => app.toggleRefused(p)}>{no ? 'Undo' : 'Not interested'}</button>
          </div>
        {:else}<ProductCard product={p} name="{row.id}-" shops={!row.shop} ask={false} bare={row.personal} home />{/if}
      {/each}
      {#if row.done && !row.personal}
        <button class="all" data-focusable data-key="all-{row.id}" onclick={seeAll}><span>See all</span><span class="small muted">{row.shop ? 'Visit the shop' : row.label}</span></button>
      {/if}
    </div>
  {:else if row.personal}
    <!-- Kept, empty, at the same height as when it has cards: so nothing else on Home depends on what was looked at. -->
    <!-- Blank cards, built and styled as the real ones are, so it is exactly as tall. -->
    <div class="strip still quiet">
      {#each [0, 1, 2, 3, 4] as i (i)}
        {#if row.id === 'suggested'}<div class="cell blank"><ProductCard shops={!row.shop} /><p class="why small">&nbsp;</p><button class="btn" disabled tabindex="-1" aria-hidden="true">Not interested</button></div>
        {:else}<ProductCard shops={!row.shop} />{/if}
      {/each}
      <div class="over"><p class="muted">{row.id === 'suggested' ? (app.looks.on ? 'Suggestions will appear here once you’ve looked at a few things.' : 'Suggestions are off. You can turn them on in Settings.') : app.looks.on ? 'Things you look at will appear here.' : 'Suggestions are off, so what you look at isn’t kept.'}</p></div>
    </div>
  {:else}
    <!-- The same height as a row of cards, so what is below never moves. -->
    <div class="strip still" class:quiet={!waiting}>
      {#each [0, 1, 2, 3, 4] as i (i)}<div class="ghost"><div class="art"></div><div class="meta"></div></div>{/each}
      {#if !waiting}
        <div class="over">
          {#if down}
            <p role="alert">Can’t reach the marketplaces, so there is nothing new to show.</p>
            <button class="btn" data-focusable data-key="retry" onclick={onretry}>Try again</button>
          {:else}<p class="muted">{app.place.on ? 'Nothing new that fits your filters.' : 'No listings found yet.'}</p>{/if}
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .shelf { display: grid; gap: 1rem; min-width: 0; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 3rem; height: 2.6rem; }
  /* The note beside it comes later and is taller: it may stick out, but nothing moves for it. */
  .head h2 { font-size: 1.8rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Five cards and a glimpse of the sixth. The padding leaves room for the focus ring, which a strip would clip. */
  .strip { position: relative; display: grid; grid-auto-flow: column; grid-auto-columns: calc((100% - 5 * 1.8rem) / 5.3); gap: 1.8rem; overflow-x: auto; scrollbar-width: none; padding: 1rem; margin: -1rem; }
  .cell { display: grid; align-content: start; gap: 0.8rem; min-width: 0; }
  .cell .btn { min-height: 3.2rem; padding: 0.3rem 1rem; font-size: 1.3rem; width: 100%; }
  .why { height: calc(1.3em * 3); line-height: 1.3; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow-wrap: anywhere; visibility: hidden; }
  .cell:focus-within .why { visibility: visible; }
  .cell.no :global(.card) { opacity: 0.4; }
  .still { overflow: hidden; }
  .all { display: grid; place-content: center; justify-items: center; gap: 0.5rem; padding: 1rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); font-weight: 700; font-size: 1.7rem; text-align: center; }
  .ghost { border-radius: calc(var(--radius) * 1.3); background: var(--surface); overflow: hidden; }
  .ghost .art { aspect-ratio: 3 / 2; background: var(--surface-2); }
  .ghost .meta { height: 11.6rem; }
  .quiet .ghost, .blank .btn { visibility: hidden; }
  .over { position: absolute; inset: 1rem; display: grid; justify-items: start; align-content: center; gap: 1.4rem; font-size: 1.7rem; }
</style>
