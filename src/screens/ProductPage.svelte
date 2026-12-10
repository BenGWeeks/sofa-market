<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { inStock, type MerchantProfile, type Product, type ShippingOption } from '../lib/market/model';
  import { countryName } from '../lib/market/places';
  import { formatListed } from '../lib/market/price';
  import { ORDERING } from '../lib/ordering';
  import Seller from '../components/Seller.svelte';
  import FavouriteButton from '../components/FavouriteButton.svelte';
  import Loading from '../components/Loading.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import Reviews from '../components/Reviews.svelte';
  import type { Comment, Review } from '../lib/market/reviews';

  let { address }: { address: string } = $props();
  let product = $state<Product | null>(null);
  let profile = $state<MerchantProfile | undefined>();
  let shipping = $state<ShippingOption[]>([]);
  /** 'some': it answered, but not everywhere, so there may be more. */
  let shippingState = $state<'loading' | 'done' | 'some' | 'failed'>('loading');
  let checking = $state(false);
  let unsure = $state<'' | 'checking' | 'failed'>('');
  let options = $state<Product[]>([]);
  let loading = $state(true);
  let down = $state(false);
  let shown = $state(0);

  async function load() {
    loading = true;
    down = false;
    try {
      // Only remembered from an earlier visit? It is shown, but nobody has said yet that it is still for sale.
      const heard = app.catalog.cached(address), remembered = heard ?? app.visit().saved(address);
      unsure = heard || !remembered ? '' : 'checking';
      if (remembered) product = remembered;
      else {
        const first = await app.catalog.check(address);
        product = first.product;
        unsure = first.sure ? '' : 'failed';
      }
      loading = false;
      if (!product) return;
      void app.catalog.profile(product.pubkey).then((r) => { profile = r; }, () => {});
      details(product);
      if (!remembered) return;
      // Shown from memory: check it hasn't been sold, changed or taken down since.
      const { product: now, sure } = await app.catalog.check(address);
      if (now && (now.id !== product.id || !heard)) details(now);
      product = now;
      unsure = sure ? '' : 'failed';
    } catch {
      if (!product) down = true;
      else unsure = 'failed';
    } finally {
      loading = false;
    }
  }

  /** What belongs to this version of the listing. */
  let version = '';
  function details(p: Product) {
    version = p.id;
    void loadShipping(p);
    if (p.hasOptions) void app.catalog.optionsOf(p).then((r) => { if (version === p.id) options = r; }, () => {});
    else options = [];
  }
  async function loadShipping(p: Product) {
    const mine = p.id;
    shippingState = 'loading';
    let missing = false;
    try {
      const found = await app.catalog.shippingOptions(p.shipping.map((s) => s.coord), () => { missing = true; });
      if (version !== mine) return;
      shipping = found;
      app.place.learn(found);
      shippingState = !missing ? 'done' : found.length ? 'some' : 'failed';
    } catch { if (version === mine) shippingState = 'failed'; }
  }

  async function phone() {
    if (!product || checking || unsure === 'checking') return;
    checking = true;
    try { await app.openOnPhone(product); } finally { checking = false; }
  }
  onMount(load);
  // What buyers say about it. Asked for by this listing's address alone, as soon as the page opens.
  // Each read has its own outcome: one failing never makes the other look empty.
  let reviews = $state.raw<Review[] | null>(null), comments = $state.raw<Comment[] | null>(null), reviewsFailed = $state(false), commentsFailed = $state(false), reviewsPartial = $state(false);
  onMount(() => {
    let gone = false;
    void Promise.allSettled([app.catalog.reviewsOf([address]), app.catalog.commentsOn(address)]).then(([r, c]) => {
      if (gone) return;
      reviews = r.status === 'fulfilled' ? r.value.items : null;
      reviewsFailed = r.status === 'rejected';
      comments = c.status === 'fulfilled' ? c.value.items : null;
      commentsFailed = c.status === 'rejected';
      reviewsPartial = (r.status === 'fulfilled' && r.value.partial) || (c.status === 'fulfilled' && c.value.partial);
    });
    return () => { gone = true; };
  });
  // How long it was looked at, for suggestions (only on this TV, and only if they are on).
  let since = 0;
  $effect(() => { if (product && !unsure) since ||= Date.now(); });
  onMount(() => () => { if (since && product) app.looked(product, Date.now() - since); });
  /** "Small", "Blue, Large": what makes an option different, from its specs or the end of its title. */
  const optionNames = $derived([...new Set(options.filter(inStock).map((o) => o.specs.filter(([k]) => !/^sku$/i.test(k)).map(([, v]) => v).join(', ') || o.title.replace(product?.title ?? '', '').replace(/^[\s\-–—:·]+/, '') || o.title))]);

  const image = $derived(product?.images[shown]?.url ?? product?.images[0]?.url ?? '');
  const reach = $derived(product && shippingState !== 'loading' ? app.place.reach(product) : null);
  /** The shop's price for it, with what this item adds. */
  const cost = (o: ShippingOption) => {
    const extra = product!.shipping.find((s) => s.coord === o.coord)?.extraCost ?? 0;
    if (!extra) return o.price.amount ? formatListed(o.price) : 'free';
    return product!.price.currency === o.price.currency ? formatListed({ ...o.price, amount: o.price.amount + extra }) : `${formatListed(o.price)} + ${formatListed({ ...product!.price, amount: extra })}`;
  };
  const available = $derived(product ? inStock(product) : false);

  function add(goToCart: boolean) {
    if (!product) return;
    // An order with this shop is on its way: show that one, and leave the cart it is made from alone.
    if (ORDERING && goToCart && app.placingWith(product.pubkey)) { app.router.push({ name: 'checkout', merchant: product.pubkey }); return; }
    let qty: number;
    try { qty = goToCart ? app.cart.ensure(product) : app.cart.add(product); } catch (e) { app.toast((e as Error).message, 'error'); return; }
    app.cartChanged();
    if (!qty) { app.toast('Sold out', 'error'); return; }
    if (goToCart) app.router.push({ name: 'checkout', merchant: product.pubkey });
    else app.toast(`In your cart (${qty})`, 'ok');
  }

  async function share() {
    if (!product) return;
    const p = product;
    const go = async () => {
      try {
        const r = await app.share(p);
        if (r.mode === 'live') app.toast(`Shared to ${r.ok} relay${r.ok === 1 ? '' : 's'}`, 'ok');
        else app.router.openDialog({ kind: 'preview', title: 'DRY RUN: note not posted', body: 'This is the note that would be posted. Nothing was signed or sent.', json: JSON.stringify(r.note, null, 2) });
      } catch (e) { app.toast(`Not shared: ${(e as Error).message}`, 'error'); }
    };
    if (app.mode === 'live') {
      if (!app.signer) { app.router.openDialog({ kind: 'pair' }); return; }
      app.router.openDialog({ kind: 'confirm', title: 'Post a public note?', body: `“${p.title}” will be shared as a public Nostr note, signed on your phone. Notes are public and permanent.`, confirmLabel: 'Post note', onConfirm: go });
    } else await go();
  }
