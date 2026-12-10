/**
 * The model, in a process of its own: started when there is something to work out, at the lowest
 * priority, and gone again (with its memory) soon after. Processor only, two threads. It gets
 * texts and gives numbers back. It makes no network connection, and what the texts say is never
 * acted on.
 */
import { readFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { checksum, DIMENSIONS, MODEL } from './model.mjs';

const THREADS = 2, BATCH = 8, MAX_TOKENS = 96;
/** XLM-RoBERTa's padding token, and the one that ends a text. */
const PAD = 1, END = 2;

setPriority(constants.priority.PRIORITY_LOW);
// The runtime reports its use to Microsoft unless told not to before it loads. Ours stays offline.
process.env.ORT_DISABLE_TELEMETRY = '1';
const dir = process.argv[2];

async function load() {
  for (const f of MODEL.files) if ((await checksum(join(dir, f.name))) !== f.sha256) throw new Error(`${f.name} is not the file we expect`);
  const ort = (await import('onnxruntime-node')).default;
  const { Tokenizer } = await import('@huggingface/tokenizers');
  const json = async (name) => JSON.parse(await readFile(join(dir, name), 'utf8'));
  const tokenizer = new Tokenizer(await json('tokenizer.json'), await json('tokenizer_config.json'));
  const session = await ort.InferenceSession.create(join(dir, 'model.onnx'), { executionProviders: ['cpu'], intraOpNumThreads: THREADS, interOpNumThreads: 1, executionMode: 'sequential' });

  return async (texts) => {
    const tokens = texts.map((t) => { const { ids } = tokenizer.encode(t); return ids.length > MAX_TOKENS ? [...ids.slice(0, MAX_TOKENS - 1), END] : ids; });
    const n = Math.max(...tokens.map((t) => t.length)), shape = [tokens.length, n];
    const ids = new BigInt64Array(n * tokens.length).fill(BigInt(PAD)), mask = new BigInt64Array(ids.length);
    tokens.forEach((t, i) => t.forEach((id, j) => { ids[i * n + j] = BigInt(id); mask[i * n + j] = 1n; }));
    const all = { input_ids: ids, attention_mask: mask, token_type_ids: new BigInt64Array(ids.length) };
    const out = (await session.run(Object.fromEntries(session.inputNames.map((k) => [k, new ort.Tensor('int64', all[k], shape)]))))[session.outputNames[0]];
    // The average over a text's words, to length 1, in one byte each.
    return tokens.map((t, i) => {
      const v = new Float64Array(DIMENSIONS);
      for (let j = 0; j < t.length; j++) for (let k = 0; k < DIMENSIONS; k++) v[k] += out.data[(i * n + j) * DIMENSIONS + k];
      const length = Math.hypot(...v) || 1;
      return Int8Array.from(v, (x) => Math.round((x / length) * 127));
    });
  };
}

const ready = load();
ready.catch((e) => { process.send?.({ failed: String(e?.message ?? e).slice(0, 200) }, () => process.exit(1)); });
process.on('message', async ({ job, texts }) => {
  try {
    const embed = await ready, vectors = [];
    // Texts of about the same length together: a short one costs as much as the longest beside it.
    const order = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);
    for (let i = 0; i < order.length; i += BATCH) {
      const some = order.slice(i, i + BATCH);
      (await embed(some.map((k) => texts[k]))).forEach((v, n) => { vectors[some[n]] = v; });
    }
    process.send?.({ job, vectors });
  } catch (e) { process.send?.({ job, failed: String(e?.message ?? e).slice(0, 200) }); }
});
process.on('disconnect', () => process.exit(0));
