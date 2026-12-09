<script lang="ts">
  import { app } from '../lib/app.svelte';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'preview' }> } = $props();
</script>

<Frame title={dialog.title} wide>
  <p>{dialog.body}</p>
  <pre class="json">{dialog.json}</pre>
  <div class="row"><button class="btn primary" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Close</button></div>
</Frame>