</script>

{#if loading}<Loading />
{:else if down}<Unreachable onretry={load} />
{:else if !product}<p class="empty">This listing could not be found. The shop may have taken it down.</p>
{:else}
  <section class="product">
    <div class="gallery">
      <div class="main">{#if image}<img src={image} alt={product.title} referrerpolicy="no-referrer" />{:else}<span class="ph">No picture</span>{/if}</div>
      {#if product.images.length > 1}
        <div class="thumbs">
          {#each product.images as im, i (im.url)}
            <button class="thumb" class:on={i === shown} data-focusable data-key="thumb-{i}" onfocus={() => (shown = i)} onclick={() => (shown = i)} aria-label="Picture {i + 1}">
              <img src={im.url} alt="" loading="lazy" referrerpolicy="no-referrer" />
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div class="info">
      <div class="stack title">
        <h1><bdi>{product.title}</bdi></h1>
        <Seller pubkey={product.pubkey} known={profile?.name} />
      </div>
      <div>
        <p class="price big">{app.priceMain(product)}</p>
        {#if app.priceSub(product)}<p class="muted">{app.priceSub(product)}</p>{/if}
        {#if unsure === 'failed'}<p class="warn">We couldn’t check whether this is still for sale.</p>{/if}
      </div>
      <div class="row">
        {#if ORDERING}
          <!-- Straight from the shop. Its marketplace's website is only offered at checkout, if the shop can't be ordered from here. -->
          {#if available}
            <button class="btn primary" data-focusable data-autofocus data-key="buy" onclick={() => add(true)}>Buy from the shop</button>
            <button class="btn" data-focusable onclick={() => add(false)}>Add to cart</button>
          {/if}
          <button class="btn" data-focusable onclick={share}>Share</button>
        {:else}
          <button class="btn primary" data-focusable data-autofocus data-key="phone" onclick={phone}>{checking || unsure === 'checking' ? 'Checking it’s still there…' : available ? 'Buy on your phone' : 'See it on your phone'}</button>
        {/if}
        <button class="btn" data-focusable data-key="shop" onclick={() => app.router.push({ name: 'shop', pubkey: product!.pubkey, market: product!.market })}><ShopName pubkey={product.pubkey} known={profile?.name} /> →</button>
        <FavouriteButton pubkey={product.pubkey} market={product.market} name={profile?.name || app.shopName(product.pubkey)} picture={profile?.picture || app.face(product.pubkey).picture} />
      </div>
      <div class="row">
        {#if !available}<span class="chip">Sold out</span>
        {:else if product.visibility === 'pre-order'}<span class="chip">Pre-order</span>
        {:else if product.stock !== null}<span class="chip">{product.stock} in stock</span>{/if}
        {#if product.formatStated}<span class="chip">{product.format === 'digital' ? 'Digital' : 'Physical'}</span>{/if}
        {#each product.tags.slice(0, 6) as t (t)}<span class="chip">{t}</span>{/each}
      </div>
      {#if optionNames.length}
        <div class="stack options">
          <h3>Comes in</h3>
          <div class="row">{#each optionNames.slice(0, 24) as o (o)}<span class="chip">{o}</span>{/each}{#if optionNames.length > 24}<span class="small muted">and {optionNames.length - 24} more</span>{/if}</div>
        </div>
      {/if}
      {#if product.summary}<p class="summary">{product.summary}</p>{/if}
      {#if product.description && product.description !== product.summary}<p class="desc muted">{product.description}</p>{/if}
      {#if product.specs.length}
        <dl class="specs">{#each product.specs as [k, v] (k + v)}<dt>{k}</dt><dd>{v}</dd>{/each}</dl>
      {/if}
      {#if product.format === 'physical'}
        <div class="stack ship">
          <h3>Shipping</h3>
          {#if reach && reach.to === 'yes'}
            <p>Delivers to {countryName(app.place.country)}{#if reach.by[0]}: <span class="price">{cost(reach.by[0])}</span>{/if}</p>
          {:else if reach && reach.to === 'no'}<p class="warn">The shop doesn’t list delivery to {countryName(app.place.country)}.</p>{/if}
          {#each reach?.collect.filter(Boolean) ?? [] as town (town)}<p>Collect in person: {town}</p>{/each}
          {#if shippingState === 'failed'}
            <p class="muted">We couldn’t load this shop’s shipping options.</p>
            <div class="row"><button class="btn" data-focusable data-key="shipping-retry" onclick={() => loadShipping(product!)}>Try again</button></div>
          {:else if shippingState === 'loading' && !shipping.length}<p class="muted">Looking up the shop’s shipping options…</p>
          {:else if shipping.length}
            {#each shipping as s (s.coord)}
              <p>{s.title} · <span class="price">{formatListed(s.price)}</span>{#if s.duration} · {s.duration}{/if}{#if s.countries.length} · {s.countries.slice(0, 8).join(', ')}{s.countries.length > 8 ? '…' : ''}{:else} · countries not stated{/if}</p>
            {/each}
            {#if shippingState === 'some'}<p class="small muted">There may be more: part of the marketplace didn’t answer.</p>{/if}
          {:else if product.shipping.length}<p class="muted">This item’s shipping options couldn’t be found.</p>
          {:else}<p class="muted">The shop hasn’t published shipping options for this item.</p>{/if}
        </div>
      {/if}
    </div>
  </section>
  <Reviews {reviews} {reviewsFailed} {comments} {commentsFailed} partial={reviewsPartial} />
{/if}

<style>
  .product { display: grid; grid-template-columns: 1.15fr 1fr; gap: 4rem; padding-bottom: 6rem; align-items: start; }
  .gallery { display: grid; gap: 1.4rem; position: sticky; top: 0; }
  /* The picture is fitted inside a fixed 4:3 frame, whatever its own shape. */
  .main { position: relative; aspect-ratio: 4 / 3; border-radius: calc(var(--radius) * 1.6); overflow: hidden; background: var(--ink); display: grid; place-items: center; }
  .main img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .ph { color: var(--muted); }
  .thumbs { display: flex; gap: 1rem; overflow-x: auto; scrollbar-width: none; padding: 0.6rem; }
  .thumb { position: relative; flex: none; width: 9rem; height: 7rem; border-radius: var(--radius); overflow: hidden; opacity: 0.6; }
  .thumb.on { opacity: 1; }
  .thumb.on::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 0.5rem; background: var(--fg); }
  .thumb:focus { opacity: 1; transform: scale(1.03); }
  .thumb img { width: 100%; height: 100%; object-fit: cover; }
  .info { display: grid; gap: 1.8rem; align-content: start; min-width: 0; }
  .title { gap: 0.8rem; }
  .info h1 { font-size: 2.8rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .big { font-size: 3rem; }
  .warn { color: var(--warn); }
  .summary { font-size: 1.8rem; }
  .desc { white-space: pre-line; overflow-wrap: anywhere; }
  .specs { display: grid; grid-template-columns: auto 1fr; gap: 0.6rem 2rem; margin: 0; }
  dt { color: var(--muted); }
  dd { margin: 0; }
</style>
