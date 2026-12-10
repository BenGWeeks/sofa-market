/**
 * The small language model behind "Suggested for you", pinned: this exact version, from this
 * address, with these checksums. `npm run model` fetches it once; nothing is downloaded later.
 *
 * paraphrase-multilingual-MiniLM-L12-v2 by sentence-transformers, Apache-2.0. It turns a short text
 * in any of 50 languages into 384 numbers, so that texts about alike things get alike numbers.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIMENSIONS = 384;
export const MODEL = {
  name: 'paraphrase-multilingual-MiniLM-L12-v2',
  revision: 'e8f8c211226b894fcb81acc59f3b34ba3efd5f42',
  from: 'https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/resolve',
  files: [
    { name: 'model.onnx', path: 'onnx/model_quint8_avx2.onnx', size: 118453870, sha256: '98a01d88b7de996cdea58c32ca71208c09968d143798814b2ea09d3439dc334f' },
    { name: 'tokenizer.json', path: 'tokenizer.json', size: 9081518, sha256: '2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8' },
    { name: 'tokenizer_config.json', path: 'tokenizer_config.json', size: 526, sha256: '5036ea374ffedd706e3bef33e2e0d6953cb868ef8a490e76e32ba0faa37a6b9b' },
  ],
};
export const MODEL_DIR = fileURLToPath(new URL('../model', import.meta.url));

/** All there, by size: cheap enough to ask each time. The checksums are checked before it is used. */
export async function modelPresent(dir = MODEL_DIR, files = MODEL.files) {
  try {
    for (const f of files) { const s = await stat(join(dir, f.name)); if (!s.isFile() || s.size !== f.size) return false; }
    return true;
  } catch { return false; }
}

export async function checksum(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
