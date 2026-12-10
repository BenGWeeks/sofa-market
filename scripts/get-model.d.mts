import type { Model } from './model.mjs';
export function getModel(options?: { dir?: string; model?: Model; get?: typeof fetch; say?: (text: string) => void }): Promise<void>;
