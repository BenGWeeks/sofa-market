<script lang="ts">
  import { qrOf } from '../lib/qr';
  let { text, size = '28rem' }: { text: string; size?: string } = $props();
  const qr = $derived(qrOf(text));
</script>

{#if qr}
<svg viewBox="-2 -2 {qr.n + 4} {qr.n + 4}" style:width={size} style:height={size} role="img" aria-label="QR code">
  <rect x="-2" y="-2" width={qr.n + 4} height={qr.n + 4} fill="#fff" />
  <path d={qr.d} fill="#000" />
</svg>
{:else}<p>This is too long to show as a QR code.</p>{/if}

<style>
  svg { border-radius: 1rem; display: block; }
</style>
