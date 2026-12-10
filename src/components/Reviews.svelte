<script lang="ts">
  /**
   * What buyers say: a summary, then the newest reviews (and comments, if any), each with who wrote
   * it, when, and what. All of it plain text from strangers. Nothing here is focusable except "Show
   * all", so Down simply scrolls through it. Read only: nothing is ever posted from here.
   */
  import { app } from '../lib/app.svelte';
  import { keyFragment } from '../lib/market/faces';
  import { summarise, type Comment, type Review } from '../lib/market/reviews';
  import ShopAvatar from './ShopAvatar.svelte';

  let { reviews, comments = [], failed = false, titles }: {
    /** null: still asking. */
    reviews: Review[] | null;
    comments?: Comment[];
    failed?: boolean;
    /** On a shop's page: which listing each review is of. */
    titles?: ReadonlyMap<string, string>;
  } = $props();

  const FIRST = 8;
  let all = $state(false);
  const summary = $derived(reviews ? summarise(reviews) : null);
  const shown = $derived(reviews ? (all ? reviews : reviews.slice(0, FIRST)) : []);
  const notes = $derived(comments.slice(0, all ? comments.length : FIRST));
  $effect(() => app.faces.want(new Set([...shown.map((r) => r.author), ...notes.map((c) => c.author)])));

  const who = (pubkey: string) => { const f = app.face(pubkey); return { name: f.status === 'known' ? f.name : keyFragment(pubkey), picture: f.picture }; };
  const when = (at: number) => new Date(at * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const verdict = (thumb: number) => (thumb > 0.5 ? 'Recommends' : thumb < 0.5 ? 'Doesn’t recommend' : 'Mixed');
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const label = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);
</script>

<section class="reviews stack" aria-label="Reviews">
  <h2>Reviews</h2>
  {#if reviews === null && !failed}<p class="muted">Looking for reviews…</p>
  {:else if failed && !reviews?.length && !comments.length}<p class="muted">Reviews couldn’t be loaded right now.</p>
  {:else}
    {#if summary?.count}
      <p class="summary"><strong>{summary.percent}% positive</strong> <span class="muted">· {summary.up} positive, {summary.down} negative · {summary.count} review{summary.count === 1 ? '' : 's'}</span></p>
      {#if summary.categories.length}<div class="row">{#each summary.categories as c (c.name)}<span class="chip">{label(c.name)} {pct(c.average)}</span>{/each}</div>{/if}
    {:else}<p class="muted">No reviews yet.</p>{/if}
    {#each shown as r (r.id)}
      {@const w = who(r.author)}
      <article class="one">
        <ShopAvatar picture={w.picture} name={w.name} size="4.4rem" />
        <div class="body">
          <p class="head"><strong><bdi>{w.name}</bdi></strong> <span class="muted">· {when(r.at)} · {verdict(r.thumb)}{#if titles?.get(r.listing)} · on <bdi>{titles.get(r.listing)}</bdi>{/if}</span></p>
          {#if r.text}<p class="text">{r.text}</p>{/if}
        </div>
      </article>
    {/each}
    {#if notes.length}
      <h3>Comments</h3>
      {#each notes as c (c.id)}
        {@const w = who(c.author)}
        <article class="one">
          <ShopAvatar picture={w.picture} name={w.name} size="4.4rem" />
          <div class="body">
            <p class="head"><strong><bdi>{w.name}</bdi></strong> <span class="muted">· {when(c.at)}</span></p>
            <p class="text">{c.text}</p>
          </div>
        </article>
      {/each}
    {/if}
    {#if !all && ((reviews?.length ?? 0) > FIRST || comments.length > FIRST)}
      <div class="row"><button class="btn" data-focusable data-key="reviews-all" onclick={() => (all = true)}>Show all {reviews?.length ?? 0} reviews{comments.length ? ` and ${comments.length} comments` : ''}</button></div>
    {/if}
  {/if}
</section>

<style>
  .reviews { max-width: 90rem; padding-bottom: 4rem; }
  .summary { font-size: 1.9rem; margin: 0; }
  .one { display: flex; gap: 1.6rem; align-items: flex-start; }
  .body { min-width: 0; display: grid; gap: 0.4rem; }
  .head, .text { margin: 0; overflow-wrap: anywhere; }
  .text { white-space: pre-line; line-height: 1.45; }
</style>
